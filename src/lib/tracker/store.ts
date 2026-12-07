import { dataPath, readJson, updateJson } from "../jsonstore";
import { cashLedger, minus, reconcileCosts, runCosts, sumKnown, valueUsd, type ClaimIntent, type ClaimReceipt, type ClaimRecord, type Cost, type CostRun, type LegacyClaim } from "../ledger";
import { persistClaim, readClaimJournal } from "../ledger-journal";
import { observedPhase, validSlot } from "./phase-evidence";

/**
 * Snapshots de mercado por projeto (1 por minuto, 30 dias ≈ 43 200 pontos → compactado por hora após 48 h).
 * Tudo que entra aqui tem fonte e horário; o que o indexador não informa fica null, nunca zero.
 */
export type Snapshot = {
  at: string;
  // Campos opcionais: os arquivos anteriores não identificavam o pool nem a idade da leitura.
  discovery?: "indisponivel" | "sem-par" | "descoberto";
  marketReadAt?: string | null;
  chainReadAt?: string | null;
  dbcPool?: string | null;
  dbcConfig?: string | null;
  dbcSlot?: number | null;
  dammSlot?: number | null;
  poolAddress?: string | null;
  phase?: "dbc" | "migracao" | "damm-v2" | "aberto" | "desconhecida";
  curveComplete?: boolean | null;
  lpLockVerified?: boolean | null;
  fdvUsd?: number | null;
  quoteReserve?: number | null;
  quoteMint?: string | null;
  lastValidPrice?: { usd: number; at: string; pool: string } | null;
  lastValidLiquidity?: { usd: number; at: string; pool: string } | null;
  signals?: {
    indexed: string[]; migrated: boolean; locked: boolean; milestones: number[];
    chainEvidence?: { origin: string; destination: string | null };
    pool: string | null; baseline: number | null; dropActive: boolean; sellActive: boolean;
  };
  priceUsd: number | null;
  liquidityUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  buys24h: number | null;
  sells24h: number | null;
  /** Fase da curva lida on-chain (Meteora): 0..1, ou null fora da DBC. */
  curveProgress: number | null;
  migrated: boolean | null;
  /** Taxas não reclamadas e já reclamadas (SOL) somando criador + tesouraria, lidas on-chain. */
  feesUnclaimedSol: number | null;
  feesClaimedSol: number | null;
  source: string;
};

export type ChainEventProof = { phase: "dbc" | "damm-v2"; pool: string; fromSlot: number; toSlot: number };
export type Track = {
  slug: string;
  mint: string;
  startedAt: string;
  snapshots: Snapshot[];
  /** Eventos de ciclo de vida: lançado, indexado, graduou, taxas reclamadas, sinal de interrupção… */
  events: { at: string; kind: string; detail: string; proof?: ChainEventProof }[];
  /** Custos lançados à mão ou pela automação (US$). */
  costsUsd: Cost[];
  /** Histórico anterior ao ledger por assinatura; nunca reescrito para "corrigir" uma cotação. */
  claimsUsd: LegacyClaim[];
  claimLedger?: ClaimRecord[];
};

const file = (slug: string) => dataPath("track", `${slug}.json`);

export const getMarketTrack = (slug: string) => readJson<Track | null>(file(slug), null);
export async function getTrack(slug: string): Promise<Track | null> {
  const t = await getMarketTrack(slug);
  return t && { ...t, claimLedger: await readClaimJournal(slug, t.claimLedger) };
}

export async function startTrack(slug: string, mint: string) {
  const existing = await getMarketTrack(slug);
  if (existing) {
    if (existing.mint !== mint) throw new Error("O mint do acompanhamento não corresponde ao projeto.");
    return existing;
  }
  const track = await updateJson<Track | null>(file(slug), null, (t) => {
    if (t && t.mint !== mint) throw new Error("O mint do acompanhamento não corresponde ao projeto.");
    return t ?? { slug, mint, startedAt: new Date().toISOString(), snapshots: [], events: [{ at: new Date().toISOString(), kind: "inicio", detail: "Acompanhamento iniciado." }], costsUsd: [], claimsUsd: [] };
  });
  return track!;
}

export async function addSnapshot(slug: string, s: Snapshot) {
  return updateJson<Track | null>(file(slug), null, (t) => {
    if (!t) return t;
    const snaps = [...t.snapshots, s];
    return { ...t, snapshots: compact(snaps) };
  });
}

export async function addEvent(slug: string, kind: string, detail: string, proof?: ChainEventProof) {
  return updateJson<Track | null>(file(slug), null, (t) =>
    t ? { ...t, events: [...t.events, { at: new Date().toISOString(), kind, detail, proof }].slice(-500) } : t,
  );
}

export async function syncRunCosts(slug: string, run: CostRun) {
  return updateJson<Track | null>(file(slug), null, (t) => {
    if (!t) throw new Error("Acompanhamento não iniciado.");
    const existing = new Set(t.costsUsd.map((c) => c.sourceKey));
    const added = runCosts(run).filter((c) => {
      if (existing.has(c.sourceKey)) return false;
      existing.add(c.sourceKey); return true;
    });
    return { ...t, costsUsd: [...t.costsUsd, ...added] };
  });
}

export async function saveClaim(slug: string, input: ClaimIntent | ClaimReceipt, rate: number | null) {
  const t = await readJson<Track | null>(file(slug), null);
  if (!t) throw new Error("Acompanhamento não iniciado.");
  return persistClaim(slug, input, rate, t.claimLedger);
}

