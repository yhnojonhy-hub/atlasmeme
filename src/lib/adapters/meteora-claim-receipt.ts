import { ACCOUNT_SIZE, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction,
  createInitializeAccount3Instruction, getAssociatedTokenAddressSync, NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { CP_AMM_PROGRAM_ID, CpAmmIdl, deriveTokenVaultAddress } from "@meteora-ag/cp-amm-sdk";
import { DYNAMIC_BONDING_CURVE_PROGRAM_ID, DynamicBondingCurveIdl, deriveDbcTokenVaultAddress } from "@meteora-ag/dynamic-bonding-curve-sdk";
import { Connection, Keypair, PublicKey, SystemInstruction, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import bs58 from "bs58";
import type { FeeRole } from "./meteora-damm";

type Leg = {
  mint: string; source: "dbc" | "damm-v2"; role: FeeRole; pool: string; position?: string;
  recipient: string; quoteVault: string;
};
export type ClaimIntent = Leg & {
  signature: string; blockhash: string; lastValidBlockHeight: number;
  signedTransaction: string; // base64: retransmissível, sem chave privada.
};
export type ClaimReceipt = Leg & {
  signature: string; slot: number;
  /** WSOL do cofre pago nesta transação e desembrulhado para recipient; não inclui aluguel pré-existente. */
  receivedLamports: string;
  /** Diferença exata no saldo SOL do beneficiário, inclusive custo de rede e eventual aluguel de ATA base. */
  walletDeltaLamports: string; networkFeeLamports: string;
};
export type ClaimCallbacks = {
  /** Deve resolver só depois de gravar duravelmente; rejeição impede envio. */
  beforeSend?: (intent: ClaimIntent) => void | Promise<void>;
  /** Idempotente por assinatura. Falha de persistência não autoriza assinar outra transação. */
  afterConfirmed?: (receipt: ClaimReceipt) => void | Promise<void>;
};
export type ClaimResolution =
  | { status: "confirmed"; receipt: ClaimReceipt }
  | { status: "failed"; error: string }
  | { status: "pending" | "expired-unseen" };

function need(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
function integer(n: number) {
  need(Number.isSafeInteger(n) && n >= 0, "RPC não forneceu saldo/fee inteiro com precisão suficiente.");
  return BigInt(n);
}

/** Lê os papéis pelo IDL da versão instalada, não por offset ou pelo saldo estimado. */
function claimParts(tx: Transaction, leg: Leg) {
  const lp = leg.source === "damm-v2";
  const program = lp ? CP_AMM_PROGRAM_ID : DYNAMIC_BONDING_CURVE_PROGRAM_ID;
  const name = lp ? "claim_position_fee" : leg.role === "creator" ? "claim_creator_trading_fee" : "claim_trading_fee";
  const idl = (lp ? CpAmmIdl : DynamicBondingCurveIdl).instructions.find(i => i.name === name);
  const [ix, ...rest] = tx.instructions.filter(i => i.programId.equals(program));
  need(idl && ix && !rest.length && ix.data.subarray(0, 8).equals(Buffer.from(idl.discriminator)), "Instrução de claim não reconhecida.");
  const field = (name: string) => {
    const key = ix.keys[idl.accounts.findIndex(a => a.name === name)];
    need(key, `Conta ausente no claim: ${name}.`); return key.pubkey;
  };
  const mint = field(lp ? "token_a_mint" : "base_mint"), tokenProgram = field(lp ? "token_a_program" : "token_base_program");
  const owner = field(lp ? "signer" : leg.role === "creator" ? "creator" : "fee_claimer");
  const pool = field("pool"), vault = field(lp ? "token_b_vault" : "quote_vault");
  const ata = getAssociatedTokenAddressSync(mint, owner, false, tokenProgram);
  need(owner.toBase58() === leg.recipient && mint.toBase58() === leg.mint && pool.toBase58() === leg.pool &&
    vault.toBase58() === leg.quoteVault && vault.equals(lp ? deriveTokenVaultAddress(NATIVE_MINT, pool) : deriveDbcTokenVaultAddress(pool, NATIVE_MINT)) &&
    field(lp ? "token_b_mint" : "quote_mint").equals(NATIVE_MINT) && field("token_a_account").equals(ata) &&
    (lp ? field("position").toBase58() === leg.position : !leg.position), "Intenção diverge dos campos assinados do claim.");
  return { ix, mint, owner, ata, tokenProgram, quoteIndex: idl.accounts.findIndex(a => a.name === "token_b_account") };
}

/** Não fecha a ATA WSOL pessoal nem reutiliza conta com saldo pré-existente. */
function isolateQuote(parts: ReturnType<typeof claimParts>, tmp: PublicKey, rent: number) {
  const { ix, owner, mint, tokenProgram, ata, quoteIndex } = parts;
  const rewritten = new TransactionInstruction({ programId: ix.programId, data: ix.data,
    keys: ix.keys.map((k, i) => i === quoteIndex ? { ...k, pubkey: tmp } : k) });
  return new Transaction().add(
    createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, mint, tokenProgram),
    SystemProgram.createAccount({ fromPubkey: owner, newAccountPubkey: tmp, space: ACCOUNT_SIZE, lamports: rent, programId: TOKEN_PROGRAM_ID }),
    createInitializeAccount3Instruction(tmp, NATIVE_MINT, owner), rewritten, createCloseAccountInstruction(tmp, owner, owner));
}

function checkIntent(intent: ClaimIntent) {
  need((intent.source === "dbc" || intent.source === "damm-v2") && (intent.role === "creator" || intent.role === "partner") &&
    Number.isSafeInteger(intent.lastValidBlockHeight) && intent.lastValidBlockHeight >= 0, "Intenção incompleta.");
  const tx = Transaction.from(Buffer.from(intent.signedTransaction, "base64"));
  need(tx.verifySignatures() && tx.signature && bs58.encode(tx.signature) === intent.signature &&
    tx.recentBlockhash === intent.blockhash && tx.feePayer?.toBase58() === intent.recipient, "Intenção/assinatura inválida.");
  const parts = claimParts(tx, intent);
  const tmp = parts.ix.keys[parts.quoteIndex].pubkey;
  const { lamports } = SystemInstruction.decodeCreateAccount(tx.instructions[1]);
  const expected = isolateQuote(parts, tmp, lamports);
  expected.feePayer = tx.feePayer; expected.recentBlockhash = tx.recentBlockhash;
  need(expected.serializeMessage().equals(tx.serializeMessage()), "Pacote de claim contém instruções inesperadas.");
  return { tx, tmp, ata: parts.ata };
}

/** Reconsulta a assinatura original inclusive depois de expirado o blockhash; nunca assina substituta.
 * expired-unseen NÃO é recibo nem prova de não inclusão em um RPC sem histórico. */
export async function resolveClaimIntent(c: Connection, intent: ClaimIntent, rebroadcast = false): Promise<ClaimResolution> {
  const { tx, tmp, ata } = checkIntent(intent);
  const record = await c.getTransaction(intent.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  if (record?.meta) {
    const msg = record.transaction.message;
    need(record.transaction.signatures[0] === intent.signature && Buffer.from(msg.serialize()).equals(tx.serializeMessage()), "Mensagem RPC não corresponde à intenção assinada.");
    if (record.meta.err) return { status: "failed", error: JSON.stringify(record.meta.err) };
    const keys = msg.staticAccountKeys.map(String);
    const vault = keys.indexOf(intent.quoteVault), payee = keys.indexOf(intent.recipient);
    need(vault >= 0 && payee === 0, "Cofre/beneficiário não constam do recibo.");
    const meta = record.meta;
    const amount = (balances: typeof meta.preTokenBalances) => {
      const b = balances?.find(b => b.accountIndex === vault && b.mint === NATIVE_MINT.toBase58());
      need(b && b.uiTokenAmount.decimals === 9, "RPC não comprovou o saldo WSOL do cofre.");
      return BigInt(b.uiTokenAmount.amount);
    };
    const received = amount(meta.preTokenBalances) - amount(meta.postTokenBalances);
    need(received >= BigInt(0), "Débito de cotação inconsistente no recibo.");
    const walletDelta = integer(meta.postBalances[payee]) - integer(meta.preBalances[payee]);
    const tmpIndex = keys.indexOf(String(tmp)), ataIndex = keys.indexOf(String(ata));
    const fee = integer(meta.fee), rent = integer(meta.postBalances[ataIndex]) - integer(meta.preBalances[ataIndex]);
    need(meta.preBalances[tmpIndex] === 0 && meta.postBalances[tmpIndex] === 0 && rent >= BigInt(0) &&
      walletDelta + fee + rent === received, "Crédito líquido na carteira não concilia com a baixa do cofre WSOL.");
    const { mint, source, role, pool, position, recipient, quoteVault, signature } = intent;
    return { status: "confirmed", receipt: { mint, source, role, pool, position, recipient, quoteVault, signature,
      slot: record.slot, receivedLamports: received.toString(), walletDeltaLamports: walletDelta.toString(),
      networkFeeLamports: fee.toString() } };
  }
  const status = (await c.getSignatureStatuses([intent.signature], { searchTransactionHistory: true })).value[0];
  if (status?.err && (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized")) {
    return { status: "failed", error: JSON.stringify(status.err) };
  }
  if (status || record) return { status: "pending" };
  if (await c.getBlockHeight("finalized") > intent.lastValidBlockHeight) return { status: "expired-unseen" };
  if (rebroadcast) {
    const sig = await c.sendRawTransaction(tx.serialize(), { preflightCommitment: "confirmed" });
    need(sig === intent.signature, "Assinatura inesperada na retransmissão.");
  }
  return { status: "pending" };
}

export async function sendClaimLeg(c: Connection, leg: Leg, signedBy: Keypair, draft: Transaction, cb: ClaimCallbacks) {
  const tmp = Keypair.generate();
  const tx = isolateQuote(claimParts(draft, leg), tmp.publicKey, await c.getMinimumBalanceForRentExemption(ACCOUNT_SIZE, "confirmed"));
  const valid = await c.getLatestBlockhash("confirmed");
  tx.recentBlockhash = valid.blockhash;
  tx.feePayer = signedBy.publicKey;
  tx.sign(signedBy, tmp);
  const wire = tx.serialize();
  const signature = bs58.encode(tx.signature!);
  const intent: ClaimIntent = { ...leg, signature, ...valid, signedTransaction: wire.toString("base64") };
  await cb.beforeSend?.(intent);
  // Mesmo se o RPC perder a resposta de envio/confirm, primeiro procurar a assinatura persistida.
  try {
    need(await c.sendRawTransaction(wire, { preflightCommitment: "confirmed" }) === signature, "RPC devolveu outra assinatura.");
    await c.confirmTransaction({ ...valid, signature }, "confirmed");
  } catch { /* O envio pode ter ocorrido; não assinar outra perna em caso de dúvida. */ }
  const result = await resolveClaimIntent(c, intent);
  if (result.status !== "confirmed") {
    throw Object.assign(new Error(`Claim ${signature}: ${result.status}. ${result.status === "failed" ? result.error : "Conciliar intenção antes de novo claim."}`),
      { intent, resolution: result });
  }
  await cb.afterConfirmed?.(result.receipt);
  return result.receipt;
}
