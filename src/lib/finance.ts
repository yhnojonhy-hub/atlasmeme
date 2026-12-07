import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getSolUsd } from "./adapters/dexscreener";
import { solBalance } from "./adapters/meteora";
import { env } from "./env";
import { dataPath, readJson, updateJson } from "./jsonstore";
import { cashLedger, minus, quote, reconcileCosts, solFromLamports, sumKnown, sumLamports, valueUsd, type Cost } from "./ledger";
import { projectLaunchCosts } from "./ledger-launch";
import { listRuns } from "./launcher/store";
import type { Run } from "./launcher/types";
import { confirmedMarket, isRehearsal, type Project } from "./projects/schema";
import { getProject, listProjects, withProjectOperation } from "./projects/store";
import { claimableSol, getTrack, marketSnapshot, type Track } from "./tracker/store";
import { listWallets } from "./wallets/vault";

/**
 * Financeiro consolidado. Regras:
 * - Lucro é caixa: taxas efetivamente reclamadas − custos. Posição em token e "a reclamar" aparecem à parte.
 * - Custos de projeto: pagos pela automação (domínio, rent) + lançados à mão (marketing, design…).
 * - Infra fixa (VM, RPC, domínio-base) é mensal, rateada por dia desde `since`, e não é atribuída a um projeto.
 */
export const FixedCostSchema = z.object({ requestId: z.uuid().optional(), item: z.string().trim().min(2).max(80), usdMonth: z.number().min(0).max(100_000), since: z.string().refine((v) => Number.isFinite(Date.parse(v)), "Data inválida.").optional() });
export const EntrySchema = z.object({ requestId: z.uuid().optional(), slug: z.string().trim().min(1).max(80).nullable(), item: z.string().trim().min(2).max(120), usd: z.number().min(0).max(1_000_000), at: z.string().optional() });

type FinanceFile = {
  fixed: { id: string; item: string; usdMonth: number; since: string }[];
  /** Lançamentos manuais: slug null = infra/geral. */
  entries: { id: string; slug: string | null; item: string; usd: number; at: string }[];
};
const FILE = dataPath("finance.json");
const EMPTY: FinanceFile = { fixed: [], entries: [] };

export const readFinance = () => readJson<FinanceFile>(FILE, EMPTY);

export async function addFixedCost(input: z.input<typeof FixedCostSchema>) {
  const v = FixedCostSchema.parse(input);
  const row = { id: v.requestId ?? randomUUID(), item: v.item, usdMonth: v.usdMonth, since: v.since ?? new Date().toISOString() };
  const f = await updateJson<FinanceFile>(FILE, EMPTY, (f) => {
    const old = f.fixed.find((x) => x.id === row.id);
    if (old && (old.item !== row.item || old.usdMonth !== row.usdMonth || (v.since && old.since !== v.since))) throw new Error("Identificador reutilizado para outro custo.");
    return old ? f : { ...f, fixed: [...f.fixed, row] };
  });
  return f.fixed.find((x) => x.id === row.id)!;
}
export async function removeFixedCost(id: string) {
  await updateJson<FinanceFile>(FILE, EMPTY, (f) => ({ ...f, fixed: f.fixed.filter((x) => x.id !== id) }));
}
export async function addEntry(input: z.input<typeof EntrySchema>) {
  const v = EntrySchema.parse(input);
  const row = { id: v.requestId ?? randomUUID(), slug: v.slug, item: v.item, usd: v.usd, at: v.at ?? new Date().toISOString() };
  const save = () => updateJson<FinanceFile>(FILE, EMPTY, async (f) => {
    const old = f.entries.find((x) => x.id === row.id);
    if (old && (old.item !== row.item || old.slug !== row.slug || old.usd !== row.usd || (v.at && old.at !== v.at))) throw new Error("Identificador reutilizado para outro lançamento.");
    if (!old && v.slug && (await getProject(v.slug))?.stage === "encerrado") throw new Error("Projeto encerrado; novas despesas estão suspensas.");
    return old ? f : { ...f, entries: [...f.entries, row] };
  });
  const f = await (v.slug ? withProjectOperation(v.slug, save) : save());
  return f.entries.find((x) => x.id === row.id)!;
}
export async function removeEntry(id: string) {
  await updateJson<FinanceFile>(FILE, EMPTY, (f) => ({ ...f, entries: f.entries.filter((x) => x.id !== id) }));
}

