"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fmt } from "@/lib/format";
import { diagnosticSchema, type Diagnostic } from "@/lib/readiness";
import { Pill } from "./ui";

export function ApiStatus() {
  const [data, setData] = useState<Diagnostic | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    if (active.current) return; // Clique e ciclo automático compartilham uma única tentativa.
    const request = new AbortController();
    active.current = request;
    const deadline = setTimeout(() => request.abort(), 20_000);
    setLoading(true);
    try {
      const r = await fetch("/api/health", { cache: "no-store", signal: request.signal });
      if (r.status !== 200 && r.status !== 503) throw new Error();
      const report = diagnosticSchema.parse(await r.json());
      if (report.ok !== (r.status === 200)) throw new Error();
      if (active.current === request && !request.signal.aborted) {
        setData(report);
        setFailed(false);
      }
    } catch {
      if (active.current === request) setFailed(true);
    } finally {
      clearTimeout(deadline);
      if (active.current === request) {
        active.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(load, 0);
    const id = setInterval(load, 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
      active.current?.abort();
      active.current = null;
    };
  }, [load]);

  const current = failed ? null : data;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm text-ink-soft" aria-live="polite">
          {failed ? (
            <>
              <Pill tone="bad">{data ? "Diagnóstico desatualizado" : "Diagnóstico indisponível"}</Pill>
              {data && <> · última resposta às {fmt.time(data.checkedAt)}</>}
            </>
          ) : current ? (
            <>
              RPC e DEX: <Pill tone={current.ok ? "good" : "bad"}>{current.ok ? "leituras comprovadas" : "falha de leitura"}</Pill>
              {" "}· às {fmt.time(current.checkedAt)} · versão {current.app.version} · região {current.app.region}
            </>
          ) : (
            "Verificando…"
          )}
        </div>
        <button className="btn btn-ghost text-sm" onClick={load} disabled={loading}>
          {loading ? "Verificando…" : "Verificar agora"}
        </button>
      </div>

      {current && (
        <section className="space-y-2" aria-label="Capacidades de escrita">
          <h2 className="text-xl font-semibold">Emissão e resgate</h2>
          <p className="text-sm text-ink-soft">
            Nenhuma escrita testada. Este diagnóstico não abre carteiras, verifica saldo, simula, assina ou envia transações.
          </p>
          <div className="grid gap-3 lg:grid-cols-2">
            {(["launch", "claim"] as const).map(key => {
              const capability = current.capabilities[key];
              return (
                <article key={key} className="card p-4">
                  <h3 className="mb-1 font-semibold">{key === "launch" ? "Emissão" : "Operação de resgate"}</h3>
                  <Pill tone={capability.status === "bloqueada" ? "bad" : "neutral"}>{capability.status}</Pill>
                  {capability.missing.length > 0 && <p className="mt-2 text-sm">Falta: {capability.missing.join("; ")}.</p>}
                </article>
              );
            })}
          </div>
        </section>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {(current?.checks ?? []).map((c) => (
          <article key={c.id} className="card p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">{c.name}</h3>
              <div className="flex items-center gap-2">
                <Pill tone="tide">{c.kind}</Pill>
                <Pill tone={c.status === "leitura comprovada" ? "good" : c.status === "falha" ? "bad" : "neutral"}>
                  {c.status}
                  {c.latencyMs != null ? ` · ${c.latencyMs} ms` : ""}
                </Pill>
              </div>
            </div>
            <dl className="mt-3 grid gap-2 text-sm">
              <div>
                <dt className="text-mist">O que faz</dt>
                <dd>{c.role}</dd>
              </div>
              <div>
                <dt className="text-mist">O que não faz</dt>
                <dd>{c.notDoes}</dd>
              </div>
              <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-mist">
                <span>cache: {c.cacheTtl}</span>
                {c.checkedAt && <span>consulta às {fmt.time(c.checkedAt)}</span>}
                <a className="underline" href={c.docs} target="_blank" rel="noreferrer">
                  documentação
                </a>
              </div>
              {c.detail && <div className={`text-xs ${c.status === "falha" ? "text-rock" : "text-mist"}`}>{c.detail}</div>}
            </dl>
          </article>
        ))}
      </div>
    </div>
  );
}
