import { Connection } from "@solana/web3.js";
import { getPairs, WSOL, type Pair } from "../adapters/dexscreener";
import { poolStatus, type PoolStatus } from "../adapters/meteora";
import { assertMarketMainnet, rpcUrl } from "../adapters/solana";
import { isMint, type Result } from "../adapters/types";
import { cached, TTL } from "../cache";
import { isRehearsal, type Project } from "../projects/schema";
import { listProjects } from "../projects/store";
import { validSlot } from "./phase-evidence";
import { addEvent, addSnapshot, getMarketTrack, startTrack, type ChainEventProof, type Snapshot } from "./store";

/**
 * Monitor contínuo: a cada ciclo lê indexador + on-chain para cada projeto com `tracking`,
 * grava um snapshot e registra eventos de ciclo de vida. Roda dentro do processo do Farol
 * (instrumentation.ts), sem serviço extra — custo zero.
 */
let timer: NodeJS.Timeout | null = null;
let busy = false;

export async function tick() {
  if (busy) return;
  busy = true;
  try {
    const projects = (await listProjects()).filter((p) => p.tracking && p.mint && !isRehearsal(p));
    for (const p of projects) {
      try {
        await sample(p.slug, p.mint!, p.launch);
      } catch (e) {
        console.error(`[farol] monitor ${p.slug}:`, e instanceof Error ? e.message : e);
      }
    }
  } finally {
    busy = false;
  }
}

type Phase = NonNullable<Snapshot["phase"]>;
type Discovery = NonNullable<Snapshot["discovery"]>;
type Launch = Pick<NonNullable<Project["launch"]>, "venue" | "poolAddress" | "configAddress">;
function matchesDbc(launch: Launch | undefined, chain: PoolStatus | null) {
  const dbc = chain?.sources.dbc;
  return !!dbc && !!chain.found && !!launch?.poolAddress && dbc.pool === launch.poolAddress &&
    (!launch.configAddress || dbc.config === launch.configAddress);
}

/** Descoberta do pool, cotação executável e verificação de perfil são evidências independentes. */
export type MarketEvidence = {
  discovery: Discovery; reason: string; phase: Phase; poolAddress: string | null;
  executable: "nao-consultado"; verified: "nao-consultado"; phaseReadAt: string | null;
  dbcSlot: number | null; dammSlot: number | null; curveReserveSol: number | null;
};
export type MarketResponse = Result<Pair[]> & { market: MarketEvidence } & Pick<Snapshot, "lastValidPrice" | "lastValidLiquidity">;

export function selectMarket(mint: string, pairs: Result<Pair[]>, launch: Launch | undefined, chain: PoolStatus | null, phaseReadAt: string | null): MarketResponse {
  const dbc = launch?.venue === "meteora-dbc";
  let phase: Phase = "aberto";
  let expected = launch?.poolAddress ?? null;
  if (dbc) {
    if (!chain || !matchesDbc(launch, chain) || !validSlot(chain.sources.dbc?.slot)) phase = "desconhecida";
    else if (chain.phase === "damm-v2" && chain.migrated && validSlot(chain.sources.damm?.slot) && isMint(chain.sources.damm?.pool)) {
      phase = "damm-v2"; expected = chain.sources.damm!.pool;
    }
    else if (chain.phase === "awaiting-external-migration" && chain.curveComplete === true) phase = "migracao";
    else phase = chain.phase === "curve" && !chain.migrated && chain.curveComplete === false ? "dbc" : "desconhecida";
  }
  const unknown = phase === "desconhecida" || phase === "migracao" || (dbc && !isMint(expected));
  const data = pairs.ok && !unknown ? pairs.data.filter(p =>
    p.chainId === "solana" && p.baseToken.address === mint &&
    (!expected || p.pairAddress === expected) && (!dbc || p.quoteToken.address === WSOL)
  ) : [];
  const discovery: Discovery = !pairs.ok || unknown ? "indisponivel" : data.length ? "descoberto" : "sem-par";
  const reason = !pairs.ok ? `Indexador indisponível: ${pairs.error}` :
    unknown ? (phase === "migracao" ? "Curva concluída; pool de destino ainda não confirmado." : "Não foi possível confirmar o pool da fase na rede.") :
    data.length ? "Pool encontrado pelo indexador." : "Consulta concluída sem par correspondente.";
  const market: MarketEvidence = { discovery, reason, phase, poolAddress: unknown ? null : expected ?? data[0]?.pairAddress ?? null,
    executable: "nao-consultado", verified: "nao-consultado", phaseReadAt: phase === "desconhecida" ? null : phaseReadAt,
    dbcSlot: dbc && matchesDbc(launch, chain) && validSlot(chain?.sources.dbc?.slot) ? chain!.sources.dbc!.slot : null,
    dammSlot: phase === "damm-v2" ? chain?.sources.damm?.slot ?? null : null,
    curveReserveSol: phase === "dbc" || phase === "migracao" ? chain?.quoteReserveSol ?? null : null };
  return pairs.ok ? { ...pairs, data, market } : { ...pairs, market };
}

