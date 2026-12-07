"use client";

import { useEffect, useState } from "react";
import { fmt } from "@/lib/format";
import type { Snapshot } from "@/lib/tracker/store";
import { observedPhase } from "@/lib/tracker/phase-evidence";
import { Alert, Section, Stat } from "./ui";

type TrackResp = {
  ok: boolean;
  tracking: boolean;
  internal?: boolean;
  claimEnabled?: boolean;
  reconcileEnabled?: boolean;
  solUsd: number | null;
  summary: {
    last: Snapshot | null;
    ageHours: number;
    priceChange24h: number | null;
    costsUsd?: number | null;
    claimedUsd?: number | null;
    claimedLamports?: string | null;
    confirmedLamports?: string | null;
    claimableSol?: number | null;
    pending?: number;
    unclaimedUsd: number | null;
    cashProfitUsd?: number | null;
    potentialProfitUsd?: number | null;
    events: { at: string; kind: string; detail: string }[];
  } | null;
  snapshots: Snapshot[];
  receipts?: { signature: string; phase: string; role: string; status: string; grossLamports: string | null }[];
};
const solText = (sol: number) => `${sol.toLocaleString("pt-BR", { maximumFractionDigits: 9 })} SOL`;

/**
 * Acompanhamento do começo ao fim: mercado, curva, taxas e lucro em caixa.
 * `publicView` (site do projeto) omite controles e contabilidade interna da operação.
 */
