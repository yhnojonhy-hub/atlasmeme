import {
  ActivationType,
  BaseFeeMode,
  buildCurveWithMarketCap,
  CollectFeeMode,
  DammV2DynamicFeeMode,
  DynamicBondingCurveClient,
  MigratedCollectFeeMode,
  MigrationFeeOption,
  MigrationOption,
  TokenAuthorityOption,
  TokenDecimal,
  TokenType,
  validateConfigParameters,
  type ConfigParameters,
} from "@meteora-ag/dynamic-bonding-curve-sdk";
import { Connection, type Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import { assertMarketMainnet, rpcUrl } from "./solana";
import { executeLaunch, LaunchConsent, LaunchFunds, type LaunchOptions } from "../launcher/launch-chain";
import { LaunchConflict, LaunchPending, LaunchRejected } from "../launcher/launch-journal";
import { LaunchCurveSchema, TokenName, TokenSymbol, checkMetadataUri } from "../launcher/types";

/**
 * Meteora Dynamic Bonding Curve — launchpad permissionless com taxa definida pelo criador.
 * Papel no Farol: criar a configuração da curva, o pool (token + mercado), ler taxas acumuladas e reclamá-las.
 * Não faz: comprar o próprio token, criar carteiras "de terceiros", prometer graduação.
 * Fonte: https://docs.meteora.ag/core-products/dbc e SDK @meteora-ag/dynamic-bonding-curve-sdk.
 */
export const METEORA_DBC = {
  name: "Meteora DBC",
  url: "https://docs.meteora.ag/core-products/dbc",
  role: "Curva de lançamento com taxa própria. A graduação aponta para a DAMM v2; a trava da LP só vale quando a leitura a comprova.",
  /** Parcela da taxa de negociação que fica com o protocolo Meteora na DBC. */
  protocolShare: 0.2,
};

export const NATIVE_MINT = new PublicKey("So11111111111111111111111111111111111111112");
export const TOTAL_SUPPLY = 1_000_000_000;

export type CurveBrief = {
  tradingFeeBps: number;
  creatorSharePct: number;
  initialMarketCapSol: number;
  migrationMarketCapSol: number;
  teamAllocationPct: number;
  teamVestingMonths: number;
};

export function buildLaunchConfig(b: CurveBrief): ConfigParameters {
  b = LaunchCurveSchema.parse(b);
  const teamTokens = Math.floor((TOTAL_SUPPLY * b.teamAllocationPct) / 100);
  const months = b.teamVestingMonths;
  const params = buildCurveWithMarketCap({
    token: {
      tokenType: TokenType.SPLToken,
      tokenBaseDecimal: TokenDecimal.SIX,
      tokenQuoteDecimal: TokenDecimal.NINE,
      tokenAuthorityOption: TokenAuthorityOption.Immutable,
      totalTokenSupply: TOTAL_SUPPLY,
      leftover: 0,
    },
    fee: {
      baseFeeParams: {
        baseFeeMode: BaseFeeMode.FeeSchedulerLinear,
        feeSchedulerParam: { startingFeeBps: b.tradingFeeBps, endingFeeBps: b.tradingFeeBps, numberOfPeriod: 0, totalDuration: 0 },
      },
      dynamicFeeEnabled: false,
      collectFeeMode: CollectFeeMode.QuoteToken,
      creatorTradingFeePercentage: b.creatorSharePct,
      poolCreationFee: 0,
      enableFirstSwapWithMinFee: true,
    },
    migration: {
      migrationOption: MigrationOption.MET_DAMM_V2,
      migrationFeeOption: MigrationFeeOption.Customizable,
      migrationFee: { feePercentage: 0, creatorFeePercentage: 0 },
      migratedPoolFee: {
        collectFeeMode: MigratedCollectFeeMode.QuoteToken,
        dynamicFee: DammV2DynamicFeeMode.Disabled,
        poolFeeBps: b.tradingFeeBps,
      },
    },
    // Toda a liquidez migrada fica travada para sempre (ninguém "fecha o pool").
    liquidityDistribution: {
      partnerPermanentLockedLiquidityPercentage: 100,
      partnerLiquidityPercentage: 0,
      creatorPermanentLockedLiquidityPercentage: 0,
      creatorLiquidityPercentage: 0,
    },
    lockedVesting:
      teamTokens > 0
        ? {
          totalLockedVestingAmount: teamTokens,
          numberOfVestingPeriod: months,
          cliffUnlockAmount: 0,
          totalVestingDuration: months * 30 * 86400,
          cliffDurationFromMigrationTime: 0,
        }
        : { totalLockedVestingAmount: 0, numberOfVestingPeriod: 0, cliffUnlockAmount: 0, totalVestingDuration: 0, cliffDurationFromMigrationTime: 0 },
    activationType: ActivationType.Timestamp,
    initialMarketCap: b.initialMarketCapSol,
    migrationMarketCap: b.migrationMarketCapSol,
  });
  // Sem sobras nem transfer fees. A validação numérica do SDK não precisa da
  // tesouraria real nesta fase; createConfig2 repete-a com as contas definitivas.
  validateConfigParameters({ ...params, leftoverReceiver: NATIVE_MINT });
  return params;
}

/** Números legíveis para o operador antes de gastar 1 lamport. */
export function previewCurve(b: CurveBrief) {
  const cfg = buildLaunchConfig(b);
  const threshold = (cfg as unknown as { migrationQuoteThreshold?: BN }).migrationQuoteThreshold;
  const thresholdSol = threshold ? Number(threshold.toString()) / LAMPORTS_PER_SOL : null;
  const fee = b.tradingFeeBps / 10_000;
  const afterProtocol = fee * (1 - METEORA_DBC.protocolShare);
  return {
    totalSupply: TOTAL_SUPPLY,
    initialPriceSol: b.initialMarketCapSol / TOTAL_SUPPLY,
    migrationPriceSol: b.migrationMarketCapSol / TOTAL_SUPPLY,
    solToGraduateApprox: thresholdSol,
    tradingFee: fee,
    protocolFee: fee * METEORA_DBC.protocolShare,
    creatorWalletRate: afterProtocol * (b.creatorSharePct / 100),
    treasuryWalletRate: afterProtocol * (1 - b.creatorSharePct / 100),
    teamTokens: Math.floor((TOTAL_SUPPLY * b.teamAllocationPct) / 100),
    teamVestingMonths: b.teamVestingMonths,
    liquidityLockedPct: 100,
    /** Referência, não cotação: config + pool custaram ~0,0327 SOL no ensaio local.
     * O lançamento consulta rent/taxa, orça somente o restante e simula cada transação. */
    estimatedRentSol: 0.035,
  };
}

/** Taxa efetiva por US$ de volume, somando as duas carteiras da equipe. */
export function teamFeeRate(tradingFeeBps: number) {
  return (tradingFeeBps / 10_000) * (1 - METEORA_DBC.protocolShare);
}

function connection() {
  return new Connection(rpcUrl(), "confirmed");
}

export async function solBalance(pubkey: string) {
  return (await connection().getBalance(new PublicKey(pubkey))) / LAMPORTS_PER_SOL;
}

/**
 * Cria config + pool em duas transações assinadas pelas carteiras do cofre.
 * `creator` paga e é o pool creator; `treasury` é feeClaimer (parceiro) e leftoverReceiver.
 */
export async function launchOnDbc(args: {
  brief: CurveBrief;
  creator: Keypair;
  treasury: Keypair;
  name: string;
  symbol: string;
  uri: string;
}, opts: LaunchOptions = {}) {
  if (TokenName.parse(args.name) !== args.name || TokenSymbol.parse(args.symbol) !== args.symbol)
    throw new LaunchRejected("Nome e símbolo não podem conter espaços nas extremidades.");
  checkMetadataUri(args.uri, true);
  const params = buildLaunchConfig(args.brief);
  try {
    return await executeLaunch(connection(), { ...args, params }, opts);
  } catch (e) {
    if (e instanceof LaunchConflict || e instanceof LaunchPending || e instanceof LaunchRejected ||
      e instanceof LaunchFunds || e instanceof LaunchConsent) throw e;
    // Erros genéricos de provedores podem incluir a URL do RPC com API key.
    throw new LaunchPending("Não foi possível verificar o RPC ou o diário. Repita para conciliar os checkpoints antes de qualquer novo envio.");
  }
}

export type PoolStatus = {
  found: boolean;
  migrated: boolean;
  curveComplete?: boolean;
  lpLockVerified?: boolean | null;
  phase: "not-found" | "curve" | "awaiting-external-migration" | "migration-unverified" | "damm-v2";
  curveProgress: number | null;
  quoteReserveSol: number | null;
  sources: {
    dbc?: {
      pool: string; config: string; slot: number; creator: string; feeClaimer: string; isMigrated: number;
      finishCurveTimestamp: string; unclaimedCreatorLamports: string; unclaimedPartnerLamports: string;
      totalTradingQuoteLamports: string; claimedSplitEstimated: true
    };
    damm?: DammEvidence;
    problem?: string;
  };
  fees: {
    creatorUnclaimedSol: number;
    creatorClaimedSol: number;
    partnerUnclaimedSol: number;
    partnerClaimedSol: number;
    totalTradingSol: number;
  } | null;
};

import { DYNAMIC_BONDING_CURVE_PROGRAM_ID, deriveDbcPoolAddress as canonicalDbcPool, deriveDbcTokenVaultAddress } from "@meteora-ag/dynamic-bonding-curve-sdk";
import { getTokenProgram } from "@meteora-ag/cp-amm-sdk";
import { DammProofError, inspectDamm, proofProblem, type DammEvidence, type FeeRole } from "./meteora-damm";
import { resolveClaimIntent, sendClaimLeg, type ClaimCallbacks, type ClaimIntent, type ClaimReceipt } from "./meteora-claim-receipt";
export type { ClaimCallbacks, ClaimIntent, ClaimReceipt, ClaimResolution } from "./meteora-claim-receipt";

type PoolBinding = { expectedPool: string; expectedConfig: string };
async function readDbc(c: Connection, mint: PublicKey, binding?: PoolBinding) {
  const client = new DynamicBondingCurveClient(c, "confirmed");
  // Sem registro (consulta genérica), o índice serve apenas para descobrir as chaves.
  // O slot e todos os números publicados vêm da MESMA leitura das duas contas.
  const found = binding ? null : await client.state.getPoolByBaseMint(mint);
  if (!binding && !found) return null;
  const pool = binding ? new PublicKey(binding.expectedPool) : found!.publicKey;
  const config = binding ? new PublicKey(binding.expectedConfig) : found!.account.poolState.config;
  if (!canonicalDbcPool(NATIVE_MINT, mint, config).equals(pool))
    throw new Error("Pool/config DBC não correspondem ao lançamento do projeto.");
  const { context: { slot }, value: [p, k] } = await c.getMultipleAccountsInfoAndContext([pool, config], "confirmed");
  if (!Number.isSafeInteger(slot) || slot < 0 || !p || !k || p.executable || k.executable ||
    !p.owner.equals(DYNAMIC_BONDING_CURVE_PROGRAM_ID) || !k.owner.equals(DYNAMIC_BONDING_CURVE_PROGRAM_ID))
    throw new Error("Pool/config DBC ou slot do lançamento não comprovados.");
  const { poolState: s } = client.program.coder.accounts.decode("virtualPool", p.data);
  const cfg = client.program.coder.accounts.decode("poolConfig", k.data);
  if (!s.config.equals(config) || !s.baseMint.equals(mint) || !cfg.quoteMint.equals(NATIVE_MINT) ||
    !canonicalDbcPool(cfg.quoteMint, mint, s.config).equals(pool) ||
    !deriveDbcTokenVaultAddress(pool, mint).equals(s.baseVault) ||
    !deriveDbcTokenVaultAddress(pool, NATIVE_MINT).equals(s.quoteVault)) {
    throw new Error("Identidade do pool DBC/config/WSOL não verificada.");
  }
  return { client, pool, s, cfg, slot };
}
const asSol = (n: BN | string) => Number(n.toString()) / LAMPORTS_PER_SOL;

export async function poolStatus(mint: string, c = connection(), binding?: PoolBinding): Promise<PoolStatus> {
  const base = new PublicKey(mint), dbc = await readDbc(c, base, binding);
  if (!dbc) return {
    found: false, migrated: false, phase: "not-found", lpLockVerified: null,
    curveProgress: null, quoteReserveSol: null, fees: null, sources: {}
  };
  const { pool, s, cfg } = dbc;
  const complete = !s.finishCurveTimestamp.isZero() || s.quoteReserve.gte(cfg.migrationQuoteThreshold);
  const status: PoolStatus = {
    found: true, migrated: false, curveComplete: complete, lpLockVerified: null,
    phase: complete ? "awaiting-external-migration" : "curve",
    curveProgress: cfg.migrationQuoteThreshold.isZero() ? null : Math.min(1, Number(s.quoteReserve.toString()) / Number(cfg.migrationQuoteThreshold.toString())),
    quoteReserveSol: asSol(s.quoteReserve), fees: null,
    sources: {
      dbc: {
        pool: String(pool), config: String(s.config), slot: dbc.slot, creator: String(s.creator), feeClaimer: String(cfg.feeClaimer),
        isMigrated: s.isMigrated, finishCurveTimestamp: s.finishCurveTimestamp.toString(), unclaimedCreatorLamports: s.creatorQuoteFee.toString(),
        unclaimedPartnerLamports: s.partnerQuoteFee.toString(), totalTradingQuoteLamports: s.metrics.totalTradingQuoteFee.toString(), claimedSplitEstimated: true
      }
    },
  };
  // A soma histórica DBC é exata; a divisão histórica por carteira é uma estimativa (arredondamento por swap).
  const history = s.metrics.totalTradingQuoteFee;
  const claimed = history.sub(s.creatorQuoteFee).sub(s.partnerQuoteFee);
  const creatorClaimed = BN.min(claimed, BN.max(new BN(0), history.muln(cfg.creatorTradingFeePercentage).divn(100).sub(s.creatorQuoteFee)));
  const fees = {
    creatorUnclaimedSol: asSol(s.creatorQuoteFee), partnerUnclaimedSol: asSol(s.partnerQuoteFee),
    creatorClaimedSol: asSol(creatorClaimed), partnerClaimedSol: asSol(claimed.sub(creatorClaimed)), totalTradingSol: asSol(history)
  };
  if (s.isMigrated !== 0) {
    status.phase = "migration-unverified";
    try {
      if (s.isMigrated !== 1) throw new DammProofError(`Marcador DBC desconhecido: ${s.isMigrated}`);
      const { evidence } = await inspectDamm(c, base, cfg, s.creator);
      status.phase = "damm-v2"; status.migrated = true;
      status.lpLockVerified = evidence.lpLockVerified; status.sources.damm = evidence;
      if (!evidence.positions) return status;
      for (const p of evidence.positions) {
        if (!p.role) continue; // NFT de terceiros não é receita da equipe.
        fees[`${p.role}UnclaimedSol`] += asSol(p.unclaimedQuoteLamports);
        fees[`${p.role}ClaimedSol`] += asSol(p.claimedQuoteLamports); // histórico da posição, não extrato da carteira
        fees.totalTradingSol += asSol(p.unclaimedQuoteLamports) + asSol(p.claimedQuoteLamports);
      }
    } catch (e) {
      status.sources.problem = proofProblem(e);
      return status;
    }
  }
  status.fees = fees;
  return status;
}

export async function reconcileClaimIntent(intent: ClaimIntent, options: { connection?: Connection; rebroadcast?: boolean } = {}) {
  if (!options.connection) await assertMarketMainnet();
  return resolveClaimIntent(options.connection ?? connection(), intent, options.rebroadcast);
}

/** Recolhe saldos DBC residuais e taxas das posições DAMM de titularidade comprovada.
 * Cada assinatura tem seu próprio recibo, inclusive em conclusão parcial. Não dispara migração. */
export async function claimDbcFees(args: {
  mint: string; creator: Keypair; treasury: Keypair; connection?: Connection; expectedPool?: string; expectedConfig?: string;
  callbacks?: ClaimCallbacks
} & ClaimCallbacks) {
  if (!args.connection) await assertMarketMainnet();
  const c = args.connection ?? connection(), base = new PublicKey(args.mint);
  const dbc = await readDbc(c, base, args.expectedPool && args.expectedConfig
    ? { expectedPool: args.expectedPool, expectedConfig: args.expectedConfig } : undefined);
  if (!dbc) throw new Error("Pool não encontrado para este mint.");
  const { client, pool, s, cfg } = dbc;
  if ((args.expectedPool && args.expectedPool !== String(pool)) || (args.expectedConfig && args.expectedConfig !== String(s.config))) {
    throw new Error("Pool/config DBC não correspondem ao lançamento do projeto.");
  }
  if (!s.creator.equals(args.creator.publicKey) || !cfg.feeClaimer.equals(args.treasury.publicKey)) {
    throw new Error("Carteiras do projeto não correspondem ao creator/feeClaimer on-chain.");
  }
  const cb = args.callbacks ?? args;
  const receipts: ClaimReceipt[] = [];
  for (const role of ["creator", "partner"] as const) {
    const signer = role === "creator" ? args.creator : args.treasury;
    const amount = role === "creator" ? s.creatorQuoteFee : s.partnerQuoteFee;
    if (amount.isZero()) continue;
    const params = { pool, payer: signer.publicKey, maxBaseAmount: new BN(0), maxQuoteAmount: amount };
    const draft = role === "creator" ? await client.creator.claimCreatorTradingFee({ ...params, creator: signer.publicKey }) :
      await client.partner.claimPartnerTradingFee({ ...params, feeClaimer: signer.publicKey });
    receipts.push(await sendClaimLeg(c, {
      mint: args.mint, source: "dbc", role, pool: String(pool),
      recipient: String(signer.publicKey), quoteVault: String(s.quoteVault)
    }, signer, draft, cb));
  }
  if (s.isMigrated !== 0) {
    if (s.isMigrated !== 1) throw new Error("Marcador de migração DBC desconhecido.");
    const d = await inspectDamm(c, base, cfg, s.creator);
    if (!d.evidence.positions) throw new Error(d.evidence.problem ?? "Posições DAMM não verificadas.");
    for (const p of d.evidence.positions) {
      if (!p.role) continue;
      if (p.unclaimedBaseUnits !== "0") throw new Error("Esta posição também paga taxas no token base; o resgate contábil em SOL não é aplicável.");
      if (p.unclaimedQuoteLamports === "0") continue;
      const signer = p.role === "creator" ? args.creator : args.treasury;
      const draft = await d.cp.claimPositionFee({
        owner: signer.publicKey, pool: d.pool, position: new PublicKey(p.position),
        positionNftAccount: new PublicKey(p.nftAccount), tokenAMint: base, tokenBMint: NATIVE_MINT,
        tokenAVault: d.state.tokenAVault, tokenBVault: d.state.tokenBVault, tokenAProgram: getTokenProgram(d.state.tokenAFlag),
        tokenBProgram: getTokenProgram(d.state.tokenBFlag)
      });
      receipts.push(await sendClaimLeg(c, {
        mint: args.mint, source: "damm-v2", role: p.role, pool: String(d.pool), position: p.position,
        recipient: String(signer.publicKey), quoteVault: String(d.state.tokenBVault)
      }, signer, draft, cb));
    }
  }
  const sum = (role: FeeRole) => receipts.filter(r => r.role === role)
    .reduce((n, r) => n + BigInt(r.receivedLamports), BigInt(0)).toString();
  // creator/partner: última assinatura por papel, para os consumidores antigos; receipts lista TODAS.
  return {
    creator: receipts.filter(r => r.role === "creator").at(-1)?.signature,
    partner: receipts.filter(r => r.role === "partner").at(-1)?.signature,
    creatorSol: asSol(sum("creator")), partnerSol: asSol(sum("partner")), receipts
  };
}