/** Mantém 1/min nas últimas 48 h e 1/h antes disso. */
function compact(snaps: Snapshot[]) {
  const cut = Date.now() - 48 * 3600_000;
  const recent = snaps.filter((s) => Date.parse(s.at) >= cut);
  const old = snaps.filter((s) => Date.parse(s.at) < cut);
  const byHour = new Map<string, Snapshot>();
  for (const s of old) byHour.set(s.at.slice(0, 13), s);
  return [...byHour.values(), ...recent].slice(-50_000);
}

/** A versão antiga confundia conclusão da curva e migração. Não há como distinguir no histórico. */
export function marketSnapshot(s: Snapshot): Snapshot {
  return {
    at: s.at, priceUsd: s.priceUsd, liquidityUsd: s.liquidityUsd, marketCapUsd: s.marketCapUsd,
    discovery: s.discovery, marketReadAt: s.marketReadAt, chainReadAt: s.chainReadAt, poolAddress: s.poolAddress,
    phase: s.phase, dbcPool: s.dbcPool, dbcConfig: s.dbcConfig, dbcSlot: s.dbcSlot, dammSlot: s.dammSlot,
    fdvUsd: s.fdvUsd, quoteReserve: s.quoteReserve, quoteMint: s.quoteMint,
    lastValidPrice: s.lastValidPrice ? { usd: s.lastValidPrice.usd, at: s.lastValidPrice.at, pool: s.lastValidPrice.pool } : null,
    lastValidLiquidity: s.lastValidLiquidity ? { usd: s.lastValidLiquidity.usd, at: s.lastValidLiquidity.at, pool: s.lastValidLiquidity.pool } : null,
    volume24hUsd: s.volume24hUsd, buys24h: s.buys24h, sells24h: s.sells24h, ...observedPhase(s),
    feesUnclaimedSol: s.feesUnclaimedSol, feesClaimedSol: s.feesClaimedSol, source: s.source,
  };
}

export function publicSummary(t: Track, solUsd: number | null) {
  const last = t.snapshots.at(-1) ?? null;
  const first = t.snapshots[0] ?? null;
  const cut = last ? Date.parse(last.marketReadAt ?? last.at) - 86_400_000 : NaN;
  const dayAgo = t.snapshots.findLast((s) => s.priceUsd != null && s.poolAddress === last?.poolAddress &&
    Date.parse(s.marketReadAt ?? s.at) <= cut && Date.parse(s.marketReadAt ?? s.at) >= cut - 3600_000);
  const labels: Record<string, string> = { inicio: "Acompanhamento iniciado.", lancado: "Token lançado.", indexado: "Par indexado.", marco: "Marco da curva observado.", alerta: "Alerta do monitor de mercado.", graduou: "Mudança de fase observada pelo monitor.", "lp-travada": "Travamento da LP verificado pelo monitor." };
  return {
    last: last ? marketSnapshot(last) : null,
    ageHours: first ? (Date.now() - Date.parse(first.at)) / 3600_000 : 0,
    priceChange24h: last?.priceUsd && dayAgo?.priceUsd ? last.priceUsd / dayAgo.priceUsd - 1 : null,
    unclaimedUsd: valueUsd(last?.feesUnclaimedSol ?? null, solUsd),
    events: t.events.filter((e) => Object.hasOwn(labels, e.kind)).slice(-20).reverse().map(e => eventView(e, labels[e.kind])),
  };
}

function eventView(e: Track["events"][number], detail: string) {
  if (!["graduou","lp-travada","marco"].includes(e.kind)) return { at: e.at, kind: e.kind, detail };
  const p = e.proof;
  if (!p || !p.pool || p.phase !== (e.kind === "marco" ? "dbc" : "damm-v2") ||
    !validSlot(p.fromSlot) || !validSlot(p.toSlot) || p.fromSlot >= p.toSlot)
    return { at: e.at, kind: "histórico", detail: `Registro anterior (${e.kind}), sem os slots de confirmação.` };
  return { at: e.at, kind: e.kind, detail: `${detail} Pool ${p.pool}; slots ${p.fromSlot} e ${p.toSlot}.` };
}

/** Não somar caixa recém-recebido ao mesmo saldo ainda visível num snapshot antigo. */
export function claimableSol(t: Track | null) {
  const s = t?.snapshots.at(-1);
  if (!t || !s || s.feesUnclaimedSol == null) return null;
  const at = Date.parse(s.chainReadAt ?? s.at);
  if (!Number.isFinite(at) || (t.claimLedger ?? []).some((r) =>
    r.status === "pending" || (r.status === "confirmed" && Date.parse(r.settledAt ?? r.at) >= at)) ||
    (t.claimsUsd ?? []).some((r) => r.sol > 0 && Date.parse(r.at) >= at)) return null;
  return s.feesUnclaimedSol;
}

export function summarize(t: Track, solUsd: number | null, runs: CostRun[] = [], manualUsd = 0) {
  const market = publicSummary(t, solUsd);
  const reclaimable = claimableSol(t), unclaimedUsd = valueUsd(reclaimable, solUsd);
  const cash = cashLedger(t.claimsUsd ?? [], t.claimLedger ?? []);
  const costs = reconcileCosts(runs, t.costsUsd);
  const costsUsd = costs.uncertain.length ? null : sumKnown([...costs.known.map((c) => c.usd), manualUsd, cash.networkFeesUsd, cash.rentUsd]);
  const cashProfitUsd = minus(cash.claimedUsd, costsUsd);
  return {
    ...market, ...cash, claimableSol: reclaimable, unclaimedUsd, costsUsd, cashProfitUsd, potentialProfitUsd: sumKnown([cashProfitUsd, unclaimedUsd]),
    events: t.events.slice(-20).reverse().map(e => eventView(e, e.detail)),
  };
}
