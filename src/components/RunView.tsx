"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { fmt } from "@/lib/format";
import { STEP_TITLE, type Run, type Step } from "@/lib/launcher/types";
import type { MarketEvidence } from "@/lib/tracker/monitor";
import { Alert, Pill } from "./ui";
import { TrackPanel } from "./TrackPanel";

const TONE: Record<Step["status"], "neutral" | "good" | "bad" | "beam" | "tide"> = {
  pendente: "neutral",
  executando: "tide",
  concluido: "good",
  espera: "beam",
  pulado: "neutral",
  falhou: "bad",
};

type RunData = Run & { projectStage?: string | null };
export function RunView({ id, initialRun }: { id: string; initialRun?: RunData }) {
  const [run, setRun] = useState<RunData | null>(initialRun ?? null);
  const [acting, setActing] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch(`/api/runs/${id}`)
        .then(async (r) => alive && r.ok && setRun(await r.json()))
        .catch(() => undefined);
    load();
    const t = setInterval(load, 2500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [id]);

  async function act(stepId?: Step["id"], payload?: Record<string, unknown>) {
    setActing(true);
    setMsg(null);
    try {
      const reconciliation = !!(payload?.xPostId || payload?.orderId);
      const r = await fetch(`/api/runs/${id}/advance`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stepId, payload, wait: reconciliation }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "Falha");
      const step = (j.run as Run | undefined)?.steps.find(s => s.id === stepId);
      setMsg(reconciliation ? (step?.needs ?? step?.log.at(-1) ?? "Consulte o resultado da conciliação.") : "Retomado.");
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Erro");
    } finally {
      setActing(false);
    }
  }

  if (!run) return <p className="text-sm text-mist">Carregando execução…</p>;

  const done = run.steps.filter((s) => s.status === "concluido" || s.status === "pulado").length;
  const site = run.steps.find((s) => s.id === "site")?.output as { url?: string } | undefined;
  const launch = run.steps.find((s) => s.id === "lancamento")?.output as { mint?: string } | undefined;
  const costs = run.costsUsd.reduce((a, c) => a + c.usd, 0);
  const closed = run.projectStage === "encerrado";

  return (
    <div className="space-y-6">
      <div className="card flex flex-wrap items-center justify-between gap-3 p-4">
        <div>
          <div className="text-sm text-ink-soft">
            {run.brief.name} · ${run.brief.ticker} · <span className="mono">{run.slug}</span>
          </div>
          <div className="num mt-1 text-2xl font-semibold">
            {done} / {run.steps.length} passos
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Pill tone={run.status === "concluido" ? "good" : run.status === "falhou" ? "bad" : run.status === "espera" ? "beam" : "tide"}>{run.status}</Pill>
          {site?.url && (
            <Link href={`/p/${run.slug}`} className="btn btn-ghost text-sm">
              Ver site
            </Link>
          )}
          {launch?.mint && (
            <Link href={`/app/mercado?mint=${launch.mint}`} className="btn btn-ghost text-sm">
              Mercado
            </Link>
          )}
        </div>
      </div>

      {closed && <Alert tone="info">Operação encerrada. O histórico e o resgate de taxas continuam disponíveis; nenhuma nova despesa ou publicação.</Alert>}
      {!closed && run.status === "espera" && !run.steps.some(s => s.status === "espera") && <button className="btn btn-ghost" onClick={() => act()} disabled={acting}>Continuar execução</button>}
      {costs > 0 && (
        <p className="text-xs text-mist">
          Custos pagos pela automação: {fmt.usd2(costs)} ({run.costsUsd.map((c) => c.item).join(", ")}).
        </p>
      )}

      <ol className="space-y-3">
        {run.steps.map((s, i) => (
          <li key={s.id} className={`card p-4 ${s.status === "espera" ? "border-beam" : ""}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">
                <span className="mr-2 text-tide">{i + 1}</span>
                {STEP_TITLE[s.id]}
              </h3>
              <Pill tone={TONE[s.status]}>{s.id === "listagem" && s.status === "pulado" && s.output.market != null ? "pendente no monitor" : s.status}</Pill>
            </div>
            {s.status === "espera" && (
              <Alert tone="warn">
                <div>{s.needs}</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {!closed && s.action === "confirmar-lancamento" && (
                    <button className="btn btn-beam text-sm" disabled={acting} onClick={() => act(s.id, { confirm: true })}>
                      Confirmar lançamento (gasta SOL)
                    </button>
                  )}
                  <button className="btn btn-ghost text-sm" disabled={acting || (closed && s.id !== "lancamento")} onClick={() => act(s.id)}>
                    Repetir verificação
                  </button>
                </div>
              </Alert>
            )}
            {!closed && (s.status === "pulado" || s.status === "falhou") && (
              <div className="mt-2">
                <button className="btn btn-ghost text-sm" disabled={acting} onClick={() => act(s.id)}>
                  Repetir passo
                </button>
              </div>
            )}
            {s.id === "social" && launch?.mint && !s.output.xPostId &&
              (["incerta", "enviando", "manual"].includes(String(s.output.publication)) || (!!s.output.kit && !s.output.publication)) &&
              <ReceiptInput name="xPostId" disabled={acting} submit={v => act(s.id, { xPostId: v })} />}
            {s.id === "dominio" && !!s.output.intent && !s.output.purchaseRef &&
              <ReceiptInput name="orderId" disabled={acting} submit={v => act(s.id, { orderId: v })} />}
            {s.log.length > 0 && (
              <pre className="mono mt-3 max-h-48 overflow-auto rounded-lg bg-foam p-3 text-xs whitespace-pre-wrap text-ink-soft">{s.log.join("\n")}</pre>
            )}
            <StepOutput step={s} />
          </li>
        ))}
      </ol>

      {msg && <p className="text-sm text-mist">{msg}</p>}

      {(launch?.mint || closed) && <TrackPanel slug={run.slug} />}
    </div>
  );
}

export function ReceiptInput({ name, disabled, submit }: { name: "orderId" | "xPostId"; disabled: boolean; submit: (value: string) => void }) {
  const [value, setValue] = useState("");
  return <form className="mt-3 flex flex-wrap items-end gap-2 text-sm" onSubmit={e => { e.preventDefault(); if (/^\d+$/.test(value)) submit(value); }}>
    <label>{name === "xPostId" ? "ID do post na conta oficial (declaração manual)" : "Número da fatura Porkbun (verifica valor, domínio e posse)"}
      <input className="input" name={name} inputMode="numeric" pattern="[0-9]+" required value={value} onChange={e => setValue(e.target.value.trim())} />
    </label><button className="btn btn-ghost" disabled={disabled || !/^\d+$/.test(value)}>Conciliar sem reenviar</button>
  </form>;
}

function StepOutput({ step }: { step: Step }) {
  const o = step.output as Record<string, unknown>;
  if (step.id === "carteiras" && o.creator) {
    return (
      <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-mist">Operação</dt>
          <dd className="mono break-all">{String(o.creator)}</dd>
        </div>
        <div>
          <dt className="text-mist">Tesouraria</dt>
          <dd className="mono break-all">{String(o.treasury)}</dd>
        </div>
      </dl>
    );
  }
  if (step.id === "social" && o.kit) {
    const kit = o.kit as { bio: string; announcement: string; calendar: string[]; telegramDescription: string; rules: string[] };
    return (
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer font-medium">Ver kit social</summary>
        <div className="mt-2 space-y-3">
          <p>Publicação: {o.publication === "confirmada" ? "confirmada pela API" : o.publication === "manual" ?
            (o.xPostId ? "declarada pelo operador, não verificada pela API" : "manual, sem ID registrado") :
            String(o.publication ?? "registro legado, sem confirmação do anúncio")}.
            {typeof o.xPostId === "string" && /^\d+$/.test(o.xPostId) && <> <a className="underline" href={`https://x.com/i/status/${o.xPostId}`} target="_blank" rel="noreferrer">Post {o.xPostId}</a></>}
          </p>
          <div>
            <div className="text-mist">Bio</div>
            <p className="rounded bg-foam p-2">{kit.bio}</p>
          </div>
          <div>
            <div className="text-mist">Anúncio</div>
            <pre className="rounded bg-foam p-2 whitespace-pre-wrap font-sans">{kit.announcement}</pre>
          </div>
          <div>
            <div className="text-mist">Calendário</div>
            <ul className="list-disc pl-5">
              {kit.calendar.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </div>
          <div>
            <div className="text-mist">Regras</div>
            <ul className="list-disc pl-5">
              {kit.rules.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </div>
        </div>
      </details>
    );
  }
  if (step.id === "curva" && o.preview) {
    const p = o.preview as { initialPriceSol: number; migrationPriceSol: number; solToGraduateApprox: number | null; tradingFee: number; creatorWalletRate: number; treasuryWalletRate: number; estimatedRentSol: number };
    return (
      <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-mist">Preço inicial → graduação</dt>
          <dd className="num">
            {p.initialPriceSol.toExponential(2)} → {p.migrationPriceSol.toExponential(2)} SOL
          </dd>
        </div>
        <div>
          <dt className="text-mist">SOL para graduar (aprox.)</dt>
          <dd className="num">{p.solToGraduateApprox?.toFixed(1) ?? "—"}</dd>
        </div>
        <div>
          <dt className="text-mist">Taxa</dt>
          <dd className="num">
            {fmt.pct(p.tradingFee)} · projeto {fmt.pct(p.creatorWalletRate + p.treasuryWalletRate)}
          </dd>
        </div>
      </dl>
    );
  }
  if (step.id === "listagem" && o.links) {
    const links = o.links as Record<string, string>;
    const manual = (o.manual as string[]) ?? [];
    const market = o.market as MarketEvidence | undefined;
    return (
      <div className="mt-3 text-sm">
        <p className="mb-2">
          {market ? `Na consulta do passo: ${market.discovery} (${market.phase}). ${market.reason}` :
            "Registro antigo, sem confirmação do pool da fase."} Links preparados não provam indexação.
          {typeof o.indexReadAt === "string" && ` Leitura do indexador em ${new Date(o.indexReadAt).toLocaleString("pt-BR")}${o.indexCacheHit ? " (cache)" : ""}.`}
          {" "}Rota executável e perfil verificado: não consultados. Consulte Mercado para a leitura atual.
        </p>
        <div className="flex flex-wrap gap-2">
          {Object.entries(links).map(([k, v]) => (
            <a key={k} href={v} target="_blank" rel="noreferrer" className="btn btn-ghost text-xs">
              {k}
            </a>
          ))}
        </div>
        <ul className="mt-2 list-disc pl-5 text-xs text-ink-soft">
          {manual.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      </div>
    );
  }
  return null;
}
