import type { ClaimIntent as SignedIntent } from "./adapters/meteora-claim-receipt";

/** Valores on-chain são inteiros decimais em JSON. Só convertê-los em SOL na apresentação. */
export type Lamports = string;
export const solFromLamports = (v: Lamports) => Number(v) / 1e9;
export function lamports(v: string): Lamports {
  if (typeof v !== "string" || !/^(0|[1-9]\d*)$/.test(v)) throw new Error("Valor de lamports inválido.");
  return v;
}
export const quote = (v: number | null | undefined) => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
export function valueUsd(sol: number | null, rate: number | null) {
  return sol === 0 ? 0 : sol !== null && quote(rate) !== null ? sol * rate! : null;
}
export const sumKnown = (xs: (number | null)[]) => xs.reduce<number | null>((a, x) => a === null || x === null ? null : a + x, 0);
export const minus = (a: number | null, b: number | null) => a === null || b === null ? null : a - b;
export function sumLamports(xs: (Lamports | null)[]): Lamports | null {
  let total = BigInt(0);
  for (const x of xs) { if (x === null) return null; total += BigInt(lamports(x)); }
  return String(total);
}

export type Cost = { item: string; usd: number | null; at: string; ref?: string; sourceKey?: string; lamports?: string; signature?: string };
export type CostRun = { id: string; costsUsd: Cost[]; steps?: { id: string; output: Record<string, unknown> }[] };

/** As linhas da run são append-only. Duas despesas do mesmo valor continuam distintas. */
export function runCosts(run: CostRun): Cost[] {
  const purchase = run.steps?.find((s) => s.id === "dominio")?.output;
  return run.costsUsd.map((c, i) => {
    const ref = c.ref ?? (purchase && typeof purchase.purchaseRef === "string" && purchase.priceUsd === c.usd && c.item === `Domínio ${purchase.domain} (1º ano)` ? purchase.purchaseRef : undefined);
    return { ...c, ref, sourceKey: c.sourceKey ?? `run:${run.id}:cost:${i}` };
  });
}

/** O código antigo copiava item e valor da run, trocando a data e perdendo a origem.
 * Mostrar as possíveis cópias à parte: não somá-las duas vezes nem apagá-las.
 */
export function reconcileCosts(runs: CostRun[], tracked: Cost[]) {
  const known: Cost[] = [];
  const uncertain: Cost[] = [];
  const keyed = new Map<string, Cost>();
  const tag = (c: Cost) => JSON.stringify([c.item, c.usd, c.lamports ?? null]);
  function addKeyed(c: Cost) {
    const ids = [c.sourceKey, c.ref].filter((s): s is string => !!s);
    const old = ids.map((id) => keyed.get(id)).find((v) => v !== undefined);
    if (old && tag(old) !== tag(c)) { uncertain.push(c); return; }
    if (!old) known.push(c);
    for (const id of ids) keyed.set(id, old ?? c);
  }
  for (const r of runs) for (const c of runCosts(r)) addKeyed(c);
  for (const c of tracked) if (c.sourceKey || c.ref) addKeyed(c);
  const evidenced = new Set(known.map(tag));
  const seenLegacy = new Set<string>();
  for (const c of tracked) {
    if (c.sourceKey || c.ref) continue;
    const key = tag(c);
    if (evidenced.has(key) || seenLegacy.has(key)) uncertain.push(c);
    else known.push(c);
    seenLegacy.add(key);
  }
  return { known, uncertain };
}

/** Recibo de uma assinatura. null = componente ainda sem evidência; não é zero. */
export type ClaimIntent = {
  signature: string;
  wallet: string;
  role: "creator" | "partner";
  phase: string;
  lastValidBlockHeight: number;
  pool?: string;
  position?: string;
  /** Necessária para conciliar a mesma assinatura após reinício. Nunca devolver em uma API. */
  intent?: SignedIntent;
};
export type ClaimReceipt = ClaimIntent & {
  status: "confirmed" | "failed";
  slot?: number;
  walletDeltaLamports?: string;
  grossLamports: Lamports | null;
  networkFeeLamports: Lamports | null;
  rentLamports: Lamports | null;
};
export type ClaimRecord = ClaimIntent & {
  status: "pending" | ClaimReceipt["status"];
  at: string;
  settledAt?: string;
  slot?: number;
  walletDeltaLamports?: string;
  solUsd: number | null;
  grossLamports: Lamports | null;
  networkFeeLamports: Lamports | null;
  rentLamports: Lamports | null;
};
export type LegacyClaim = { usd: number | null; sol: number; at: string; tx?: string };

export const needsReconciliation = (c: ClaimRecord) => c.status === "pending" ||
  c.grossLamports === null || c.networkFeeLamports === null || c.rentLamports === null;