export async function readProjectMarket(mint: string, launch?: Launch) {
  const [pairs, reading] = await Promise.all([
    getPairs(mint),
    launch?.venue === "meteora-dbc" && launch.poolAddress
      ? cached(`dbc:status:${mint}:${launch.poolAddress}:${launch.configAddress ?? ""}:${rpcUrl()}`, TTL.pairs, async () => {
        await assertMarketMainnet();
        const signal = AbortSignal.timeout(10_000);
        const conn = new Connection(rpcUrl(), { commitment: "confirmed", disableRetryOnRateLimit: true,
          fetchMiddleware: (url, init, send) => send(url, { ...init, signal }) });
        return poolStatus(mint, conn, launch.configAddress ? { expectedPool: launch.poolAddress!, expectedConfig: launch.configAddress } : undefined);
      }).catch(() => null)
      : null,
  ]);
  const candidate = reading?.value ?? null;
  const chain = matchesDbc(launch, candidate) ? candidate : null;
  const response = selectMarket(mint, pairs, launch, chain, reading?.fetchedAt ?? null);
  return { response: { ...response, servedAt: new Date().toISOString() }, chain: response.market.phase === "desconhecida" ? null : chain };
}

async function sample(slug: string, mint: string, launch?: Launch) {
  let track = await getMarketTrack(slug);
  if (!track) track = await startTrack(slug, mint);
  if (!track || track.mint !== mint) return;
  const prev = track.snapshots.at(-1) ?? null;
  const { response: pairs, chain } = await readProjectMarket(mint, launch);
  const top = pairs.ok ? pairs.data[0] : undefined;
  const price = top?.priceUsd == null ? null : Number(top.priceUsd);
  const snap: Snapshot = {
    at: new Date().toISOString(),
    discovery: pairs.market.discovery, phase: pairs.market.phase, poolAddress: pairs.market.poolAddress,
    dbcPool: chain?.sources.dbc?.pool ?? null, dbcConfig: chain?.sources.dbc?.config ?? null,
    marketReadAt: pairs.ok ? pairs.fetchedAt : null, chainReadAt: pairs.market.phaseReadAt, dbcSlot: pairs.market.dbcSlot, dammSlot: pairs.market.dammSlot,
    priceUsd: price,
    lastValidPrice: top && price != null && pairs.ok ? { usd: price, at: pairs.fetchedAt, pool: top.pairAddress } : prev?.lastValidPrice ?? null,
    lastValidLiquidity: top?.liquidity?.usd != null && pairs.ok ? { usd: top.liquidity.usd, at: pairs.fetchedAt, pool: top.pairAddress } : prev?.lastValidLiquidity ?? null,
    liquidityUsd: top?.liquidity?.usd ?? null,
    quoteReserve: top?.liquidity?.quote ?? null, quoteMint: top?.quoteToken.address ?? null,
    marketCapUsd: top?.marketCap ?? null,
    fdvUsd: top?.fdv ?? null,
    volume24hUsd: top?.volume?.h24 ?? null,
    buys24h: top?.txns?.h24?.buys ?? null,
    sells24h: top?.txns?.h24?.sells ?? null,
    curveProgress: chain?.curveProgress ?? null,
    migrated: !chain || chain.phase === "migration-unverified" ? null : chain.migrated,
    curveComplete: chain?.curveComplete ?? null, lpLockVerified: chain?.lpLockVerified ?? null,
    feesUnclaimedSol: chain?.fees ? chain.fees.creatorUnclaimedSol + chain.fees.partnerUnclaimedSol : null,
    feesClaimedSol: chain?.fees ? chain.fees.creatorClaimedSol + chain.fees.partnerClaimedSol : null,
    source: [pairs.ok ? "DEX Screener" : null, chain ? (chain.migrated ? "Meteora DBC/DAMM v2" : "Meteora DBC") : null].filter(Boolean).join(" + ") || "sem leitura",
  };
  const { signals, events } = confirmSignals(prev, snap);
  for (const e of events) {
    if (!track.events.some(old => old.kind === e.kind && old.detail === e.detail && (!e.proof || old.proof))) await addEvent(slug, e.kind, e.detail, e.proof);
  }
  await addSnapshot(slug, { ...snap, signals });
}

