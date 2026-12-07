require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  APP_PLATFORM_FEE, PUMP_FEES, SOL_TIERS, USDC_TIERS,
  creatorRate, creatorRevenue, tierFor, totalRate,
} = require("../src/lib/adapters/pumpfees.ts");

test("Pump: totais-base excluem Block0 variável, app e custos de rede", () => {
  assert.equal(PUMP_FEES.updatedAt, "2026-12-04");
  assert.equal(PUMP_FEES.block0.rate, null);
  assert.equal(APP_PLATFORM_FEE.withoutReferral, 0.0045);
  assert.equal(APP_PLATFORM_FEE.withReferral, 0.004);
  for (const quote of ["SOL", "USDC"]) {
    assert.equal(creatorRate("curva", 10_000_000, quote), 0.003);
    assert.equal(totalRate("curva", 0, quote), 0.0125);
    assert.equal(creatorRevenue(5000, "curva", 0, 0.5, quote), 7.5);
    assert.equal(creatorRevenue(5000, "pumpswap", 100_000, 0, quote), 0);
  }
});

test("PumpSwap: teto exclusivo, base inclusiva, faixas e arredondamentos distintos por cotação", () => {
  for (const [quote, tiers] of [["SOL", SOL_TIERS], ["USDC", USDC_TIERS]]) {
    for (let i = 0; i < tiers.length; i++) {
      const start = tiers[i - 1]?.upTo ?? 0;
      assert.equal(tierFor(start, quote), tiers[i]);
      if (Number.isFinite(tiers[i].upTo)) assert.equal(tierFor(tiers[i].upTo - 0.001, quote), tiers[i]);
    }
  }
  assert.equal(creatorRate("pumpswap", 420, "SOL"), 0.0095);
  assert.equal(creatorRate("pumpswap", 420, "USDC"), 0.003);
  assert.equal(creatorRate("pumpswap", 59_000, "USDC"), 0.0095);
  assert.equal(creatorRate("pumpswap", 54_030, "SOL"), 0.00275);
  assert.equal(creatorRate("pumpswap", 11_000_000, "USDC"), 0.0028);
  assert.equal(totalRate("pumpswap", 98_240, "SOL"), 0.003);
  assert.equal(totalRate("pumpswap", 20_000_000, "USDC"), 0.003);
});