export type ProjectFinance = {
  slug: string;
  name: string;
  ticker: string;
  stage: Project["stage"];
  venue: string;
  mint: string | null;
  launched: boolean;
  runStatus: Run["status"] | null;
  runId: string | null;
  tracking: boolean;
  startedAt: string;
  /** Custos (US$) por origem. */
  costs: ReturnType<typeof projectCosts>;
  cash: ReturnType<typeof cashLedger>;
  claimedUsd: number | null;
  unclaimedUsd: number | null;
  feesTotalSol: number | null;
  unclaimedSol: number | null;
  cashProfitUsd: number | null;
  potentialProfitUsd: number | null;
  wallets: { pubkey: string; role: string; sol: number | null; usd: number | null }[];
  walletsUsd: number | null;
  market: { priceUsd: number | null; liquidityUsd: number | null; marketCapUsd: number | null; volume24hUsd: number | null; curveProgress: number | null; migrated: boolean | null; at: string | null };
  hostnames: string[];
  links: Project["links"];
};

export type FinanceOverview = {
  at: string;
  solUsd: number | null;
  /** Carteira principal da operação (Phantom/Ledger etc.): só o endereço público, lido de FAROL_OWNER_WALLET. */
  owner: { pubkey: string; sol: number | null; usd: number | null } | null;
  projects: ProjectFinance[];
  totals: {
    projects: number;
    launched: number;
    costsProjectsUsd: number | null;
    infraEntriesUsd: number;
    fixedMonthlyUsd: number;
    fixedToDateUsd: number;
    costsAllUsd: number | null;
    claimedUsd: number | null;
    claimedLamports: string | null;
    unclaimedUsd: number | null;
    unclaimedSol: number | null;
    cashProfitUsd: number | null;
    netResultUsd: number | null;
    potentialNetUsd: number | null;
    potentialProfitUsd: number | null;
    walletsSol: number | null;
    walletsUsd: number | null;
    burnPerDayUsd: number;
  };
  fixed: FinanceFile["fixed"];
  infraEntries: FinanceFile["entries"];
};

function projectCosts(runs: Run[], track: Track | null, manual: FinanceFile["entries"], cash: ReturnType<typeof cashLedger>, launch: Cost[]) {
  const { known, uncertain } = reconcileCosts(runs, [...(track?.costsUsd ?? []), ...launch]);
  const auto = known.map((c) => ({ ...c, source: "automação" as const }));
  const man = manual.map((c) => ({ item: c.item, usd: c.usd, at: c.at, source: "manual" as const }));
  const chain: (Cost & { source: string })[] = [];
  for (const r of track?.claimLedger ?? []) {
    for (const [label, amount] of [["Tarifa da rede", r.networkFeeLamports], ["Rent de contas", r.rentLamports]] as const) {
      if (amount === "0") continue;
      chain.push({ item: `${label} · ${r.role} · ${r.phase}`, lamports: amount ?? undefined, at: r.at, usd: valueUsd(amount === null ? null : solFromLamports(amount), r.solUsd), source: "resgate", signature: r.signature });
    }
  }
  const items: (Cost & { source: string })[] = [...auto, ...man, ...chain].sort((a, b) => a.at.localeCompare(b.at));
  const automation = uncertain.length ? null : sumKnown([...auto.map((c) => c.usd), cash.networkFeesUsd, cash.rentUsd]);
  const manualSum = man.reduce((a, c) => a + c.usd, 0);
  return { automation, manual: manualSum, total: sumKnown([automation, manualSum]), items, uncertain };
}

const balanceCache = new Map<string, { at: number; sol: number }>();
async function cachedBalance(pubkey: string) {
  const hit = balanceCache.get(pubkey);
  if (hit && Date.now() - hit.at < 60_000) return hit.sol;
  try {
    const sol = await solBalance(pubkey);
    balanceCache.set(pubkey, { at: Date.now(), sol });
    return sol;
  } catch {
    return hit?.sol ?? null;
  }
}

