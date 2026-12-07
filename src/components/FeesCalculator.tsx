"use client";

import { useState } from "react";
import {
  APP_PLATFORM_FEE,
  creatorRate,
  creatorRevenue,
  GRADUATION_FEE_SOL,
  PUMP_FEES,
  SOL_TIERS,
  USDC_TIERS,
  tierFor,
  totalRate,
  type Phase,
  type Quote,
} from "@/lib/adapters/pumpfees";
import { fmt } from "@/lib/format";
import { estimateDbcFees, readNumber } from "@/lib/metrics/business";
import { Alert, Field, Section, SourceStamp, Stat } from "./ui";

const sol = (n: number) => `${n.toLocaleString("pt-BR", { maximumFractionDigits: 9 })} SOL`;

function DbcEstimate() {
  const [basis, setBasis] = useState("1000");
  const [bps, setBps] = useState("200");
  const [split, setSplit] = useState("50");
  const v = readNumber(basis), f = readNumber(bps), s = readNumber(split);
  const amounts = v === null || f === null || s === null ? null : estimateDbcFees(v, f, s);
  return (
    <Section title="Meteora DBC · taxas do lançamento AtlasMeme" lead="Copie a taxa e a divisão da configuração do seu lançamento. Os valores iniciais são um exemplo; esta tela não lê saldos nem executa operações.">
      <div className="card grid gap-4 p-5 sm:grid-cols-3">
        <Field label="Volume elegível na curva (SOL)" hint="Soma da base de cobrança em cotação, uma vez por swap">
          <input className="input num" type="number" min={0} step="any" value={basis} onChange={(e) => setBasis(e.target.value)} />
        </Field>
        <Field label="Taxa fixa do lançamento (bps)" hint="25 a 1.000 bps; 100 bps = 1%">
          <input className="input num" type="number" min={25} max={1000} value={bps} onChange={(e) => setBps(e.target.value)} />
        </Field>
        <Field label="Parcela do criador (%)" hint="Percentual inteiro de 0 a 100 da taxa após protocolo">
          <input className="input num" type="number" min={0} max={100} value={split} onChange={(e) => setSplit(e.target.value)} />
        </Field>
      </div>
      {amounts ? <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Taxa bruta estimada" value={sol(amounts.gross)} />
        <Stat label="Parcela do protocolo" value={sol(amounts.protocol)} hint="20% da taxa bruta, não do volume" />
        <Stat label="Operação (criador)" value={sol(amounts.creator)} tone="beam" />
        <Stat label="Tesouraria (parceiro)" value={sol(amounts.treasury)} tone="beam" />
      </div> : <Alert tone="warn">Confira o volume, a taxa e a divisão antes de calcular.</Alert>}
      <p className="text-sm text-ink-soft">
        Os 80% restantes são divididos entre criador e parceiro. Estimativa pré-graduação, sem arredondamento por swap:
        não é saldo reclamável nem receita recebida. Depois da migração, valem as posições e as regras do DAMM v2.
      </p>
      <SourceStamp source="Meteora · distribuição de taxas da DBC" url="https://docs.meteora.ag/core-products/dbc/fees/overview" />
    </Section>
  );
}

