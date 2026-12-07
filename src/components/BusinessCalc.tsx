"use client";

import Link from "next/link";
import { useState } from "react";
import { fmt } from "@/lib/format";
import { assessPilot, periodProfit, readNumber, recurringBurn, runway, saas } from "@/lib/metrics/business";
import { Alert, Field, Section, Stat } from "./ui";

const initial = {
  customers: "3", price: "499", variableRate: "0.1", fixed: "1799", churn: "0.08",
  fees: "0", implementation: "0", marketing: "500", taxes: "0.15", cash: "15931",
  cac: "", contribution: "", retention: "",
};
const reviews = {
  needsSelfTradingToHoldMetrics: "Os indicadores dependem de a equipe negociar o próprio token?",
  dependsOnTeamSelling: "A operação depende de vender a posição da equipe?",
  criticalVulnerability: "Há vulnerabilidade crítica aberta?",
  unresolvedLegalIssue: "Há incompatibilidade jurídica não resolvida?",
};
type Review = keyof typeof reviews;

export function BusinessCalc() {
  const [form, setForm] = useState(initial);
  const [answers, setAnswers] = useState<Record<Review, boolean | null>>({
    needsSelfTradingToHoldMetrics: null, dependsOnTeamSelling: null, criticalVulnerability: null, unresolvedLegalIssue: null,
  });
  const input = (key: keyof typeof initial, label: string, hint?: string, min: number | undefined = 0, max?: number, step: number | "any" = "any") => (
    <Field label={label} hint={hint}>
      <input className="input num" type="number" min={Number.isFinite(min) ? min : undefined} max={max} step={step} value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
    </Field>
  );
  const customers = readNumber(form.customers), price = readNumber(form.price), fixed = readNumber(form.fixed);
  const variableRate = readNumber(form.variableRate, 0, 1), churn = readNumber(form.churn, 0, 1);
  const fees = readNumber(form.fees), implementation = readNumber(form.implementation), cash = readNumber(form.cash);
  const marketing = readNumber(form.marketing), taxes = readNumber(form.taxes, 0, 1);
  const s = customers !== null && Number.isInteger(customers) && price !== null && fixed !== null && variableRate !== null
    ? saas({ payingCustomers: customers, monthlyPrice: price, variableCostRate: variableRate, fixedMonthly: fixed, monthlyChurnRate: churn }) : null;
  const p = s && fees !== null && implementation !== null && fixed !== null && marketing !== null && taxes !== null
    ? periodProfit({ creatorFeesClaimed: fees, mrr: s.mrr, implementationFees: implementation, opex: fixed + s.variable,
      marketing, taxesEstimate: (s.mrr + fees + implementation) * taxes }) : null;
  const burn = s && fixed !== null && marketing !== null && taxes !== null
    ? recurringBurn({ mrr: s.mrr, variable: s.variable, fixed, monthlyMarketing: marketing, taxRate: taxes }) : null;
  const rw = cash !== null && burn !== null ? runway({ cash, monthlyBurn: burn }) : null;
  const retention = readNumber(form.retention, 0, 100);
  const assessment = assessPilot({
    ...answers, cac: readNumber(form.cac), contributionPerParticipant: readNumber(form.contribution, -Infinity),
    retention30d: retention === null ? null : retention / 100,
  });

  return (
    <div className="space-y-8">
      <Section title="Resultado do mês e fôlego de caixa" lead="Cenário manual em US$, não um extrato. Considere apenas assinaturas pagas, implantações recebidas e taxas já creditadas à operação.">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Entradas" value={fmt.usd2(p?.inflow)}
            hint={p && p.inflow > 0 && fees !== null ? `${fmt.pct1(fees / p.inflow)} em taxas de token` : undefined} />
          <Stat label="Saídas (com imposto estimado)" value={fmt.usd2(p?.outflow)} />
          <Stat label="Resultado estimado do mês" value={fmt.usd2(p?.profit)} tone={p && p.profit < 0 ? "bad" : "default"} />
          <Stat label="Runway recorrente" value={rw?.label ?? "—"} tone={rw && rw.months < 3 ? "bad" : "default"}
            hint={burn === null ? "faltam dados recorrentes" : `Queima líquida mensal: ${fmt.usd2(burn)}; saldo livre: ${fmt.usd2(cash)}`} />
        </div>
        <p className="text-sm text-ink-soft">Runway usa o saldo livre dividido pela queima mensal: estrutura fixa + custo variável + marketing recorrente + impostos sobre assinaturas − assinaturas recebidas. Implantações e taxas de token afetam o mês, não o burn recorrente.</p>
        {(!p || !rw) && <Alert tone="warn">Confira os campos do orçamento. Valor em branco não equivale a zero.</Alert>}
        {p && p.inflow > 0 && fees !== null && fees / p.inflow > 0.6 && <Alert tone="warn">Mais de 60% das entradas vieram de taxas de token. Essa receita variável não entra no cálculo do runway recorrente.</Alert>}
      </Section>

      <div className="grid gap-6 lg:grid-cols-2">
        <Section title="Software e serviços" lead="Receita recorrente é a parte previsível. O preço é hipótese até haver pagante.">
          <div className="card grid gap-4 p-5 sm:grid-cols-2">
            {input("customers", "Clientes que pagaram no mês", undefined, 0, undefined, 1)}
            {input("price", "Mensalidade recebida por cliente (US$)")}
            {input("variableRate", "Custo variável / assinaturas", "Fração de 0 a 1", 0, 1)}
            {input("churn", "Churn mensal", "Fração de 0 a 1", 0, 1)}
            {input("fixed", "Estrutura fixa mensal (US$)")}
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Stat label="Assinaturas mensais (MRR)" value={fmt.usd2(s?.mrr)} />
            <Stat label="Pagantes para cobrir a estrutura" value={s?.breakevenCustomers ?? "—"} hint="após custo variável; antes de marketing e impostos" />
            <Stat label="LTV de contribuição" value={fmt.usd2(s?.ltv)} hint="mensalidade líquida de custo variável ÷ churn; indefinido com churn zero ou desconhecido" />
          </div>
        </Section>

        <Section title="Orçamento e recebimentos" lead="Use a mesma moeda e período. Não some transferências entre carteiras próprias às receitas.">
          <div className="card grid gap-4 p-5 sm:grid-cols-2">
            {input("fees", "Taxas de token recebidas (US$)", "Somente a parcela própria, confirmada na carteira")}
            {input("implementation", "Implantações avulsas recebidas (US$)")}
            {input("marketing", "Marketing e aquisição recorrentes (US$/mês)")}
            {input("taxes", "Imposto estimado sobre entradas", "Fração de 0 a 1; hipótese do cenário", 0, 1)}
            {input("cash", "Saldo livre em custódia hoje (US$)", "Caixa próprio disponível, líquido dos valores de terceiros e compromissos já reservados; exclui pool, vesting e taxas pendentes")}
          </div>
          <Link className="text-sm underline" href="/app/fees">Consultar as hipóteses de taxas, separadas por protocolo</Link>
        </Section>
      </div>

      <Section title="Interromper ou continuar?" lead="Compare CAC e contribuição da mesma coorte e do mesmo período. Não preencha lacunas com zero.">
        <div className="card grid gap-4 p-5 sm:grid-cols-3">
          {input("cac", "CAC por participante retido (US$)", "Gasto de aquisição ÷ participantes retidos em 30 dias")}
          {input("contribution", "Contribuição por participante (US$)", "Receita menos custo de atendimento por retido; pode ser negativa", -Infinity)}
          {input("retention", "Retenção em 30 dias (%)", "0 a 100; abaixo de 10% é critério de interrupção", 0, 100)}
          {(Object.keys(reviews) as Review[]).map((key) => (
            <Field label={reviews[key]} key={key}>
              <select className="input" value={answers[key] === null ? "" : answers[key] ? "sim" : "nao"}
                onChange={(e) => setAnswers({ ...answers, [key]: e.target.value === "" ? null : e.target.value === "sim" })}>
                <option value="">Não avaliado</option><option value="nao">Não</option><option value="sim">Sim</option>
              </select>
            </Field>
          ))}
        </div>
        <Link className="text-sm underline" href="/app/comunidade">Calcular CAC e retenção da coorte em Comunidade</Link>
        <Alert tone={assessment.status === "interromper" ? "bad" : assessment.status === "incompleto" ? "warn" : "info"}>
          <strong>{assessment.status === "interromper" ? "Interromper novos gastos e submeter o piloto à governança."
            : assessment.status === "incompleto" ? "Avaliação incompleta."
            : "Nenhum critério de interrupção identificado nos dados informados."}</strong>
          {assessment.signals.length > 0 && <ul className="mt-1 list-disc pl-5">
            {assessment.signals.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>}
          {assessment.missing.length > 0 && <p>Dados pendentes ou inválidos: {assessment.missing.join("; ")}.</p>}
          <p>Isso não aprova a emissão, nem garante retorno. <Link className="underline" href="/app/lancamento">Ver critérios e prestação de contas no checklist.</Link></p>
        </Alert>
      </Section>
    </div>
  );
}