export function TrackPanel({ slug, publicView = false }: { slug: string; publicView?: boolean }) {
  const [d, setD] = useState<TrackResp | null>(null);
  const [claiming, setClaiming] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(`/api/projects/${slug}/track${publicView ? "" : "?view=internal"}`, { cache: "no-store" })
        .then(async (r) => { const data = await r.json(); if (alive && r.ok) setD(data); })
        .catch(() => undefined);
    load();
    const t = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [slug, publicView, revision]);

  async function claim(onlyReconcile: boolean) {
    setClaiming(true);
    setMsg(null);
    try {
      const r = await fetch(`/api/projects/${slug}/claim${onlyReconcile ? "?reconcile=1" : ""}`, { method: "POST" });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "Falha");
      const label = j.status === "partial" ? "Resgate parcial" : j.status === "pending" ? "Em conciliação" : j.reconciled ? "Conciliado" : "Resgate concluído";
      setMsg(`${label}: ${solText(j.sol)} confirmados${j.usd != null ? ` (${fmt.usd2(j.usd)})` : " · sem cotação no resgate"}.${j.error ? ` ${j.error}` : ""}`);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Erro");
    } finally {
      setClaiming(false);
      setRevision((n) => n + 1);
    }
  }

  if (!d) return null;
  if (!d.summary) return <Alert tone="info">Acompanhamento ainda não iniciado para este projeto.
    {!publicView && d.internal && d.claimEnabled && <button className="btn btn-ghost ml-2" onClick={() => claim(false)} disabled={claiming}>Verificar e reclamar taxas</button>}
    {msg && <p role="status">{msg}</p>}
  </Alert>;
  const s = d.summary;
  const last = s.last;
  const phase = observedPhase(last);
  const internal = !publicView && d.internal === true;
  const pending = (s.pending ?? 0) > 0;
  const reclaimable = internal ? s.claimableSol : last?.feesUnclaimedSol;
  const onlyReconcile = pending;
  const onChainClaimedUsd = last?.feesClaimedSol != null && d.solUsd ? last.feesClaimedSol * d.solUsd : null;

  return (
    <Section
      title="Acompanhamento"
      lead={
        !internal
          ? `Leitura automática a cada minuto há ${s.ageHours.toFixed(1)} h. Taxas lidas on-chain.`
          : `Leitura a cada minuto há ${s.ageHours.toFixed(1)} h. Lucro é só caixa: taxas recebidas menos custos.`
      }
      aside={
        !internal ? undefined : (
          <button className="btn btn-beam text-sm" onClick={() => claim(onlyReconcile)} disabled={claiming || (onlyReconcile ? !d.reconcileEnabled : !d.claimEnabled || reclaimable === 0)}>
            {claiming ? "Processando…" : onlyReconcile ? "Conciliar assinatura" : "Reclamar taxas"}
          </button>
        )
      }
    >
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Preço" value={fmt.price(last?.priceUsd)} hint={s.priceChange24h == null ? "sem 24 h" : `${(s.priceChange24h * 100).toFixed(1)}% em 24 h`} />
        <Stat label="Liquidez" value={fmt.usd(last?.liquidityUsd)} hint={last?.marketCapUsd ? `market cap ${fmt.usd(last.marketCapUsd)}` : "—"} />
        <Stat label="Curva" value={phase.migrated ? "migrou" : phase.curveComplete ? "concluída" : phase.curveProgress != null ? fmt.pct1(phase.curveProgress) : "—"} hint={phase.migrated ? `DAMM v2 · slot ${last?.dammSlot}. ${phase.lpLockVerified === true ? "Travamento da LP verificado" : "Travamento integral da LP não comprovado"}` : phase.migrated === false ? `DBC · slot ${last?.dbcSlot}. ${phase.curveComplete ? "Migração ainda não confirmada" : "Progresso até a graduação"}` : "Sem prova de fase nesta leitura"} />
        <Stat label="Volume 24 h" value={fmt.usd(last?.volume24hUsd)} hint={last?.buys24h != null ? `${fmt.num(last.buys24h)} compras / ${fmt.num(last.sells24h)} vendas` : ""} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Taxas a reclamar" value={reclaimable == null ? "—" : solText(reclaimable)} hint={reclaimable == null ? "Aguardando nova leitura on-chain" : s.unclaimedUsd == null ? "sem avaliação em US$" : fmt.usd2(s.unclaimedUsd)} tone="beam" />
        <Stat
          label={!internal ? "Taxas reclamadas (on-chain)" : "Taxas recebidas (brutas)"}
          value={!internal ? (last?.feesClaimedSol == null ? "—" : solText(last.feesClaimedSol)) : s.claimedLamports == null ? "—" : solText(Number(s.claimedLamports) / 1e9)}
          hint={!internal ? `Avaliação atual: ${fmt.usd2(onChainClaimedUsd)}` : pending && s.confirmedLamports != null ? `Já confirmados: ${solText(Number(s.confirmedLamports) / 1e9)}` : `Valor à época: ${fmt.usd2(s.claimedUsd)}`}
        />
        {internal && (
          <>
            <Stat label="Custos" value={fmt.usd2(s.costsUsd)} hint="domínio, rent, marketing lançados" />
            <Stat label="Lucro em caixa" value={fmt.usd2(s.cashProfitUsd)} tone={s.cashProfitUsd == null ? undefined : s.cashProfitUsd >= 0 ? "good" : "bad"} hint={s.cashProfitUsd == null ? "Valores ou cotações pendentes" : s.potentialProfitUsd == null ? "" : `se reclamar agora: ${fmt.usd2(s.potentialProfitUsd)}`} />
          </>
        )}
      </div>

      <Sparkline snaps={d.snapshots} />

      {msg && <p className="text-sm text-mist">{msg}</p>}
      {internal && !!d.receipts?.length && <div className="card p-4"><h3 className="font-semibold">Recibos por carteira e fase</h3>
        <ul className="mt-2 space-y-1 text-sm">{d.receipts.slice().reverse().map((r) =>
          <li key={r.signature}><a className="underline" href={`https://solscan.io/tx/${r.signature}`} target="_blank" rel="noreferrer">{fmt.short(r.signature)}</a> · {r.phase} · {r.role === "creator" ? "operação" : "tesouraria"} · {r.status === "confirmed" ? "confirmado" : r.status === "failed" ? "rejeitado" : "pendente"} · {r.grossLamports == null ? "montante pendente" : solText(Number(r.grossLamports) / 1e9)}</li>)}</ul></div>}

      <div className="card p-4">
        <h3 className="font-semibold">Linha do tempo</h3>
        <ul className="mt-2 space-y-1 text-sm">
          {s.events.map((e) => (
            <li key={e.at + e.kind} className="flex gap-3">
              <span className="mono shrink-0 text-xs text-mist">{new Date(e.at).toLocaleString("pt-BR")}</span>
              <span>
                <strong>{e.kind}</strong> — {e.detail}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Section>
  );
}

function Sparkline({ snaps }: { snaps: Snapshot[] }) {
  const pts = snaps.filter((s) => s.priceUsd != null);
  if (pts.length < 2) return <p className="text-xs text-mist">Gráfico aparece após duas leituras com preço.</p>;
  const w = 800;
  const h = 120;
  const ys = pts.map((p) => p.priceUsd!);
  const min = Math.min(...ys);
  const max = Math.max(...ys);
  const path = pts
    .map((p, i) => {
      const x = (i / (pts.length - 1)) * w;
      const y = h - ((p.priceUsd! - min) / (max - min || 1)) * (h - 8) - 4;
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <div className="card p-4">
      <div className="flex justify-between text-xs text-mist">
        <span>Preço (US$) — {pts.length} leituras</span>
        <span>
          {fmt.price(min)} – {fmt.price(max)}
        </span>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="mt-2 h-28 w-full" role="img" aria-label="Série de preço">
        <path d={path} fill="none" stroke="var(--tide)" strokeWidth="2" />
      </svg>
    </div>
  );
}
