"use strict";
require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Keypair } = require("@solana/web3.js");
const { BriefSchema, RunSchema, newSteps, checkMetadataUri } = require("@/lib/launcher/types");
const { createRun, updateRun, getRun } = require("@/lib/launcher/store");
const { createProject, getProject, updateProject } = require("@/lib/projects/store");
const { getTrack } = require("@/lib/tracker/store");
const { lancamento } = require("@/lib/launcher/steps");
const { advance } = require("@/lib/launcher/runner");
const { openLaunchJournal, launchKeys, LaunchPending } = require("@/lib/launcher/launch-journal");
const { buildLaunchConfig } = require("@/lib/adapters/meteora");
const brief = { name: "Teste emissão", ticker: "TÉS", theme: "Ensaio local" };
const pub = () => String(Keypair.generate().publicKey);
const terms = BriefSchema.parse(brief);
function intent(run) {
  const attempt = { state: "confirmed", signature: "1".repeat(64), blockhash: pub(), lastValidBlockHeight: 150 };
  return { version: 1, owner: run.id, genesis: "local", termsHash: "0".repeat(64), payer: pub(), treasury: pub(), metadataUri: "https://atlas.example/metadata",
    configAddress: pub(), mint: pub(), poolAddress: pub(), config: attempt, pool: attempt };
}
async function setup(slug) {
  const run = await createRun({ ...brief, slug });
  const step = run.steps.find(s => s.id === "lancamento");
  await createProject({ ...brief, ticker: terms.ticker, slug, runId: run.id, launch: { venue: "meteora-dbc" } });
  return { run, step, journal: await openLaunchJournal(`project:${slug}`) };
}

test("brief verifica bytes após maiúsculas, SDK, shares, graduação e vesting antes de criar a run", async () => {
  assert.ok(BriefSchema.safeParse({ ...brief, name: "🪙".repeat(8), ticker: "é".repeat(5), tradingFeeBps: 25 }).success);
  for (const bad of [{ name: "🪙".repeat(8) + "a" }, { ticker: "a".repeat(9) + "ß" }, { name: "A\0B" },
    { tradingFeeBps: 24 }, { tradingFeeBps: 25.5 }, { creatorSharePct: 0.1 }, { teamAllocationPct: 0.5, teamVestingMonths: 1 },
    { migrationMarketCapSol: 30 }, { migrationMarketCapSol: 29 }, { teamAllocationPct: 1, teamVestingMonths: 0 },
    { teamAllocationPct: 0, teamVestingMonths: 1 }]) {
    await assert.rejects(createRun({ ...brief, ...bad }));
  }
  assert.doesNotThrow(() => buildLaunchConfig({ ...terms, tradingFeeBps: 25, teamAllocationPct: 2, teamVestingMonths: 1 }));
  assert.throws(() => buildLaunchConfig({ ...terms, teamAllocationPct: 1, teamVestingMonths: 0 }));
  const base = "https://atlas.example/";
  assert.doesNotThrow(() => checkMetadataUri(base + "a".repeat(200 - base.length), true));
  assert.throws(() => checkMetadataUri(base + "a".repeat(199 - base.length) + "é", true), /200 bytes/);
  for (const uri of ["http://atlas.example/metadata", "https://localhost/a", "https://a:b@atlas.example/a"])
    assert.throws(() => checkMetadataUri(uri, true));
});

test("runs antigas continuam legíveis sem reemitir quando o resultado anterior é incerto", async () => {
  const ctx = await setup("run-anterior");
  const legacy = RunSchema.parse({ ...ctx.run, launchVersion: undefined, brief: { ...terms, name: "a".repeat(40), tradingFeeBps: 10, teamVestingMonths: 12 } });
  assert.equal(legacy.brief.name.length, 40);
  assert.equal(legacy.brief.teamVestingMonths, 0);
  const r = await lancamento.run({ run: legacy, step: { ...ctx.step, log: ["00:00:00 Enviando transação 1/2: configuração da curva…"] } });
  assert.equal(r.status, "falhou");
  assert.match(r.error, /antiga/);
  assert.equal(ctx.journal.current, null);
});

