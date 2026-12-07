"use client";

import { useState } from "react";
import { fmt } from "@/lib/format";
import { cpmmExit, readNumber } from "@/lib/metrics/business";
import { Alert, Field, Stat } from "./ui";

export function RiskCalc() {
  const [quoteText, setQuote] = useState("20000");
  const [tokensText, setTokens] = useState("100000000");
  const [supplyText, setSupply] = useState("1000000000");
  const [feeText, setFee] = useState("0.30");
  const quote = readNumber(quoteText), tokens = readNumber(tokensText), supply = readNumber(supplyText);
  const feePct = readNumber(feeText, 0, 100);
  const price = quote && tokens ? quote / tokens : null;
  const fdv = price && supply && tokens && supply >= tokens ? price * supply : null;
  const rows = [1000, 5000, 10000, 20000, 50000].map((nominal) => {
    const q = price ? nominal / price : null;
    const out = quote && tokens && q !== null && feePct !== null
      ? cpmmExit(quote, tokens, q, feePct / 100) : null;
    return { nominal, q, out, loss: out === null ? null : 1 - out / nominal };
  });

  return (
    <div className="space-y-6">
      <div className="card grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Reserva em cotação (US$)" hint="USDC tratado como US$ 1">
          <input className="input num" type="number" min={0} step="any" value={quoteText} onChange={(e) => setQuote(e.target.value)} />
        </Field>
        <Field label="Reserva em tokens">
          <input className="input num" type="number" min={0} step="any" value={tokensText} onChange={(e) => setTokens(e.target.value)} />
        </Field>
        <Field label="Oferta total">
          <input className="input num" type="number" min={0} step="any" value={supplyText} onChange={(e) => setSupply(e.target.value)} />
        </Field>
        <Field label="Taxa do swap (%)" hint="Hipótese aplicada aos tokens de entrada">
          <input className="input num" type="number" min={0} max={100} step="any" value={feeText} onChange={(e) => setFee(e.target.value)} />
        </Field>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <Stat label="Preço marginal" value={fmt.price(price)} />
        <Stat label="FDV indicativa" value={fmt.usd(fdv)} hint="preço marginal × oferta total; capitalização circulante usaria a oferta em circulação" />
        <Stat label="Reserva de cotação do pool" value={fmt.usd(quote)} tone="beam" hint="não é capitalização, saldo em custódia da equipe ou valor integralmente sacável" />
      </div>
      {(!price || fdv === null || feePct === null) && <Alert tone="warn">Use reservas positivas, oferta total ao menos igual à reserva em tokens e taxa de 0 a 100%.</Alert>}

      <div className="card overflow-x-auto">
        <table className="data">
          <thead>
            <tr>
              <th>Venda ao preço inicial</th>
              <th>Tokens vendidos</th>
              <th>Cotação líquida estimada</th>
              <th>Desconto por impacto e taxa</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.nominal}>
                <td className="num">{fmt.usd(r.nominal)}</td>
                <td className="num">{fmt.num(r.q)}</td>
                <td className="num">{fmt.usd2(r.out)}</td>
                <td className={`num ${r.loss !== null && r.loss > 0.2 ? "text-rock" : ""}`}>{fmt.pct(r.loss)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-mist">
        No CPMM, q líquido = tokens vendidos × (1 − taxa fracionária). A saída é reserva de cotação × q líquido /
        (reserva em tokens + q líquido). Cada linha parte das mesmas reservas, sem custos de rede nem outras ordens.
      </p>

      <Alert tone="warn">
        Este cenário não simula a Meteora DBC, suas faixas de preço ou o DAMM v2 pós-graduação.
        Encerrar o projeto não libera a reserva do pool. Na prestação de contas, separe o saldo livre
        sob custódia da liquidez do pool, dos tokens em vesting, das obrigações e das taxas pendentes.
      </Alert>
    </div>
  );
}
