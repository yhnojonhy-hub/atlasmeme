"use client";

import { useEffect, useState } from "react";
import type { JupiterReading } from "@/lib/adapters/jupiter";
import type { MintInfo } from "@/lib/adapters/solana";
import type { Result } from "@/lib/adapters/types";
import type { MarketResponse } from "@/lib/tracker/monitor";
import type { Snapshot } from "@/lib/tracker/store";
import { fmt } from "@/lib/format";
import { Alert, Empty, Pill, SourceStamp, Stat } from "./ui";

/** Ao trocar de mint, o `key` remonta o componente e zera o estado sem setState no effect. */
export function MarketView({ mint }: { mint: string }) {
  return <MarketViewInner key={mint} mint={mint} />;
}

function MarketViewInner({ mint }: { mint: string }) {
  const [pairs, setPairs] = useState<MarketResponse | null>(null);
  const [token, setToken] = useState<Result<MintInfo> | null>(null);
  const [marketError, setMarketError] = useState("");
  const [tokenError, setTokenError] = useState("");
  const [lastPrice, setLastPrice] = useState<Snapshot["lastValidPrice"]>(null);
  const [lastLiquidity, setLastLiquidity] = useState<Snapshot["lastValidLiquidity"]>(null);
  const [now, setNow] = useState(0);
  const [jupiter, setJupiter] = useState<JupiterReading | null>(null);
  const [jupiterError, setJupiterError] = useState("");
  const [jupiterLoading, setJupiterLoading] = useState(false);

  async function consultJupiter() {
    setJupiterLoading(true);
    setJupiterError("");
    try {
      const r = await fetch(`/api/market/${mint}/jupiter`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
      const data = await r.json() as JupiterReading & { error?: string };
      if (!r.ok) throw new Error(data.error ?? `HTTP ${r.status}`);
      setJupiter(data);
    } catch (e) {
      setJupiter(null);
      setJupiterError(e instanceof Error ? e.message : "Falha na consulta");
    } finally {
      setJupiterLoading(false);
    }
  }

  useEffect(() => {
    let alive = true;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    async function poll<T>(path: string, ms: number, accept: (r: T) => void, fail: (e: string) => void) {
      try {
        const r = await fetch(`/api/${path}/${mint}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = await r.json() as T;
        if (alive) { accept(data); fail(""); }
      } catch (e) {
        if (alive) fail(e instanceof Error ? e.message : "Falha na consulta");
      } finally {
        if (alive) {
          setNow(Date.now());
          const timer = setTimeout(() => { timers.delete(timer); void poll(path, ms, accept, fail); }, ms);
          timers.add(timer);
        }
      }
    }
    void poll<MarketResponse>("market", 15_000, (r) => {
      setPairs(r);
      const top = r.ok && r.data[0];
      if (r.ok && top && top.priceUsd != null) setLastPrice({ usd: Number(top.priceUsd), at: r.fetchedAt, pool: top.pairAddress });
      else if (r.lastValidPrice) {
        const recorded = r.lastValidPrice;
        setLastPrice(old => old && old.at >= recorded.at ? old : recorded);
      }
      if (r.ok && top && top.liquidity?.usd != null) setLastLiquidity({ usd: top.liquidity.usd, at: r.fetchedAt, pool: top.pairAddress });
      else if (r.lastValidLiquidity) {
        const recorded = r.lastValidLiquidity;
        setLastLiquidity(old => old && old.at >= recorded.at ? old : recorded);
      }
    }, setMarketError);
    void poll<Result<MintInfo>>("token", 300_000, setToken, setTokenError);
    return () => {
      alive = false;
      timers.forEach(clearTimeout);
    };
  }, [mint]);

  const top = !marketError && pairs?.ok ? pairs.data[0] : undefined;
  const age = (at: string) => `${Math.max(0, Math.floor((now - Date.parse(at)) / 1000)).toLocaleString("pt-BR")} s`;

  return (
    <div className="space-y-6">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Preço indicativo" value={fmt.price(top?.priceUsd)} hint={top ? `${top.dexId} · ${top.quoteToken.symbol}${top.orientation === "invertido" ? " · convertido pelo câmbio do par" : ""}` : "sem leitura de preço atual"} />
        <Stat label="Liquidez bilateral do par" value={fmt.usd(top?.liquidity?.usd)} hint="valor dos dois lados; não é caixa para saída" />
        <Stat label="Reserva do outro lado" value={top?.liquidity?.quote == null ? "—" : `${top.liquidity.quote.toLocaleString("pt-BR", { maximumSignificantDigits: 6 })} ${top.quoteToken.symbol}`} hint="unidades no par; saída efetiva depende de preço, taxas e impacto" />
        <Stat label="Volume 24 h do par" value={fmt.usd(top?.volume?.h24)} hint="volume informado pelo indexador" />
        <Stat label="Market cap" value={fmt.usd(top?.marketCap)} hint="capitalização informada para o mint" />
        <Stat label="FDV" value={fmt.usd(top?.fdv)} hint="avaliação totalmente diluída; não substitui market cap" />
      </div>

      {!marketError && pairs?.ok && (
        <div>
        <SourceStamp source={pairs.source} url={pairs.sourceUrl} fetchedAt={pairs.fetchedAt} latencyMs={pairs.latencyMs} cacheHit={pairs.ok ? pairs.cacheHit : false} />
        <p className="text-xs text-mist">Idade da consulta: {age(pairs.fetchedAt)} · TTL {pairs.ttlMs / 1000} s · servido às {fmt.time(pairs.servedAt)}. O indexador não informa a idade do último negócio.</p>
        </div>
      )}

      {marketError && <Alert tone="warn">Consulta de mercado indisponível: {marketError}.</Alert>}
      {!marketError && pairs && <Alert tone={pairs.market.discovery === "indisponivel" ? "warn" : "info"}>
        {pairs.market.reason} Fase: {pairs.market.phase}{pairs.market.phaseReadAt ? ` (lida às ${fmt.time(pairs.market.phaseReadAt)}${pairs.market.dbcSlot == null ? "" : `, slot DBC ${fmt.num(pairs.market.dbcSlot)}`}${pairs.market.dammSlot == null ? "" : `, slot DAMM ${fmt.num(pairs.market.dammSlot)}`})` : ""}.
        {pairs.market.curveReserveSol != null && ` Reserva de cotação da curva na rede: ${pairs.market.curveReserveSol.toLocaleString("pt-BR", { maximumSignificantDigits: 6 })} SOL. Não é uma simulação de venda.`}
      </Alert>}
      <div className="card p-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p>Rota e selo da Jupiter não entram na atualização automática.</p>
          <button className="btn btn-ghost text-sm" type="button" onClick={consultJupiter} disabled={jupiterLoading}>
            {jupiterLoading ? "Consultando…" : "Consultar Jupiter"}
          </button>
        </div>
        {jupiterError && <p className="mt-2 text-rock">{jupiterError}</p>}
        {jupiter && <p className="mt-2 text-ink-soft">
          Indexação: {jupiter.token.ok ? (jupiter.token.data.indexed ? "registro exato" : "sem registro exato") : "falha"}.
          {" "}Selo: {jupiter.token.ok ? (jupiter.token.data.verified === true ? "informado" : jupiter.token.data.verified === false ? "não informado" : "ausente na resposta") : "não lido"}.
          {" "}Rota de 0,01 SOL: {jupiter.quote == null ? "não se aplica" : jupiter.quote.ok ? (jupiter.quote.data.status === "cotada" ? `cotação de leitura, ${jupiter.quote.data.steps} etapa(s)` : "sem plano") : "falha"}.
          {" "}Consulta às {fmt.time(jupiter.servedAt)}. Nenhuma ordem foi enviada.
        </p>}
        {!jupiter && !jupiterError && <p className="mt-2 text-mist">Rota executável: não consultada. Perfil verificado: não consultado.</p>}
      </div>
      {top?.priceUsd == null && lastPrice && <p className="text-sm text-mist">
        Último preço válido (histórico): {fmt.price(lastPrice.usd)} · há {age(lastPrice.at)} · pool {fmt.short(lastPrice.pool, 6)}. Não é uma cotação atual.
      </p>}
      {top?.liquidity?.usd == null && lastLiquidity && <p className="text-sm text-mist">
        Última liquidez bilateral informada (histórica): {fmt.usd(lastLiquidity.usd)} · há {age(lastLiquidity.at)} · pool {fmt.short(lastLiquidity.pool, 6)}.
      </p>}

      {!marketError && pairs?.market.discovery === "sem-par" && (
        <Empty
          title="Sem par correspondente no indexador"
          body="A consulta não encontrou o pool procurado. Isso não prova falta de liquidez nem ausência do token na rede."
        />
      )}

      {!marketError && pairs?.ok && pairs.data.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="data">
            <thead>
              <tr>
                <th>DEX</th>
                <th>Par</th>
                <th>Preço</th>
                <th>Liquidez</th>
                <th>Volume 24 h</th>
                <th>Compras / vendas 24 h</th>
                <th>Var. 24 h</th>
                <th>Criado</th>
              </tr>
            </thead>
            <tbody>
              {pairs.data.map((p) => (
                <tr key={p.pairAddress}>
                  <td>
                    <a href={p.url} target="_blank" rel="noreferrer" className="font-medium underline-offset-2 hover:underline">
                      {p.dexId}
                    </a>
                    {p.labels?.length ? <span className="ml-1 text-xs text-mist">{p.labels.join(", ")}</span> : null}
                  </td>
                  <td>
                    {p.baseToken.symbol}/{p.quoteToken.symbol}
                    <div className="mono text-mist">{fmt.short(p.pairAddress, 6)}</div>
                  </td>
                  <td className="num">{fmt.price(p.priceUsd)}</td>
                  <td className="num">{fmt.usd(p.liquidity?.usd)}</td>
                  <td className="num">{fmt.usd(p.volume?.h24)}</td>
                  <td className="num">
                    {p.txns?.h24 ? `${fmt.num(p.txns.h24.buys)} / ${fmt.num(p.txns.h24.sells)}` : "—"}
                  </td>
                  <td className={`num ${(p.priceChange?.h24 ?? 0) < 0 ? "text-rock" : "text-ok"}`}>
                    {p.priceChange?.h24 == null ? "—" : `${p.priceChange.h24.toFixed(1)}%`}
                  </td>
                  <td className="text-xs text-mist">
                    {p.pairCreatedAt ? new Date(p.pairCreatedAt).toLocaleDateString("pt-BR") : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">Leitura do mint na rede</h3>
          {!tokenError && token?.ok && (
            <div className="flex flex-wrap gap-2">
              <Pill tone="tide">{token.data.program}</Pill>
              <Pill tone={token.data.mintAuthority ? "bad" : "good"}>
                emissão {token.data.mintAuthority ? "ativa" : "revogada"}
              </Pill>
              <Pill tone={token.data.freezeAuthority ? "bad" : "good"}>
                congelamento {token.data.freezeAuthority ? "ativo" : "revogado"}
              </Pill>
            </div>
          )}
        </div>
        {!tokenError && !token && <p className="mt-2 text-sm text-mist">Lendo…</p>}
        {tokenError && <Alert tone="warn">Consulta RPC indisponível: {tokenError}</Alert>}
        {token && !token.ok && <Alert tone="warn">RPC: {token.error}</Alert>}
        {!tokenError && token?.ok && (
          <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-mist">Oferta total</dt>
              <dd className="num font-semibold">{fmt.num(token.data.supplyUi)}</dd>
            </div>
            <div>
              <dt className="text-mist">Decimais</dt>
              <dd className="num font-semibold">{token.data.decimals}</dd>
            </div>
            <div>
              <dt className="text-mist">Autoridade de emissão</dt>
              <dd className="mono">{token.data.mintAuthority ?? "nenhuma"}</dd>
            </div>
            <div>
              <dt className="text-mist">Autoridade de congelamento</dt>
              <dd className="mono">{token.data.freezeAuthority ?? "nenhuma"}</dd>
            </div>
            {token.data.extensions.length > 0 && (
              <div className="sm:col-span-2">
                <dt className="text-mist">Extensões Token-2022</dt>
                <dd>{token.data.extensions.join(", ")}</dd>
              </div>
            )}
          </dl>
        )}
        {!tokenError && token?.ok && (
          <div className="mt-3">
            <SourceStamp source={token.source} url={token.sourceUrl} fetchedAt={token.fetchedAt} latencyMs={token.latencyMs} cacheHit={token.ok ? token.cacheHit : false} />
            <p className="text-xs text-mist">Slot finalizado {fmt.num(token.data.slot)} · idade {age(token.fetchedAt)} · TTL {token.ttlMs / 1000} s · servido às {fmt.time(token.servedAt)}.</p>
          </div>
        )}
        <p className="mt-3 text-xs text-mist">
          Revogar emissão não prova que a liquidez está bloqueada. Market cap não é dinheiro disponível para saque.
          Explorador:{" "}
          <a className="underline" href={`https://solscan.io/token/${mint}`} target="_blank" rel="noreferrer">
            Solscan
          </a>
        </p>
      </div>
    </div>
  );
}
