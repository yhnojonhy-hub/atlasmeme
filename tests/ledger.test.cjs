"use strict";
require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { applyClaim, cashLedger, reconcileCosts, sumLamports, valueUsd } = require("../src/lib/ledger");
const { settleProjectClaims } = require("../src/lib/claim-ledger");
const { getTrack, startTrack, publicSummary, summarize, syncRunCosts, claimableSol } = require("../src/lib/tracker/store");

const mint = "mint";
const intent = (signature, role = "creator", source = "dbc") => ({
  signature, mint, role, source, pool: "pool", recipient: role + "-wallet", quoteVault: "vault",
  blockhash: "hash", lastValidBlockHeight: 123, signedTransaction: "nao-expor-o-wire",
});
const receipt = (i, gross, fee, rent) => ({
  signature: i.signature, mint, role: i.role, source: i.source, pool: i.pool, recipient: i.recipient,
  quoteVault: i.quoteVault, slot: 1, receivedLamports: String(gross), networkFeeLamports: String(fee), walletDeltaLamports: String(gross - fee - rent),
});

test("resgate parcial dá baixa por assinatura antes da segunda carteira; reinício só concilia a original", async () => {
  const slug = randomUUID();
  const a = intent("primeira"), b = intent("segunda", "partner", "damm-v2");
  const ra = receipt(a, 1000000000, 5000, 2039280), rb = receipt(b, 10000, 5000, 0);
  const partial = await settleProjectClaims(slug, mint, null, {
    send: async ({ beforeSend, afterConfirmed }) => {
      await beforeSend(a);
      assert.equal((await getTrack(slug)).claimLedger[0].status, "pending");
      await afterConfirmed(ra);
      await afterConfirmed(ra); // entrega repetida não cria caixa.
      assert.equal((await getTrack(slug)).claimLedger[0].rentLamports, "2039280");
      await beforeSend(b);
      throw new Error("transport timeout");
    },
    resolve: async (old, retry) => { assert.equal(old.signature, "segunda"); assert.equal(retry, false); return { status: "pending" }; },
  });
  assert.equal(partial.status, "partial");
  assert.equal(partial.sol, 1);
  assert.equal(partial.usd, null);
  assert.equal(partial.pending, 1);
  assert.equal(JSON.stringify(partial).includes("nao-expor-o-wire"), false);
  const retry = await settleProjectClaims(slug, mint, 9999, {
    send: () => assert.fail("não recriar ou assinar no retry"),
    resolve: async (old, same) => { assert.deepEqual(old, b); assert.equal(same, true); return { status: "confirmed", receipt: rb }; },
  });
  assert.equal(retry.status, "complete");
  assert.equal(retry.receivedLamports, "10000");
  assert.equal(retry.usd, null); // a cotação no retry não é a cotação da transação
  const track = await getTrack(slug), cash = cashLedger([], track.claimLedger);
  assert.equal(track.claimLedger.length, 2);
  assert.equal(cash.claimedLamports, "1000010000");
  assert.equal(cash.networkFeeLamports, "10000");
  assert.equal(cash.rentLamports, "2039280");
  assert.equal(cash.claimedUsd, null);
  track.snapshots.push({ at: "2001-01-01", feesUnclaimedSol: 1 });
  assert.equal(claimableSol(track), null); // não somar o mesmo saldo ao caixa confirmado
  track.snapshots.push({ at: "2099-01-01", feesUnclaimedSol: 0.000000001 });
  assert.equal(claimableSol(track), 0.000000001);
});

test("timeout após envio pode confirmar no mesmo POST; transação rejeitada contabiliza só tarifa", async () => {
  const slug = randomUUID(), a = intent("a"), b = intent("b", "partner");
  const r = await settleProjectClaims(slug, mint, 100, {
    send: async ({ beforeSend, afterConfirmed }) => {
      await beforeSend(a); await afterConfirmed(receipt(a, 1000000000, 5000, 0)); await beforeSend(b); throw Error("RPC");
    },
    resolve: () => Promise.resolve({ status: "failed", error: "err", networkFeeLamports: "5000" }),
  });
  assert.equal(r.status, "partial");
  assert.equal(r.pending, 0);
  const t = await getTrack(slug);
  assert.equal(t.claimLedger[1].grossLamports, "0");
  assert.equal(cashLedger([], t.claimLedger).networkFeeLamports, "10000");
  assert.equal(summarize(t, null).cashProfitUsd, 99.999);
});

