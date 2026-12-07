import { Connection } from "@solana/web3.js";
import { reconcileClaimIntent, type ClaimIntent } from "./adapters/meteora";
import { rpcUrl } from "./adapters/solana";
import { claimsEnabled } from "./env";

/** A falha on-chain ainda pode gastar tarifa. O status não informa o valor:
 * ler meta.fee ou manter a tarifa desconhecida até a próxima conciliação. */
export async function resolveLedgerClaim(intent: ClaimIntent, rebroadcast: boolean) {
  const c = new Connection(rpcUrl(), "confirmed");
  const resolution = await reconcileClaimIntent(intent, { connection: c, rebroadcast: rebroadcast && claimsEnabled() });
  if (resolution.status !== "failed") return resolution;
  const tx = await c.getTransaction(intent.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
  const fee = tx?.transaction.signatures[0] === intent.signature && tx.meta?.err ? tx.meta.fee : null;
  return { ...resolution, networkFeeLamports: fee != null && Number.isSafeInteger(fee) && fee >= 0 ? String(fee) : undefined };
}
