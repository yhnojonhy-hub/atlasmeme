"use strict";
require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { apiSession } = require("../src/lib/session");
const { createUser } = require("../src/lib/users");
const auth = require("../src/lib/auth");
const dex = require("../src/lib/adapters/dexscreener");
const { createProject } = require("../src/lib/projects/store");
const { startTrack, addEvent, saveClaim } = require("../src/lib/tracker/store");
const { addEntry, addFixedCost, readFinance, financeOverview } = require("../src/lib/finance");
const { launchCostReceipt } = require("../src/lib/ledger-launch");
const { DYNAMIC_BONDING_CURVE_PROGRAM_ID } = require("@meteora-ag/dynamic-bonding-curve-sdk");
const ctx = (slug) => ({ params: Promise.resolve({ slug }) });
const get = (u, headers) => new Request("https://atlas.test/" + u, { headers });

test("custos do lançamento: tarifa, depósito de conta e outros débitos documentados; sem USD retroativo", () => {
  const target = { signature: "signature", phase: "config", account: "config", payer: "payer", at: "início" };
  const tx = {
    blockTime: 1700000000,
    transaction: { signatures: ["signature"], message: { accountKeys: [{ pubkey: "payer" }, { pubkey: "config" }], instructions: [{ programId: DYNAMIC_BONDING_CURVE_PROGRAM_ID }] } },
    meta: { fee: 10000, preBalances: [2000000, 0], postBalances: [980000, 1000000],
      innerInstructions: [{ instructions: [{ program: "system", parsed: { type: "createAccount", info: { source: "payer", newAccount: "config", space: 123, lamports: 1000000 } } }] }] },
  };
  const rows = launchCostReceipt(target, tx, 200, tx.blockTime * 1000 + 1);
  assert.deepEqual(rows.map((x) => x.lamports), ["10000", "1000000", "10000"]);
  assert.equal(new Set(rows.map((x) => x.sourceKey)).size, 3);
  assert.equal(rows[1].usd, 0.2);
  assert.ok(launchCostReceipt(target, tx, 200, tx.blockTime * 1000 + 86400000).every((x) => x.usd === null));
  assert.equal(launchCostReceipt({ ...target, payer: "outro" }, tx, null, 0), null);
});

test("duplicar um requestId não duplica o débito manual ou mensal; custos intencionalmente iguais sobrevivem", async () => {
  const c = { slug: "custo", item: "Material", usd: 1.5, requestId: randomUUID() };
  await Promise.all([addEntry(c), addEntry(c)]);
  await addEntry({ ...c, requestId: randomUUID() });
  await assert.rejects(() => addEntry({ ...c, usd: 9 }), /reutilizado/);
  const f = { item: "Infra", usdMonth: 10, requestId: randomUUID() };
  await Promise.all([addFixedCost(f), addFixedCost(f)]);
  const data = await readFinance();
  assert.equal(data.entries.length, 2); assert.equal(data.fixed.length, 1);
});

test("financeiro não inventa USD nem zera os custos legados sem evidência; API pública não entrega detalhes", async (t) => {
  const slug = "ledger-private";
  await createProject({ slug, name: "Ledger", ticker: "TST", stage: "lancado", tracking: true });
  await startTrack(slug, "mint");
  await addEvent(slug, "claim", "sigilo do caixa");
  const file = path.join(process.env.FAROL_DATA_DIR, "track", slug + ".json");
  const old = JSON.parse(await fs.readFile(file));
  old.claimsUsd.push({ usd: 0, sol: 1, tx: "legacy", at: "2020" });
  old.snapshots.push({ at: new Date().toISOString(), feesUnclaimedSol: 0.1, feesClaimedSol: null, migrated: true });
  await fs.writeFile(file, JSON.stringify(old));
  t.mock.method(dex, "getSolUsd", async () => null);
  const f = await financeOverview({ balances: false });
  assert.equal(f.projects[0].cash.claimedLamports, "1000000000");
  assert.equal(f.totals.claimedUsd, null); assert.equal(f.totals.cashProfitUsd, null);
  assert.equal(f.totals.potentialNetUsd, null); assert.equal(f.projects[0].feesTotalSol, null);

  const { GET } = require("../src/app/api/projects/[slug]/track/route");
  const { POST } = require("../src/app/api/projects/[slug]/claim/route");
  process.env.FAROL_SESSION_SECRET = "teste-somente-no-sandbox";
  process.env.FAROL_ADMIN_TOKEN = "nao-e-um-token-real";
  process.env.FAROL_CLAIM_ENABLED = "0";
  const adminHeader = { "x-farol-token": process.env.FAROL_ADMIN_TOKEN };
  assert.equal((await apiSession(get("x", adminHeader))).role, "admin");
  try {
    const user = await createUser({ email: "local@example.test", password: randomUUID(), role: "operador" });
    const operator = auth.createSessionToken(user.id, "admin"); // papel do cookie não pode escalar o do usuário persistido
    const operatorHeader = { cookie: `farol_sess=${operator}` };
    const reqs = [get("track"), get("track?view=internal"), get("track", adminHeader), get("track?view=internal", operatorHeader)];
    for (const req of reqs) {
      const resp = await GET(req, ctx(slug)), body = await resp.json();
      assert.equal(resp.status, 200);
      assert.equal(body.summary.last.feesUnclaimedSol, 0.1);
      assert.equal(body.summary.unclaimedUsd, null);
      for (const field of ["receipts", "costs", "claims"]) assert.equal(field in body, false);
      assert.equal("cashProfitUsd" in body.summary, false);
      assert.equal(JSON.stringify(body).includes("sigilo"), false);
    }
    await saveClaim(slug, { signature: "sig", role: "creator", phase: "dbc", wallet: "op", lastValidBlockHeight: 8, intent: { signedTransaction: "wire-privado" } }, null);
    const admin = await GET(get("track?view=internal", adminHeader), ctx(slug));
    const body = await admin.json();
    assert.equal(body.internal, true); assert.equal(body.receipts[0].signature, "sig");
    assert.equal(JSON.stringify(body).includes("wire-privado"), false);
    assert.match(admin.headers.get("cache-control"), /no-store/);
    assert.equal((await POST(get("claim"), ctx(slug))).status, 403);
    assert.equal((await POST(get("claim", adminHeader), ctx(slug))).status, 403);
    process.env.FAROL_CLAIM_ENABLED = "1";
    assert.equal((await POST(get("claim", operatorHeader), ctx(slug))).status, 403);
    assert.equal((await POST(get("claim", adminHeader), ctx("sem-projeto"))).status, 400); // atravessou a flag sem habilitar emissão
    assert.equal(require("../src/lib/env").envBool("FAROL_LAUNCH_ENABLED"), false);
  } finally { delete process.env.FAROL_SESSION_SECRET; delete process.env.FAROL_ADMIN_TOKEN; delete process.env.FAROL_CLAIM_ENABLED; }
});