function PumpExample() {
  const [phase, setPhase] = useState<Phase>("pumpswap");
  const [quote, setQuote] = useState<Quote>("SOL");
  const [capText, setMcap] = useState("900");
  const [volumeText, setVolume] = useState("250000");
  const [shareText, setShare] = useState("1");
  const cap = phase === "curva" ? 0 : readNumber(capText);
  const volume = readNumber(volumeText);
  const share = readNumber(shareText, 0, 1);
  const tiers = quote === "SOL" ? SOL_TIERS : USDC_TIERS;
  const tier = cap !== null && phase === "pumpswap" ? tierFor(cap, quote) : null;
  const lastStart = tiers[tiers.length - 2].upTo;
  const comparisons: { phase: Phase; cap: number; label: string }[] = [
    { phase: "curva", cap: 0, label: "Na curva" },
    { phase: "pumpswap", cap: tiers[0].upTo, label: `Pool canônico · ${fmt.num(tiers[0].upTo)} ${quote}` },
    { phase: "pumpswap", cap: lastStart, label: `Pool canônico · ${fmt.num(lastStart)} ${quote} ou mais` },
  ];

  return (
    <Section title="Pump.fun · modelo educacional" lead="Exemplo de swap direto na curva ou no pool canônico PumpSwap, para pares SOL/USDC. Não é uma estimativa do lançamento Meteora.">
      <div className="card grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-5">
        <Field label="Fase">
          <select className="input" value={phase} onChange={(e) => setPhase(e.target.value as Phase)}>
            <option value="curva">Curva (bonding curve)</option>
            <option value="pumpswap">PumpSwap (pool canônico)</option>
          </select>
        </Field>
        <Field label="Ativo de cotação">
          <select className="input" value={quote} onChange={(e) => setQuote(e.target.value as Quote)}>
            <option value="SOL">SOL</option>
            <option value="USDC">USDC</option>
          </select>
        </Field>
        <Field label={`Market cap (${quote})`} hint="preço × 1 bilhão de tokens">
          <input className="input num" type="number" min={0} step="any" value={capText} disabled={phase === "curva"} onChange={(e) => setMcap(e.target.value)} />
        </Field>
        <Field label="Volume elegível (US$)" hint="cada negociação contada uma vez">
          <input className="input num" type="number" min={0} step="any" value={volumeText} onChange={(e) => setVolume(e.target.value)} />
        </Field>
        <Field label="Parcela destinada à empresa" hint="1 = integral; 0 se Holder Rewards redirecionar toda a taxa">
          <input className="input num" type="number" min={0} max={1} step="any" value={shareText} onChange={(e) => setShare(e.target.value)} />
        </Field>
      </div>

      {cap !== null && volume !== null && share !== null ? <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Taxa-base do criador" value={fmt.pct(creatorRate(phase, cap, quote))} tone="beam" hint={tier ? "faixa de capitalização no pool canônico" : "fixa na curva deste modelo"} />
        <Stat label="Taxa-base total do pool" value={fmt.pct(totalRate(phase, cap, quote))} hint="criador + protocolo + LP; não inclui Block0, app nem rede" />
        <Stat label="Parcela estimada da empresa" value={fmt.usd2(creatorRevenue(volume, phase, cap, share, quote))} hint="equivalente em US$ na mesma faixa; não é caixa recebido" />
      </div> : <Alert tone="warn">Informe volume e capitalização não negativos e parcela entre 0 e 1.</Alert>}

      <SourceStamp source={`${PUMP_FEES.name} (atualizada em ${PUMP_FEES.updatedAt})`} url={PUMP_FEES.url} />

      <Alert tone="info">
        <strong>Block0, desde 04/12/2026.</strong> {PUMP_FEES.block0.description} A alíquota é definida no programa
        no momento da execução; não há percentual fixo nesta estimativa e ela não aumenta a taxa do criador.
      </Alert>
      <p className="text-sm text-ink-soft">
        A graduação custa {GRADUATION_FEE_SOL.toLocaleString("pt-BR")} SOL, separadamente do swap. A taxa do app web/mobile
        é de {fmt.pct(APP_PLATFORM_FEE.withoutReferral)} sem código de indicação aplicado ou {fmt.pct(APP_PLATFORM_FEE.withReferral)} com código;
        não é receita do criador. Pares personalizados, pools não canônicos, cashback e rotas com vários pools ficam fora deste modelo.
      </p>

      {volume !== null && share !== null && <div>
        <h3 className="mb-2 font-semibold">Mesmos volume e parcela, em três cenários Pump</h3>
        <div className="grid gap-3 sm:grid-cols-3">
          {comparisons.map((example) => <Stat key={example.label} label={example.label}
            value={fmt.usd2(creatorRevenue(volume, example.phase, example.cap, share, quote))}
            hint={`Taxa-base do criador: ${fmt.pct(creatorRate(example.phase, example.cap, quote))}`} />)}
        </div>
      </div>}

      <details className="card p-5">
        <summary className="cursor-pointer font-semibold">Faixas do pool canônico PumpSwap · par em {quote}</summary>
        <p className="mt-2 text-sm text-mist">O início da faixa está incluído; o fim, excluído. Faixas adjacentes com taxas idênticas estão agrupadas.</p>
        <div className="mt-3 overflow-x-auto">
          <table className="data">
            <thead>
              <tr>
                <th>Capitalização em {quote} (início – fim)</th>
                <th>Criador</th>
                <th>Protocolo</th>
                <th>LP</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {tiers.map((t, i) => (
                <tr key={i}>
                  <td className="num">{fmt.num(i ? tiers[i - 1].upTo : 0)} – {Number.isFinite(t.upTo) ? fmt.num(t.upTo) : "∞"}</td>
                  <td className="num">{fmt.pct(t.creator)}</td>
                  <td className="num">{fmt.pct(t.protocol)}</td>
                  <td className="num">{fmt.pct(t.lp)}</td>
                  <td className="num">{fmt.pct(t.creator + t.protocol + t.lp)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </Section>
  );
}

export function FeesCalculator() {
  return (
    <div className="space-y-10">
      <DbcEstimate />
      <PumpExample />
    </div>
  );
}