export async function financeOverview(opts: { balances?: boolean } = {}): Promise<FinanceOverview> {
  const [projects, runs, wallets, fin, rawPrice] = await Promise.all([listProjects(), listRuns(), listWallets(), readFinance(), getSolUsd().catch(() => null)]);
  const solUsd = quote(rawPrice);
  const runBySlug = new Map<string, Run>();
  for (const r of runs) if (!runBySlug.has(r.slug)) runBySlug.set(r.slug, r);

  const rows: ProjectFinance[] = [];
  for (const p of projects) {
    const projectRuns = runs.filter((r) => r.slug === p.slug);
    const run = projectRuns.find((r) => r.id === p.runId) ?? runBySlug.get(p.slug);
    const track = await getTrack(p.slug);
    const manual = fin.entries.filter((e) => e.slug === p.slug);
    const cash = cashLedger(track?.claimsUsd ?? [], track?.claimLedger ?? []);
    const costs = projectCosts(projectRuns, track, manual, cash, await projectLaunchCosts(p, projectRuns, solUsd));
    const sameMarket = !!track && !isRehearsal(p) && (!p.mint || track.mint === p.mint);
    const snap = sameMarket ? track.snapshots.at(-1) : null;
    const last = snap ? marketSnapshot(snap) : null;
    const claimedUsd = cash.claimedUsd;
    const unclaimedSol = isRehearsal(p) ? 0 : sameMarket ? claimableSol(track) : p.mint || track ? null : 0;
    const unclaimedUsd = valueUsd(unclaimedSol, solUsd);
    const ws = wallets.filter((w) => w.slug === p.slug);
    const walletRows = [];
    for (const w of ws) {
      const sol = opts.balances === false ? null : await cachedBalance(w.pubkey);
      walletRows.push({ pubkey: w.pubkey, role: w.role, sol, usd: sol != null && solUsd ? sol * solUsd : null });
    }
    const walletsUsd = sumKnown(walletRows.map((w) => w.usd));
    rows.push({
      slug: p.slug,
      name: p.name,
      ticker: p.ticker,
      stage: p.stage,
      venue: p.launch?.venue ?? p.launchpad,
      mint: p.mint ?? null,
      launched: !!confirmedMarket(p, run),
      runStatus: run?.status ?? null,
      runId: run?.id ?? null,
      tracking: p.tracking,
      startedAt: run?.createdAt ?? p.createdAt ?? track?.startedAt ?? "",
      costs,
      cash,
      claimedUsd,
      unclaimedSol,
      unclaimedUsd,
      feesTotalSol: sumKnown([last?.feesClaimedSol ?? null, last?.feesUnclaimedSol ?? null]),
      cashProfitUsd: minus(claimedUsd, costs.total),
      potentialProfitUsd: minus(sumKnown([claimedUsd, unclaimedUsd]), costs.total),
      wallets: walletRows,
      walletsUsd,
      market: {
        priceUsd: last?.priceUsd ?? null,
        liquidityUsd: last?.liquidityUsd ?? null,
        marketCapUsd: last?.marketCapUsd ?? null,
        volume24hUsd: last?.volume24hUsd ?? null,
        curveProgress: last?.curveProgress ?? null,
        migrated: last?.migrated ?? null,
        at: last?.at ?? null,
      },
      hostnames: p.hostnames,
      links: p.links,
    });
  }

  const infraEntries = fin.entries.filter((e) => e.slug === null);
  const infraEntriesUsd = infraEntries.reduce((a, e) => a + e.usd, 0);
  const fixedMonthlyUsd = fin.fixed.reduce((a, f) => a + f.usdMonth, 0);
  const fixedToDateUsd = fin.fixed.reduce((a, f) => a + (f.usdMonth / 30) * Math.max(0, (Date.now() - Date.parse(f.since)) / 86_400_000), 0);
  const costsProjectsUsd = sumKnown(rows.map((r) => r.costs.total));
  const claimedUsd = sumKnown(rows.map((r) => r.claimedUsd));
  const unclaimedUsd = sumKnown(rows.map((r) => r.unclaimedUsd));
  const walletsSol = sumKnown(rows.flatMap((r) => r.wallets.map((w) => w.sol)));
  const costsAllUsd = sumKnown([costsProjectsUsd, infraEntriesUsd, fixedToDateUsd]);
  const ownerPk = env("FAROL_OWNER_WALLET");
  let owner: FinanceOverview["owner"] = null;
  if (ownerPk) {
    const sol = opts.balances === false ? null : await cachedBalance(ownerPk);
    owner = { pubkey: ownerPk, sol, usd: sol != null && solUsd ? sol * solUsd : null };
  }
  return {
    at: new Date().toISOString(),
    solUsd,
    owner,
    projects: rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt)),
    totals: {
      projects: rows.length,
      launched: rows.filter((r) => r.launched).length,
      costsProjectsUsd,
      infraEntriesUsd,
      fixedMonthlyUsd,
      fixedToDateUsd,
      costsAllUsd,
      claimedUsd,
      claimedLamports: sumLamports(rows.map((r) => r.cash.claimedLamports)),
      unclaimedUsd,
      unclaimedSol: sumKnown(rows.map((r) => r.unclaimedSol)),
      cashProfitUsd: minus(claimedUsd, costsProjectsUsd),
      netResultUsd: minus(claimedUsd, costsAllUsd),
      potentialNetUsd: minus(sumKnown([claimedUsd, unclaimedUsd]), costsAllUsd),
      potentialProfitUsd: minus(sumKnown([claimedUsd, unclaimedUsd]), costsProjectsUsd),
      walletsSol,
      walletsUsd: valueUsd(walletsSol, solUsd),
      burnPerDayUsd: fixedMonthlyUsd / 30,
    },
    fixed: fin.fixed,
    infraEntries,
  };
}
