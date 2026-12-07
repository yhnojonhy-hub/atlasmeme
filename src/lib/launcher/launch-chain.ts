import {
  deriveDbcPoolAddress, deriveDbcTokenVaultAddress, DYNAMIC_BONDING_CURVE_PROGRAM_ID as DBC,
  DynamicBondingCurveClient, METAPLEX_PROGRAM_ID as METADATA, type ConfigParameters
} from "@meteora-ag/dynamic-bonding-curve-sdk";
import { Connection, Keypair, PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import {
  digest, launchKeys, LaunchConflict, LaunchPending, LaunchRejected, openLaunchJournal, recordedLaunch,
  type LaunchRecord, type Phase
} from "./launch-journal";
import { checkMetadataUri, publicHttps } from "./types";
import { MAINNET_GENESIS } from "../adapters/solana";

const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
export type LaunchOptions = {
  namespace?: string; runId?: string; authorized?: boolean; allowSend?: boolean; resumeOnly?: boolean;
  beforeSend?: () => Promise<void>;
};
export class LaunchConsent extends Error { }
export class LaunchFunds extends Error {
  constructor(readonly needSol: number, readonly balance: number) {
    super(`Saldo de ${balance.toFixed(5)} SOL; necessário ≥ ${needSol.toFixed(5)} SOL para as etapas restantes.`);
  }
}

// 1 centésimo de SOL reservado à criação de Metadata, além do rent. O tamanho
// de metadata usa o máximo clássico; o débito exato é simulado antes do envio.
const METADATA_FEE_RESERVE = 10_000_000;
async function budget(conn: Connection, phase: Phase, fee: number) {
  const sizes = [424, 82, 165, 165, 679, 0]; // pool, mint, dois vaults, metadata, margem de rent do pagador
  if (phase === "config") sizes.push(1048);
  const rents = await Promise.all(sizes.map(n => conn.getMinimumBalanceForRentExemption(n, "finalized")));
  if (!rents.every(n => Number.isSafeInteger(n) && n > 0) || !Number.isSafeInteger(fee) || fee <= 0) throw new LaunchPending("RPC não cotou rent/taxa.");
  return rents.reduce((sum, n) => sum + n, METADATA_FEE_RESERVE) + fee * (phase === "config" ? 2 : 1);
}

async function metadataReady(uri: string, name: string, symbol: string) {
  // URL definida pelo operador, nunca uma URL livre submetida no brief.
  try {
    const res = await fetch(uri, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error();
    const doc = await res.json();
    if (doc.name !== name || doc.symbol !== symbol || typeof doc.image !== "string") throw new Error();
    const image = new URL(doc.image);
    if (!publicHttps(image) && !(image.protocol === "ipfs:" && image.hostname && !image.username && !image.password)) throw new Error();
  } catch {
    throw new LaunchPending("Os metadados HTTPS não estão disponíveis com nome, símbolo e imagem HTTPS/IPFS do projeto.");
  }
}

/** Transporte injetável para ensaiar o mesmo fluxo com o ledger local, sem RPC. */
export async function executeLaunch(conn: Connection, args: {
  creator: Keypair; treasury: Keypair; name: string; symbol: string; uri: string; params: ConfigParameters;
}, opts: LaunchOptions = {}) {
  const { creator, treasury, name, symbol, uri, params } = args;
  const payer = creator.publicKey, receiver = treasury.publicKey;
  const namespace = opts.namespace ?? `payer:${payer.toBase58()}`;
  const owner = opts.runId ?? namespace;
  const journal = await openLaunchJournal(namespace);
  const { config, baseMint } = launchKeys(creator, namespace);
  const mint = baseMint.publicKey, cfg = config.publicKey;
  const pool = deriveDbcPoolAddress(WSOL, mint, cfg);
  const termsHash = digest(JSON.stringify([String(payer), String(receiver), name, symbol, uri, params]));
  const prior = journal.current;
  if (prior && (prior.owner !== owner || prior.termsHash !== termsHash || prior.configAddress !== String(cfg) ||
    prior.mint !== String(mint) || prior.poolAddress !== String(pool))) {
    throw new LaunchConflict("A execução ou os parâmetros diferem da intenção registrada. Nenhum novo lançamento permitido.");
  }
  if (!prior && opts.resumeOnly) throw new LaunchConflict("Execução anterior sem checkpoints: concilie as transações antes de prosseguir.");
  if (payer.equals(receiver)) throw new LaunchRejected("Operação e tesouraria devem ser carteiras distintas.");
  checkMetadataUri(uri, true);
  const genesis = await conn.getGenesisHash();
  if (genesis !== MAINNET_GENESIS) throw new LaunchConflict("RPC fora da Solana mainnet-beta; nenhuma emissão será enviada.");
  if (prior && prior.genesis !== genesis) throw new LaunchConflict("O RPC aponta para outra rede que a do diário de lançamento.");
  const intent: LaunchRecord = prior ?? {
    version: 1, owner, genesis, termsHash, payer: String(payer), treasury: String(receiver),
    metadataUri: uri, configAddress: String(cfg), mint: String(mint), poolAddress: String(pool)
  };
  const client = new DynamicBondingCurveClient(conn, "finalized");
  const baseVault = deriveDbcTokenVaultAddress(pool, mint), quoteVault = deriveDbcTokenVaultAddress(pool, WSOL);
  const [metadata] = PublicKey.findProgramAddressSync([Buffer.from("metadata"), METADATA.toBuffer(), mint.toBuffer()], METADATA);

  async function snapshot() {
    // A ausência só autoriza nova tentativa depois de expiração FINALIZADA e
    // numa leitura de contas no mesmo slot ou posterior (inclusive em RPCs balanceados).
    const { blockHeight, absoluteSlot } = await conn.getEpochInfo("finalized");
    const { value: [c, p, m, bv, qv, meta] } = await conn.getMultipleAccountsInfoAndContext(
      [cfg, pool, mint, baseVault, quoteVault, metadata], { commitment: "finalized", minContextSlot: absoluteSlot });
    if (c) {
      if (!journal.current?.config || !c.owner.equals(DBC)) throw new LaunchConflict("Config existente sem intenção assinada correspondente.");
      const state = client.program.coder.accounts.decode("poolConfig", c.data);
      if (!state.quoteMint.equals(WSOL) || !state.feeClaimer.equals(receiver) || !state.leftoverReceiver.equals(receiver) ||
        !state.sqrtStartPrice.eq(params.sqrtStartPrice) || !state.migrationQuoteThreshold.eq(params.migrationQuoteThreshold) ||
        state.migrationOption !== params.migrationOption || state.creatorTradingFeePercentage !== params.creatorTradingFeePercentage ||
        state.partnerPermanentLockedLiquidityPercentage !== params.partnerPermanentLockedLiquidityPercentage)
        throw new LaunchConflict("Config existente diverge das carteiras ou condições de curva esperadas.");
    }
    if (p || m || bv || qv || meta) {
      if (!journal.current?.pool || !c || !p?.owner.equals(DBC) || !m?.owner.equals(TOKEN) || !meta?.owner.equals(METADATA))
        throw new LaunchConflict("Mint, pool ou conta derivada já existe sem corresponder ao lançamento completo.");
      const { poolState: state } = client.program.coder.accounts.decode("virtualPool", p.data);
      if (!state.config.equals(cfg) || !state.baseMint.equals(mint) || !state.creator.equals(payer) ||
        !state.baseVault.equals(baseVault) || !state.quoteVault.equals(quoteVault)) throw new LaunchConflict("Pool existente não corresponde à intenção assinada.");
    }
    return { config: Boolean(c), pool: Boolean(p), blockHeight, slot: absoluteSlot };
  }

  async function checkpoint(phase: Phase, state: "confirmed" | "expired" | "failed") {
    const r = journal.current!;
    await journal.save({ ...r, [phase]: { ...r[phase]!, state } });
  }

  for (const phase of ["config", "pool"] as const) {
    const snap = await snapshot();
    const attempt = journal.current?.[phase];
    if (snap[phase]) {
      // Estas chaves só assinam esta fase deste projeto. Uma tentativa anterior
      // só pode ser substituída após expiração/ausência ou rejeição finalizadas.
      if (!attempt || attempt.state === "failed" || attempt.state === "expired") throw new LaunchConflict("Conta presente para uma tentativa descartada; conciliação manual necessária.");
      if (attempt.state !== "confirmed") {
        const { value: [known] } = await conn.getSignatureStatuses([attempt.signature], { searchTransactionHistory: true });
        if (known?.err) {
          if (known.confirmationStatus !== "finalized") throw new LaunchPending("Os nós ainda divergem sobre a assinatura. Repita para conciliar.");
          throw new LaunchConflict("A conta existe, mas a assinatura do diário falhou em bloco finalizado. Conciliação manual necessária.");
        }
        // Um RPC sem histórico pode não devolver a assinatura. A conta já é
        // finalizada e só a chave específica desta fase poderia tê-la criado.
        await checkpoint(phase, "confirmed");
      }
      continue;
    }
    if (attempt?.state === "confirmed") throw new LaunchConflict("Conta anteriormente confirmada não está no estado finalizado.");
    if (attempt?.state === "pending") {
      const { context, value: [status] } = await conn.getSignatureStatuses([attempt.signature], { searchTransactionHistory: true });
      if (status?.confirmationStatus === "finalized" && status.err) {
        await checkpoint(phase, "failed");
        throw new LaunchRejected(`A transação de ${phase} foi rejeitada definitivamente (${attempt.signature}).`);
      }
      if (status || context.slot < snap.slot || snap.blockHeight === undefined || snap.blockHeight <= attempt.lastValidBlockHeight)
        throw new LaunchPending(`Confirmação de ${phase} ainda ambígua (${attempt.signature}). Repita para consultar, sem recriar a identidade.`);
      await checkpoint(phase, "expired");
    }

    if (opts.allowSend === false) throw new LaunchPending("Lançamento on-chain desligado. Ative FAROL_LAUNCH_ENABLED para continuar.");
    const programs = await conn.getMultipleAccountsInfo([DBC, METADATA, TOKEN, WSOL, payer], "finalized");
    if (programs.slice(0, 3).some(p => !p?.executable) || !programs[3]?.owner.equals(TOKEN))
      throw new LaunchRejected("Rede sem os programas executáveis DBC, Metadata, SPL Token ou sem WSOL.");
    const account = programs[4];
    if (account && (!account.owner.equals(SystemProgram.programId) || account.data.length !== 0 || account.executable))
      throw new LaunchRejected("A carteira pagadora não é uma conta de sistema simples.");
    const tx = phase === "config" ? await client.partner.createConfig2({
      ...params, config: cfg, feeClaimer: receiver, leftoverReceiver: receiver, quoteMint: WSOL, payer,
    }) : await client.creator.createPool({ baseMint: mint, config: cfg, name, symbol, uri, payer, poolCreator: payer });
    const lifetime = await conn.getLatestBlockhash("finalized");
    tx.recentBlockhash = lifetime.blockhash;
    tx.feePayer = payer;
    const quote = await conn.getFeeForMessage(tx.compileMessage(), "finalized");
    const required = await budget(conn, phase, quote.value ?? 0);
    if ((account?.lamports ?? 0) < required) throw new LaunchFunds(required / 1e9, (account?.lamports ?? 0) / 1e9);
    if (!journal.current && opts.authorized === false) throw new LaunchConsent("Confirme o lançamento: duas transações irreversíveis gastarão SOL da carteira de operação.");
    await metadataReady(uri, name, symbol);
    const simulation = await conn.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, commitment: "confirmed" });
    if (simulation.value.err) throw new LaunchRejected(`Simulação de ${phase} rejeitada; transação não enviada (${JSON.stringify(simulation.value.err)}).`);
    await opts.beforeSend?.();
    tx.sign(creator, phase === "config" ? config : baseMint);
    const wire = tx.serialize(), signature = bs58.encode(tx.signature!);
    // A primeira revisão já contém a autorização e a assinatura exata. Não há
    // caminho que transmita bytes antes de publicar o checkpoint durável.
    await journal.save({ ...(journal.current ?? intent), [phase]: { ...lifetime, signature, state: "pending" } });
    let result;
    try {
      const sent = await conn.sendRawTransaction(wire, { skipPreflight: false, maxRetries: 0, preflightCommitment: "confirmed" });
      if (sent !== signature) throw new Error();
      result = await conn.confirmTransaction({ ...lifetime, signature, abortSignal: AbortSignal.timeout(50_000) }, "finalized");
    } catch {
      throw new LaunchPending(`Resultado de ${phase} ambíguo (${signature}). Repita para conciliar a mesma intenção.`);
    }
    if (result.value.err) {
      await checkpoint(phase, "failed");
      throw new LaunchRejected(`A transação de ${phase} falhou em bloco finalizado (${signature}).`);
    }
    if (!(await snapshot())[phase]) throw new LaunchPending(`Assinatura ${signature} finalizada; aguardando a conta correspondente.`);
    await checkpoint(phase, "confirmed");
  }
  return recordedLaunch(journal.current!)!;
}