/** Idempotência pela assinatura, sem confundir a tesouraria com o criador ou fases diferentes. */
export function applyClaim(rows: ClaimRecord[], input: ClaimIntent | ClaimReceipt, rate: number | null, at: string): ClaimRecord[] {
  if (!input.signature || !input.wallet || !input.phase) throw new Error("Recibo sem identidade.");
  const old = rows.find((r) => r.signature === input.signature);
  if (old && (old.phase !== input.phase || old.wallet !== input.wallet || old.role !== input.role)) throw new Error("Assinatura com identidade divergente.");
  const empty: ClaimRecord = { ...input, at, solUsd: quote(rate), status: "pending", grossLamports: null, networkFeeLamports: null, rentLamports: null };
  const next = { ...(old ?? empty) };
  if ("status" in input) {
    if (next.status !== "pending" && next.status !== input.status) throw new Error("Estado de recibo divergente.");
    next.settledAt ??= at;
    next.status = input.status;
    if (input.slot !== undefined) {
      if (!Number.isSafeInteger(input.slot) || input.slot < 0 || (next.slot !== undefined && next.slot !== input.slot)) throw new Error("Slot de recibo divergente.");
      next.slot = input.slot;
    }
    if (input.walletDeltaLamports !== undefined) {
      if (!/^-?(0|[1-9]\d*)$/.test(input.walletDeltaLamports) || (next.walletDeltaLamports !== undefined && next.walletDeltaLamports !== input.walletDeltaLamports)) throw new Error("Delta de carteira divergente.");
      next.walletDeltaLamports = input.walletDeltaLamports;
    }
    for (const k of ["grossLamports", "networkFeeLamports", "rentLamports"] as const) {
      if (input[k] == null) continue;
      const v = lamports(input[k]);
      if (next[k] !== null && next[k] !== v) throw new Error("Valores divergentes para a mesma assinatura.");
      next[k] = v;
    }
    if (input.status === "failed") {
      // Uma transação revertida não move o principal nem cria contas, mas pode consumir tarifa.
      next.grossLamports = next.rentLamports = "0";
    }
  }
  return old ? rows.map((r) => r === old ? next : r) : [...rows, next];
}

function legacyLamports(sol: number) {
  const n = Math.round(sol * 1e9);
  return Number.isSafeInteger(n) && n >= 0 && Math.abs(sol * 1e9 - n) < 0.00001 ? String(n) : null;
}

export function cashLedger(rawLegacy: LegacyClaim[], records: ClaimRecord[]) {
  const exact = new Set<string>();
  const legacy = rawLegacy.filter((c) => {
    if (!c.tx) return true;
    const key = JSON.stringify([c.tx, c.at, c.sol, c.usd]);
    if (exact.has(key)) return false;
    exact.add(key); return true;
  });
  const legacyUsd = legacy.map((c) => c.sol > 0 && c.usd === 0 ? null : c.usd);
  const amounts = (k: "grossLamports" | "networkFeeLamports" | "rentLamports") => records.map((r) => r[k]);
  const priced = (k: "grossLamports" | "networkFeeLamports" | "rentLamports") => records.map((r) => valueUsd(r[k] === null ? null : solFromLamports(r[k]), r.solUsd));
  // Uma linha antiga podia agregar duas assinaturas e guardar só uma. Não repartir nem
  // somar de novo a um recibo atual com assinatura coincidente.
  const sigs = new Set<string>();
  const overlap = legacy.some((c) => {
    if (!c.tx) return false;
    const duplicate = sigs.has(c.tx) || records.some((r) => r.signature === c.tx);
    sigs.add(c.tx); return duplicate;
  });
  const confirmed = records.filter((r) => r.status === "confirmed");
  return {
    claimedLamports: overlap ? null : sumLamports([...legacy.map((c) => legacyLamports(c.sol)), ...amounts("grossLamports")]),
    confirmedLamports: sumLamports(confirmed.map((r) => r.grossLamports)),
    legacyReportedLamports: sumLamports(legacy.map((c) => legacyLamports(c.sol))),
    claimedUsd: overlap ? null : sumKnown([...legacyUsd, ...priced("grossLamports")]),
    networkFeeLamports: legacy.length ? null : sumLamports(amounts("networkFeeLamports")),
    rentLamports: legacy.length ? null : sumLamports(amounts("rentLamports")),
    networkFeesUsd: legacy.length ? null : sumKnown(priced("networkFeeLamports")),
    rentUsd: legacy.length ? null : sumKnown(priced("rentLamports")),
    pending: records.filter(needsReconciliation).length,
    legacyCount: legacy.length,
    duplicateLegacyRows: rawLegacy.length - legacy.length,
    overlap,
  };
}