test("reprocessamento não substitui uma execução falha com possível pagamento nem assume mint existente", async () => {
  const run = await createRun({ ...brief, slug: "sem-substituir" });
  await updateRun(run.id, v => ({ ...v, status: "falhou", steps: v.steps.map(s => s.id === "lancamento" ? { ...s, status: "falhou" } : s) }));
  await assert.rejects(createRun({ ...brief, slug: run.slug }), /Retome/);
  assert.equal((await getRun(run.id)).status, "falhou");
  await createProject({ ...brief, slug: run.slug, runId: run.id, mint: pub() });
  const r = await lancamento.run({ run, step: newSteps().find(s => s.id === "lancamento") });
  assert.equal(r.status, "falhou");
  await updateProject(run.slug, { runId: "outra-execucao" });
  await assert.rejects(advance(run.id, { stepId: "site" }), /outra origem/);
});

test("falha anterior à publicação pode ser substituída sem reativar a run antiga", async () => {
  const first = await createRun({ ...brief, slug: "preparacao" });
  await updateRun(first.id, r => ({ ...r, status: "falhou" }));
  const replacement = await createRun({ ...brief, slug: first.slug });
  await assert.rejects(advance(first.id), /Execução antiga/);
  // Simular dados de antes da correção: duas runs antigas sobre o mesmo slug,
  // uma com launch falho. A mais recente não ganha outra emissão por ser a nova.
  await updateRun(first.id, r => ({ ...r, steps: r.steps.map(s => s.id === "lancamento" ? { ...s, status: "falhou" } : s) }));
  await createProject({ ...brief, slug: first.slug, runId: replacement.id });
  const result = await lancamento.run({ run: replacement, step: replacement.steps.find(s => s.id === "lancamento") });
  assert.equal(result.status, "falhou"); assert.match(result.error, /Outra execução/);
});

test("duas instâncias não podem publicar assinaturas concorrentes na mesma revisão", async () => {
  const a = await openLaunchJournal("cas"), b = await openLaunchJournal("cas");
  const r = intent({ id: "cas" });
  const out = await Promise.allSettled([a.save(r), b.save({ ...r, mint: pub() })]);
  assert.equal(out.filter(v => v.status === "fulfilled").length, 1);
  assert.ok(out.find(v => v.status === "rejected").reason instanceof LaunchPending);
  const creator = Keypair.generate(), k = launchKeys(creator, "cas");
  assert.equal(String(k.config.publicKey), String(launchKeys(creator, "cas").config.publicKey));
  assert.notEqual(String(k.config.publicKey), String(k.baseMint.publicKey));
  assert.notEqual(String(k.config.publicKey), String(launchKeys(creator, "outro").config.publicKey));
  for (const f of await fs.readdir(path.join(process.env.FAROL_DATA_DIR, "launch-journal"))) {
    const raw = await fs.readFile(path.join(process.env.FAROL_DATA_DIR, "launch-journal", f), "utf8");
    assert.doesNotMatch(raw, /secretKey|privateKey|signedTransaction|seed/);
  }
});

test("pool finalizado antes da gravação local: retoma registro, tracker e evento sem rede/cofre", async () => {
  const ctx = await setup("registrar-depois"), r = intent(ctx.run);
  await ctx.journal.save(r);
  const first = await lancamento.run(ctx);
  assert.equal(first.status, "concluido"); assert.equal(first.output.mint, r.mint);
  const p = await getProject(ctx.run.slug);
  assert.deepEqual([p.mint, p.launch.configAddress, p.launch.poolAddress, p.launch.txSignature], [r.mint, r.configAddress, r.poolAddress, r.pool.signature]);
  const again = await lancamento.run(ctx);
  assert.deepEqual(again.output, first.output);
  assert.equal((await getProject(ctx.run.slug)).launch.launchedAt, p.launch.launchedAt);
  assert.equal((await getTrack(ctx.run.slug)).events.filter(e => e.kind === "lancado").length, 1);
  assert.ok((await openLaunchJournal(`project:${ctx.run.slug}`)).current.registeredAt);
});
