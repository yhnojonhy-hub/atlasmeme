"use strict";
require("./register.cjs");
process.env.FAROL_PUBLIC_URL = "https://atlas.example";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const openLedger = require("./fixtures/litesvm/client.cjs");
const { Connection, PublicKey, Transaction } = require("@solana/web3.js");
const bs58 = require("bs58").default;
const { BriefSchema } = require("@/lib/launcher/types");
const { launchOnDbc } = require("@/lib/adapters/meteora");
const { LaunchConflict, openLaunchJournal } = require("@/lib/launcher/launch-journal");
const { createWallet, loadKeypair } = require("@/lib/wallets/vault");
const { createRun, getRun, patchStep } = require("@/lib/launcher/store");
const { createProject, getProject } = require("@/lib/projects/store");
const { lancamento } = require("@/lib/launcher/steps");

test("LiteSVM: dois timeouts após execução BPF, saldo só para o pool e replay sem terceiro envio", {
  timeout: 90000,
}, async t => {
  const call = openLedger(t);
  process.env.FAROL_SECRET = "somente-cofre-temporario-do-teste";
  process.env.FAROL_LAUNCH_ENABLED = "1";
  const b = BriefSchema.parse({ slug: "local-svm", name: "Teste Atlas", ticker: "TST", theme: "Ensaio" });
  const run = await createRun(b), wallets = {};
  for (const [field, role] of [["creator", "operacao"], ["treasury", "tesouraria"]])
    wallets[field] = (await createWallet({ slug: run.slug, role, label: role })).pubkey;
  await patchStep(run.id, "carteiras", { status: "concluido", output: wallets });
  await createProject({
    ...b, runId: run.id, wallets: [{ address: wallets.creator, role: "operacao" }, { address: wallets.treasury, role: "tesouraria" }],
    launch: { venue: "meteora-dbc", tradingFeeBps: b.tradingFeeBps, creatorSharePct: b.creatorSharePct, initialMarketCapSol: b.initialMarketCapSol, migrationMarketCapSol: b.migrationMarketCapSol }
  });
  const creator = await loadKeypair(wallets.creator), treasury = await loadKeypair(wallets.treasury);
  const args = { creator, treasury, name: b.name, symbol: b.ticker, uri: `https://atlas.example/api/projects/${run.slug}/metadata`, brief: b };
  const opts = { namespace: `project:${run.slug}`, runId: run.id };
  t.mock.method(globalThis, "fetch", async () => Response.json({ name: b.name, symbol: b.ticker, image: "https://atlas.example/image" }));
  const ctx = await call("epoch"), sent = [], simulated = [];
  const conn = {
    commitment: "finalized",
    // O simulador representa um RPC mainnet; os envios continuam no banco local.
    async getGenesisHash() { return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"; },
    async getEpochInfo() { return ctx; },
    async getAccountInfo(pk) { const a = await call("account", String(pk)); return a && { ...a, data: Buffer.from(a.data, "base64"), owner: new PublicKey(a.owner) }; },
    async getAccountInfoAndContext(pk) { return { context: { slot: ctx.absoluteSlot }, value: await this.getAccountInfo(pk) }; },
    async getMultipleAccountsInfo(keys) { return Promise.all(keys.map(k => this.getAccountInfo(k))); },
    async getMultipleAccountsInfoAndContext(keys) { return { context: { slot: ctx.absoluteSlot }, value: await this.getMultipleAccountsInfo(keys) }; },
    async getLatestBlockhash() { return { blockhash: await call("hash"), lastValidBlockHeight: 150 }; },
    async getFeeForMessage(msg) { return { value: msg.header.numRequiredSignatures * 5000 }; },
    async getSignatureStatuses(sigs) {
      // Config disponível no histórico; simular histórico podado para o pool.
      return { context: { slot: ctx.absoluteSlot }, value: sigs.map(sig => sig === sent[0] ? { err: null, confirmationStatus: "finalized" } : null) };
    },
    async getMinimumBalanceForRentExemption(bytes) { return call("rent", bytes); },
    async simulateTransaction(tx, options) {
      assert.equal(options.sigVerify, false); assert.ok(tx.signatures.every(s => s.every(n => n === 0)));
      const err = await call("simulate", Buffer.from(tx.serialize()).toString("base64")); simulated.push(err);
      return { value: { err } };
    },
    async sendRawTransaction(wire) {
      const sig = bs58.encode(Transaction.from(wire).signature), r = (await openLaunchJournal(opts.namespace)).current;
      assert.equal(r[sent.length === 0 ? "config" : "pool"].signature, sig, "WAL durável antes de ver uma transação assinada");
      const ret = await call("process", wire.toString("base64"));
      assert.equal(ret.ok, true, [ret.error, ...ret.logs].join("\n"));
      sent.push(sig); return sig;
    },
    async confirmTransaction() { throw Error("resposta perdida"); },
  };
  for (const [name, method] of Object.entries(conn)) if (typeof method === "function") t.mock.method(Connection.prototype, name, method.bind(conn));
  const launch = async confirm => {
    const fresh = await getRun(run.id);
    return lancamento.run({ run: fresh, step: fresh.steps.find(s => s.id === "lancamento"), input: { confirm } });
  };
  const fund = n => call("fund", [String(creator.publicKey), n]);
  // Limite abaixo do custo conjunto, acima do custo da tx1: não pagar a config.
  await fund(28_000_000);
  assert.match((await launch(true)).needs, /Saldo/); assert.equal(sent.length, 0);
  await fund(50_000_000);
  assert.equal((await launch(false)).action, "confirmar-lancamento"); assert.equal(sent.length, 0);
  assert.match((await launch(true)).needs, /ambíguo/); assert.equal(sent.length, 1);
  await fund(28_000_000); // suficiente somente para o restante
  await assert.rejects(launchOnDbc({ ...args, name: "Divergente" }, opts), LaunchConflict);
  assert.match((await launch(false)).needs, /ambíguo/); assert.equal(sent.length, 2);
  await fund(0);
  process.env.FAROL_LAUNCH_ENABLED = "0";
  const { status, output: result } = await launch(false);
  assert.equal(status, "concluido");
  assert.deepEqual(result.signatures, { config: sent[0], pool: sent[1] });
  assert.deepEqual((await launch(false)).output, result);
  assert.equal((await getProject(run.slug)).mint, result.mint);
  assert.deepEqual(simulated, [null, null]); assert.equal(sent.length, 2);
  assert.ok(await conn.getAccountInfo(result.mint)); assert.ok(await conn.getAccountInfo(result.poolAddress));
});
