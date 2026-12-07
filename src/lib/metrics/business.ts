/**
 * Matemática do negócio do piloto. Funções puras; a UI só formata.
 * Regra de ouro: receita é caixa recebido. FDV, posição em token e valorização não entram.
 */

export type SaasInputs = {
  payingCustomers: number;
  monthlyPrice: number;
  variableCostRate: number; // 0..1 sobre a receita
  fixedMonthly: number;
  monthlyChurnRate: number | null; // 0..1; desconhecido impede LTV, não o cálculo de caixa
};

export function saas(i: SaasInputs) {
  const mrr = i.payingCustomers * i.monthlyPrice;
  const variable = mrr * i.variableCostRate;
  const contribution = mrr - variable;
  const operating = contribution - i.fixedMonthly;
  const unitContribution = i.monthlyPrice * (1 - i.variableCostRate);
  const breakevenCustomers =
    unitContribution > 0 ? Math.ceil(i.fixedMonthly / unitContribution) : null;
  const lifetimeMonths = i.monthlyChurnRate !== null && i.monthlyChurnRate > 0 ? 1 / i.monthlyChurnRate : null;
  const ltv = lifetimeMonths ? unitContribution * lifetimeMonths : null;
  return { mrr, variable, contribution, operating, unitContribution, breakevenCustomers, lifetimeMonths, ltv };
}

export type AcquisitionInputs = {
  spend: number;
  retainedParticipants: number; // retidos em 30 dias
  contributionPerParticipant: number; // receita − custo de atendimento, por pessoa no período
};

export function acquisition(i: AcquisitionInputs) {
  const cac = i.retainedParticipants > 0 ? i.spend / i.retainedParticipants : null;
  const netPerParticipant = cac === null ? null : i.contributionPerParticipant - cac;
  return { cac, netPerParticipant, payback: cac !== null && i.contributionPerParticipant > 0 ? cac / i.contributionPerParticipant : null };
}

export type RunwayInputs = {
  cash: number;
  monthlyBurn: number; // opex − receita recorrente recebida
};

export function runway(i: RunwayInputs) {
  if (i.monthlyBurn <= 0) return { months: Infinity, label: "Sem queima líquida" };
  const months = i.cash / i.monthlyBurn;
  return { months, label: `${months.toLocaleString("pt-BR", { maximumFractionDigits: 1 })} meses` };
}

/** Apenas o que se repete: taxas de token e implantações avulsas não prorrogam o runway. */
export function recurringBurn(x: {
  mrr: number; variable: number; fixed: number; monthlyMarketing: number; taxRate: number;
}) {
  return x.fixed + x.variable + x.monthlyMarketing + x.mrr * x.taxRate - x.mrr;
}

/** Campo vazio é desconhecido; zero informado é um dado. */
export function readNumber(raw: string, min = 0, max = Infinity): number | null {
  if (!raw.trim()) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

/** Lucro do período: só caixa. */
export function periodProfit(x: {
  creatorFeesClaimed: number;
  mrr: number;
  implementationFees: number;
  opex: number;
  marketing: number;
  taxesEstimate: number;
}) {
  const inflow = x.creatorFeesClaimed + x.mrr + x.implementationFees;
  const outflow = x.opex + x.marketing + x.taxesEstimate;
  return { inflow, outflow, profit: inflow - outflow };
}

/** CPMM isolado com taxa no input. Não modela a curva DBC nem posições DAMM. */
export function cpmmExit(reserveQuote: number, reserveToken: number, tokensSold: number, feeRate = 0) {
  if (![reserveQuote, reserveToken, tokensSold, feeRate].every(Number.isFinite) ||
      reserveQuote <= 0 || reserveToken <= 0 || tokensSold < 0 || feeRate < 0 || feeRate > 1) return null;
  const net = tokensSold * (1 - feeRate);
  return reserveQuote * (net / (reserveToken + net));
}

/** Cenário da DBC do lançador, antes da migração, em unidades de cotação.
 * https://docs.meteora.ag/core-products/dbc/fees/overview
 * A indicação opcional sai da parcela do protocolo, não dos 80% da equipe. */
export function estimateDbcFees(volume: number, tradingFeeBps: number, creatorSharePct: number) {
  if (!Number.isFinite(volume) || volume < 0 || !Number.isInteger(tradingFeeBps) ||
      tradingFeeBps < 25 || tradingFeeBps > 1000 || !Number.isInteger(creatorSharePct) ||
      creatorSharePct < 0 || creatorSharePct > 100) return null;
  const gross = volume * (tradingFeeBps / 10_000);
  const protocol = gross * 0.2;
  const project = gross - protocol;
  const creator = project * (creatorSharePct / 100);
  return { gross, protocol, project, creator, treasury: project - creator };
}

type PilotCriteria = {
  cac: number | null;
  contributionPerParticipant: number | null;
  retention30d: number | null; // 0..1
  needsSelfTradingToHoldMetrics: boolean | null;
  dependsOnTeamSelling: boolean | null;
  criticalVulnerability: boolean | null;
  unresolvedLegalIssue: boolean | null;
};

export function assessPilot(x: PilotCriteria) {
  const out: string[] = [];
  const missing: string[] = [];
  const { cac, contributionPerParticipant, retention30d } = x;
  const knownCac = cac !== null && Number.isFinite(cac) && cac >= 0;
  const knownContribution = contributionPerParticipant !== null && Number.isFinite(contributionPerParticipant);
  const knownRetention = retention30d !== null && Number.isFinite(retention30d) && retention30d >= 0 && retention30d <= 1;
  if (!knownCac) missing.push("CAC por participante retido");
  if (!knownContribution) missing.push("contribuição por participante");
  if (!knownRetention) missing.push("retenção em 30 dias");
  if (knownCac && knownContribution && cac > contributionPerParticipant)
    out.push("Custo de aquisição maior que a contribuição por participante.");
  if (knownRetention && retention30d < 0.1) out.push("Retenção em 30 dias abaixo de 10%.");
  if (x.needsSelfTradingToHoldMetrics == null) missing.push("negociação própria");
  if (x.dependsOnTeamSelling == null) missing.push("venda da posição da equipe");
  if (x.criticalVulnerability == null) missing.push("avaliação técnica");
  if (x.unresolvedLegalIssue == null) missing.push("avaliação jurídica");
  if (x.needsSelfTradingToHoldMetrics)
    out.push("Indicadores só se sustentam com negociação própria.");
  if (x.dependsOnTeamSelling) out.push("Receita depende de vender a posição da equipe.");
  if (x.criticalVulnerability) out.push("Vulnerabilidade crítica aberta.");
  if (x.unresolvedLegalIssue) out.push("Incompatibilidade jurídica não resolvida.");
  return { signals: out, missing, status: out.length ? "interromper" : missing.length ? "incompleto" : "sem-sinal" };
}

export function killSignals(x: PilotCriteria) {
  return assessPilot(x).signals;
}