/** Duas leituras independentes, consecutivas e do mesmo pool; falha/cache não confirma nada. */
export function confirmSignals(prev: Snapshot | null, now: Snapshot) {
  const consecutive = (a?: string | null, b?: string | null) => {
    if (!a || !b) return false;
    const gap = Date.parse(b) - Date.parse(a);
    // O monitor normal coleta a cada minuto. Uma pausa longa não vale como segunda confirmação.
    return gap > 0 && gap <= 5 * 60_000;
  };
  const signals: NonNullable<Snapshot["signals"]> = prev?.signals
    ? { ...prev.signals, indexed: [...(prev.signals.indexed ?? [])], milestones: [...(prev.signals.milestones ?? [])] }
    : { indexed: [], migrated: false, locked: false, milestones: [], pool: null, baseline: null, dropActive: false, sellActive: false };
  // Flags anteriores sem origem eram ambíguas. Conservar eventos no disco, não
  // herdá-los como provas nem impedir uma futura confirmação para o pool atual.
  const origin = now.dbcPool && now.dbcConfig && validSlot(now.dbcSlot) ? `${now.dbcPool}:${now.dbcConfig}` : null;
  if (!signals.chainEvidence || (origin && signals.chainEvidence.origin !== origin)) {
    signals.migrated = signals.locked = false; signals.milestones = [];
    signals.chainEvidence = origin ? { origin, destination: null } : undefined;
  }
  if (signals.chainEvidence && now.phase === "damm-v2" && now.poolAddress && validSlot(now.dammSlot) &&
      signals.chainEvidence.destination !== now.poolAddress) {
    signals.migrated = signals.locked = false;
    signals.chainEvidence = { ...signals.chainEvidence, destination: now.poolAddress };
  }
  const events: { kind: string; detail: string; proof?: ChainEventProof }[] = [];
  const emit = (kind: string, detail: string, proof?: ChainEventProof) => events.push({ kind, detail, proof });
  const pool = now.poolAddress;
  if (now.discovery === "descoberto" && pool && now.marketReadAt) {
    if (signals.pool !== pool) Object.assign(signals, { pool, baseline: null, dropActive: false, sellActive: false });
    const same = prev?.discovery === "descoberto" && prev.poolAddress === pool && !!prev.marketReadAt;
    const fresh = same && consecutive(prev.marketReadAt, now.marketReadAt);
    if (fresh && !signals.indexed.includes(pool)) {
      signals.indexed.push(pool);
      emit("indexado", `DEX Screener confirmou o pool ${pool} em duas leituras (${now.phase}).`);
    }
    const l = now.liquidityUsd;
    if (l != null && (!same || fresh)) {
      const base = signals.baseline;
      if (base == null) signals.baseline = l;
      else if (l < base / 2) {
        if (fresh && prev.liquidityUsd != null && prev.liquidityUsd < base / 2 && !signals.dropActive) {
          signals.dropActive = true;
          emit("alerta", `Liquidez bilateral abaixo da metade da referência de US$ ${base} no pool ${pool} desde ${prev.marketReadAt}.`);
        }
      } else if (!signals.dropActive || (fresh && prev.liquidityUsd != null && prev.liquidityUsd >= base / 2)) {
        signals.baseline = l;
        signals.dropActive = false;
      }
    }
    const sellImbalance = (s: Snapshot) => s.buys24h == null || s.sells24h == null ? null :
      s.sells24h + s.buys24h > 50 && s.sells24h > s.buys24h * 2;
    if (fresh) {
      const imbalance = sellImbalance(now);
      if (imbalance !== null && imbalance === sellImbalance(prev) && signals.sellActive !== imbalance) {
        signals.sellActive = imbalance;
        if (imbalance) emit("alerta", `Vendas 24 h acima do dobro das compras no pool ${pool} desde ${prev.marketReadAt}.`);
      }
    }
  }
  if (prev && consecutive(prev.chainReadAt, now.chainReadAt) && now.dbcPool && prev.dbcPool === now.dbcPool &&
    now.dbcConfig && prev.dbcConfig === now.dbcConfig && validSlot(prev.dbcSlot) && validSlot(now.dbcSlot)) {
    const proven = now.phase === "damm-v2" && prev.phase === now.phase && !!pool && prev.poolAddress === pool &&
      validSlot(now.dammSlot) && validSlot(prev.dammSlot) && now.dammSlot > prev.dammSlot && now.migrated === true && prev.migrated === true;
    if (proven && !signals.migrated) {
      emit("graduou", `Migração para o pool DAMM v2 ${pool} confirmada on-chain.`,
        { phase: "damm-v2", pool, fromSlot: prev.dammSlot!, toSlot: now.dammSlot! });
      signals.migrated = true;
    }
    if (proven && !signals.locked && now.lpLockVerified === true && prev.lpLockVerified === true) {
      emit("lp-travada", `Travamento da LP do pool ${pool} verificado on-chain.`,
        { phase: "damm-v2", pool, fromSlot: prev.dammSlot!, toSlot: now.dammSlot! });
      signals.locked = true;
    }
    for (const m of [0.25, 0.5, 0.75]) {
      if (now.phase === "dbc" && prev.phase === "dbc" && pool === now.dbcPool && prev.poolAddress === pool &&
        now.dbcSlot > prev.dbcSlot &&
        now.curveProgress != null && prev.curveProgress != null && Math.min(now.curveProgress, prev.curveProgress) >= m && !signals.milestones.includes(m)) {
        signals.milestones.push(m);
        emit("marco", `Curva observada em pelo menos ${m * 100}%.`, { phase: "dbc", pool, fromSlot: prev.dbcSlot, toSlot: now.dbcSlot });
      }
    }
  }
  return { signals, events };
}

export function startMonitor(intervalMs = 60_000) {
  if (timer) return;
  timer = setInterval(() => void tick(), intervalMs);
  setTimeout(() => void tick(), 5_000);
  console.log(`[farol] monitor ligado (${intervalMs / 1000}s)`);
}
