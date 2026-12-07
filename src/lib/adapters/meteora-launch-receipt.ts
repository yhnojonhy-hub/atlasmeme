import { DYNAMIC_BONDING_CURVE_PROGRAM_ID, DynamicBondingCurveIdl } from "@meteora-ag/dynamic-bonding-curve-sdk";
import { Connection } from "@solana/web3.js";
import bs58 from "bs58";
import { rpcUrl } from "./solana";

/** Sem run, o cadastro manual não autoriza assinar. Localiza a inicialização pela
 * assinatura informada (não por busca de mint) e compara as contas pelos papéis do IDL. */
export async function verifyLegacyLaunch(r: { mint: string; pool: string; config: string; signature: string }, creator: string,
  conn = new Connection(rpcUrl(), "finalized")) {
  const tx = await conn.getParsedTransaction(r.signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
  if (!tx?.meta || tx.meta.err || tx.transaction.signatures[0] !== r.signature ||
      !tx.transaction.message.accountKeys.some(k => k.signer && String(k.pubkey) === creator)) return false;
  return tx.transaction.message.instructions.some(ix => {
    if (!ix.programId.equals(DYNAMIC_BONDING_CURVE_PROGRAM_ID) || !("data" in ix)) return false;
    const data = Buffer.from(bs58.decode(ix.data));
    const def = DynamicBondingCurveIdl.instructions.find(d => d.name.startsWith("initialize_virtual_pool_with_") &&
      data.subarray(0, 8).equals(Buffer.from(d.discriminator)));
    if (!def) return false;
    const key = (name: string) => String(ix.accounts[def.accounts.findIndex(a => a.name === name)]);
    return key("base_mint") === r.mint && key("pool") === r.pool && key("config") === r.config &&
      key("creator") === creator && key("payer") === creator;
  });
}