test("expiração sem histórico não comprova falha nem autoriza assinar outra perna", async () => {
  const slug = randomUUID(), a = intent("c");
  const driver = { send: async (cb) => { await cb.beforeSend(a); throw Error("RPC"); }, resolve: async () => ({ status: "expired-unseen" }) };
  assert.equal((await settleProjectClaims(slug, mint, null, driver)).status, "pending");
  const result = await settleProjectClaims(slug, mint, null, { ...driver, send: () => assert.fail() });
  assert.equal(result.pending, 1);
  assert.equal((await getTrack(slug)).claimLedger[0].grossLamports, null);
});

test("SOL legado positivo com usd:0 não ganha cotação retroativa; sobreposição é explicitamente incerta", () => {
  const old = [{ usd: 0, sol: 0.000000001, at: "2020", tx: "old" }];
  const c = cashLedger(old, []);
  assert.equal(c.claimedUsd, null); assert.equal(c.claimedLamports, "1");
  assert.equal(c.networkFeeLamports, null);
  assert.equal(cashLedger([{ usd: 0, sol: 0, at: "2020" }], []).claimedUsd, 0);
  assert.equal(cashLedger([...old, ...old], []).claimedLamports, "1");
  assert.equal(cashLedger([...old, { ...old[0], sol: 2 }], []).claimedLamports, null);
  assert.equal(valueUsd(0, null), 0);
  assert.equal(valueUsd(0.1, null), null); assert.equal(sumLamports(["9007199254740993", "2"]), "9007199254740995");
  assert.throws(() => applyClaim([{ signature: "tx", wallet: "a" }], { signature: "tx", wallet: "b", phase: "dbc" }, 1, ""), /divergente/);
});

test("custos de todas as runs e cópias rastreadas; custos sem prova continuam identificáveis", async () => {
  const slug = randomUUID(), c = { item: "Domínio teste", usd: 2, at: "2024-01-01" };
  await startTrack(slug, mint);
  const r1 = { id: "antes", costsUsd: [c, { ...c, usd: 3 }] }, r2 = { id: "depois", costsUsd: [c] };
  await Promise.all([syncRunCosts(slug, r1), syncRunCosts(slug, r2), syncRunCosts(slug, r1)]);
  const t = await getTrack(slug);
  assert.equal(t.costsUsd.length, 3);
  const old = { ...c, at: "2024-01-19" };
  const costs = reconcileCosts([r1, r2], [...t.costsUsd, old, { item: "Suporte", usd: 7, at: "" }]);
  assert.equal(costs.known.reduce((sum,c) => sum + c.usd, 0), 14);
  assert.deepEqual(costs.uncertain, [old]);
  assert.equal(summarize({ ...t, costsUsd: [...t.costsUsd, old] }, null, [r1, r2]).costsUsd, null);
  const invoice = { ...c, item: "Domínio teste.xyz (1º ano)" };
  const reimport = { id: "pago", costsUsd: [invoice, { ...invoice, at: "2024-01-03" }],
    steps: [{ id: "dominio", output: { purchaseRef: "porkbun:order:7", domain: "teste.xyz", priceUsd: 2 } }] };
  const resolved = reconcileCosts([reimport], [{ ...invoice, sourceKey: "run:pago:cost:1" }]);
  assert.equal(resolved.known.length, 1); assert.equal(resolved.uncertain.length, 0);
});

test("resumo público não contém contabilidade, textos privados nem atribuição de LP por migração legada", async () => {
  const t = await startTrack(randomUUID(), mint);
  t.events.push({ at: "agora", kind: "claim", detail: "interno" }, { at: "agora", kind: "marco", detail: "interno" });
  t.snapshots.push({ at: new Date().toISOString(), migrated: true, source: "market", private: "interno" });
  const s = publicSummary(t, null);
  assert.equal(s.last.migrated, null); assert.equal(s.last.lpLockVerified, null);
  assert.equal(JSON.stringify(s).includes("interno"), false);
  assert.equal("claimedUsd" in s, false); assert.equal("costsUsd" in s, false);
  assert.equal("cashProfitUsd" in s, false);
});
