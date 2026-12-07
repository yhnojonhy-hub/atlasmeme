require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  acquisition, assessPilot, cpmmExit, estimateDbcFees, periodProfit,
  readNumber, recurringBurn, runway, saas,
} = require("../src/lib/metrics/business.ts");

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} ≠ ${b}`);
const reviewed = {
  cac: 3, contributionPerParticipant: 3, retention30d: 0.1, needsSelfTradingToHoldMetrics: false,
  dependsOnTeamSelling: false, criticalVulnerability: false, unresolvedLegalIssue: false,
};

test("Meteora DBC: protocolo sobre a taxa bruta, criador e tesouraria apenas sobre o restante", () => {
  assert.deepEqual(estimateDbcFees(1000, 200, 75), { gross: 20, protocol: 4, project: 16, creator: 12, treasury: 4 });
  assert.equal(estimateDbcFees(1000, 25, 0).treasury, 2);
  assert.equal(estimateDbcFees(1000, 1000, 100).creator, 80);
  assert.equal(estimateDbcFees(0, 200, 50).gross, 0);
  for (const args of [[-1, 200, 50], [Infinity, 200, 50], [1, 24, 50], [1, 1001, 0], [1, 25.5, 1], [1, 200, 101], [1, 200, 0.5]]) {
    assert.equal(estimateDbcFees(...args), null);
  }
});

test("CPMM: taxa no input, menor saída que sem taxa; nenhuma linha consome outra", () => {
  assert.equal(cpmmExit(1000, 100, 100, 0), 500);
  const withFee = cpmmExit(1000, 100, 100, 0.01);
  near(withFee, 1000 * 99 / 199);
  assert.ok(withFee < 500 && withFee > cpmmExit(1000, 100, 100, 0.1));
  assert.equal(cpmmExit(1000, 100, 100, 0.01), withFee);
  assert.ok(cpmmExit(1000, 100, 1e6, 0.01) < 1000);
  assert.equal(cpmmExit(1000, 100, 0, 0.01), 0);
  assert.equal(cpmmExit(1000, 100, 100, 1), 0);
  for (const args of [[0, 100, 1], [1000, 0, 1], [1000, 1, -1], [1000, 1, 1, -1], [1000, 1, 1, 1.01], [NaN, 1, 1]]) {
    assert.equal(cpmmExit(...args), null);
  }
});

test("runway finito com lucro avulso: custo variável, marketing e imposto recorrente compõem a queima", () => {
  const s = saas({ payingCustomers: 10, monthlyPrice: 100, fixedMonthly: 1200, variableCostRate: 0.1, monthlyChurnRate: 0.05 });
  assert.equal(s.breakevenCustomers, 14);
  near(s.ltv, 1800);
  const burn = recurringBurn({ mrr: s.mrr, variable: s.variable, fixed: 1200, monthlyMarketing: 250, taxRate: 0.15 });
  assert.equal(burn, 700);
  for (const extra of [0, 2000]) {
    const month = periodProfit({ creatorFeesClaimed: extra, implementationFees: extra, mrr: s.mrr,
      opex: 1200 + s.variable, marketing: 250, taxesEstimate: (s.mrr + 2 * extra) * 0.15 });
    assert.equal(month.profit, -burn + 2 * extra * 0.85);
    assert.equal(runway({ cash: 1400, monthlyBurn: burn }).months, 2);
  }
  assert.equal(runway({ cash: 0, monthlyBurn: 700 }).months, 0);
  for (const monthlyBurn of [0, -100]) {
    assert.deepEqual(runway({ cash: 0, monthlyBurn }), { months: Infinity, label: "Sem queima líquida" });
  }
});

test("dados ausentes, inválidos e CAC sem retidos não aprovam os critérios; zero medido é diferente", () => {
  for (const raw of ["", "  ", "NaN", "Infinity", "-1"]) assert.equal(readNumber(raw), null);
  assert.equal(readNumber("101", 0, 100), null);
  assert.equal(readNumber("0"), 0);
  assert.equal(readNumber("-2.5", -Infinity), -2.5);
  const { cac } = acquisition({ spend: 10, retainedParticipants: 0, contributionPerParticipant: 10 });
  for (const gap of [{ cac }, { retention30d: null }, { contributionPerParticipant: null }, { cac: NaN },
    { retention30d: 2 }, { retention30d: -1 }, { criticalVulnerability: null }, { unresolvedLegalIssue: null }]) {
    const result = assessPilot({ ...reviewed, ...gap });
    assert.equal(result.status, "incompleto");
    assert.ok(result.missing.length > 0);
    assert.deepEqual(result.signals, []);
  }
  assert.equal(assessPilot(reviewed).status, "sem-sinal"); // igualdade no CAC e retenção exatamente 10%
  assert.equal(assessPilot({ ...reviewed, retention30d: 0 }).status, "interromper");
  assert.equal(assessPilot({ ...reviewed, cac: 0, contributionPerParticipant: -1 }).status, "interromper");
});

test("interrupção por cada critério, inclusive com outra evidência ainda pendente", () => {
  for (const problem of [{ cac: 3.01 }, { retention30d: 0.0999 }, { needsSelfTradingToHoldMetrics: true },
    { dependsOnTeamSelling: true }, { criticalVulnerability: true }, { unresolvedLegalIssue: true }]) {
    const r = assessPilot({ ...reviewed, ...problem });
    assert.equal(r.status, "interromper");
    assert.equal(r.signals.length, 1);
  }
  const r = assessPilot({ ...reviewed, cac: null, retention30d: 0 });
  assert.equal(r.status, "interromper");
  assert.ok(r.missing.length && r.signals.length);
});
