require('./register.cjs');
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const { renderToStaticMarkup } = require("react-dom/server");
require.extensions[".tsx"] = (mod, file) => mod._compile(ts.transpileModule(fs.readFileSync(file, "utf8"), {
  fileName: file, compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText, file);
process.env.FAROL_PUBLIC_URL = "https://painel.example.test";
const { createRun, getRun, patchStep, updateRun } = require("../src/lib/launcher/store");
const { site, dominio, social } = require("../src/lib/launcher/steps");
const { createProject, getProject, updateProject } = require("../src/lib/projects/store");
const { startTrack, addSnapshot } = require("../src/lib/tracker/store");
const monitor = require("../src/lib/tracker/monitor");
const { USDC_REFERENCE } = require("../src/lib/projects/schema");
const metadata = require("../src/app/api/projects/[slug]/metadata/route");
const page = require("../src/app/p/[slug]/page");
const mint = "9".repeat(32), pool = "7".repeat(32), config = "8".repeat(32);
const params = (slug) => ({ params: Promise.resolve({ slug }) });
const noop = async () => {};
async function step(def, id, input) {
  const run = await getRun(id), previous = run.steps.find(s => s.id === def.id);
  const result = await def.run({ run, step: previous, input, log: noop });
  if ("output" in result) await patchStep(id, def.id, { status: result.status, output: { ...previous.output, ...result.output } });
  return result;
}
async function seed(slug) {
  const run = await createRun({ name: "Teste Atlas", slug, ticker: "TST", theme: "Ensaio editorial" });
  await patchStep(run.id, "identidade", { output: { accent: "#119988", hostname: `${slug}.example.test` } });
  await patchStep(run.id, "carteiras", { output: { creator: "2".repeat(32), treasury: "3".repeat(32) } });
  await step(site, run.id);
  return run;
}
async function launched(run) {
  const p = await getProject(run.slug);
  await updateProject(run.slug, { stage: "lancado", mint, launch: { ...p.launch, configAddress: config, poolAddress: pool, txSignature: "4".repeat(88) } });
  await patchStep(run.id, "lancamento", { status: "concluido", output: { mint, poolAddress: pool, configAddress: config, signatures: { pool: "4".repeat(88) } } });
}
const json = (body, status = 200) => Response.json(body, { status });
const html = async slug => renderToStaticMarkup(await page.default(params(slug)));
const meta = async slug => (await metadata.GET(null, params(slug))).json();
function keys(t, names) {
  for (const [k, v] of Object.entries(names)) {
    const old = process.env[k];
    if (v == null) delete process.env[k]; else process.env[k] = v;
    t.after(() => old == null ? delete process.env[k] : (process.env[k] = old));
  }
}
const pork = { PORKBUN_API_KEY: "local", PORKBUN_SECRET_KEY: "local", FAROL_PUBLIC_IP: "192.0.2.4" };
const xKeys = { X_API_KEY: "local", X_API_SECRET: "local", X_ACCESS_TOKEN: "local", X_ACCESS_SECRET: "local" };

test("reedição editorial mantém recibo, economia, carteiras adicionais, monitor e domínio", async () => {
  const r = await seed("editorial");
  await launched(r);
  const original = await getProject(r.slug);
  const persisted = await updateProject(r.slug, { tracking: true, hostnames: ["sub.example.test", "custom.example.test"],
    links: { ...original.links, site: "https://custom.example.test" }, imageUri: "ipfs://bafyexample/art.png",
    wallets: [...original.wallets, { address: "6".repeat(32), role: "vesting", evidenceUrl: "https://evidence.test/doc" }] });
  await updateRun(r.id, run => ({ ...run, brief: { ...run.brief, theme: "Texto reeditado" } }));
  const result = await step(site, r.id);
  const saved = await getProject(r.slug);
  assert.equal(saved.tagline, "Texto reeditado");
  for (const key of ["stage", "mint", "launch", "runId", "policies", "supply", "wallets", "tracking", "hostnames", "links", "imageUri"])
    assert.deepEqual(saved[key], persisted[key], key);
  assert.equal(result.output.url, saved.links.site);
  assert.equal((await page.generateMetadata(params(r.slug))).alternates.canonical, saved.links.site);
  const m = await meta(r.slug);
  assert.equal(m.external_url, saved.links.site);
  assert.equal(m.image, saved.imageUri);
  assert.equal(m.attributes.find(a => a.trait_type === "liquidity_lock_observation").value, "not verified");
  await updateRun(r.id, run => ({ ...run, status: "concluido", brief: { ...run.brief, theme: "Reedição via painel" },
    steps: run.steps.map(s => ({ ...s, status: "concluido" })) }));
  await require("../src/lib/launcher/runner").advance(r.id, { stepId: "site" });
  assert.equal((await getProject(r.slug)).tagline, "Reedição via painel");
  assert.deepEqual((await getProject(r.slug)).launch, persisted.launch);
});

test("ensaio atual e legado nunca oferecem ativo, mercado, autoridades ou carteiras do USDC", async () => {
  const seed = require("../data/projects.json")[0];
  assert.equal(seed.mint, "");
  const legacy = { ...seed, slug: "demo-antigo", mint: USDC_REFERENCE, policies: { mintAuthority: "revogada" } };
  await createProject(legacy);
  assert.equal((await getProject(legacy.slug)).mint, "");
  assert.equal((await getProject(legacy.slug)).referenceMint, USDC_REFERENCE);
  const text = await html(legacy.slug);
  assert.match(text, /USDC foi usado como referência/);
  assert.doesNotMatch(text, /Negociar|Abrir negociação|solscan\.io\/token|Autoridade de emissão|https:\/\/www\.meteora\.ag|EPjFWdd5/);
  const m = await meta(legacy.slug);
  assert.deepEqual(m.attributes.map(a => a.value), ["ensaio", "not verified"]);
  assert.equal(m.external_url, "https://painel.example.test/p/demo-antigo");
});

test("mercado próprio exige recibo correspondente e pool atual da fase; separa lock da previsão", async t => {
  const r = await seed("mercado-proprio");
  const pending = await html(r.slug);
  assert.doesNotMatch(pending, /Abrir negociação|emissão revogada/);
  await launched(r);
  const reading = t.mock.method(monitor, "readProjectMarket", async () => ({ response: { market: { phase: "migracao", poolAddress: null } }, chain: null }));
  assert.doesNotMatch(await html(r.slug), /Abrir negociação/);
  const graduated = "5".repeat(32), at = new Date().toISOString();
  reading.mock.mockImplementation(async () => ({ response: { market: { phase: "damm-v2", poolAddress: graduated, dbcSlot: 10, dammSlot: 11, phaseReadAt: at } },
    chain: { lpLockVerified: true } }));
  const text = await html(r.slug);
  assert.match(text, new RegExp(`www\\.meteora\\.ag/dammv2/${graduated}`));
  assert.match(text, /Bloqueio permanente confirmado/);
  await startTrack(r.slug, mint);
  const observation = { at, chainReadAt: at, phase: "damm-v2", poolAddress: graduated, migrated: true, dammSlot: 11, lpLockVerified: true };
  await addSnapshot(r.slug, observation);
  assert.equal((await meta(r.slug)).attributes.find(a => a.trait_type === "liquidity_lock_observation").value, "not verified");
  await addSnapshot(r.slug, { ...observation, dbcPool: pool, dbcConfig: config, dbcSlot: 10 });
  assert.equal((await meta(r.slug)).attributes.find(a => a.trait_type === "lock_observed_pool").value, graduated);
  await updateProject(r.slug, { mint: "6".repeat(32) });
  assert.doesNotMatch(await html(r.slug), /Abrir negociação|Bloqueio permanente confirmado/);
  assert.equal(reading.mock.callCount(), 2);
});

test("dry-run recusado não compra; timeout da compra e falha do DNS não cobram duas vezes", async t => {
  keys(t, pork);
  const r = await seed("dominio-teste"), domain = `${r.slug}.xyz`;
  let preflight = false, paid = 0, checks = 0, loseAnswer = true, failDns = true;
  const records = [], dryKeys = new Set(), buyKeys = new Set();
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const body = JSON.parse(opts.body), key = opts.headers["Idempotency-Key"];
    if (url.includes("/checkDomain/")) {
      checks++;
      assert.equal(paid, 0, "disponibilidade não é consultada após uma compra ambígua");
      return json({ status: "SUCCESS", response: { avail: "yes", premium: "no", price: "2.50" } });
    }
    if (url.includes("/domain/create/")) {
      if (body.dryRun) { dryKeys.add(key); return json({ status: "SUCCESS", domain, dryRun: true, wouldSucceed: preflight, cost: 250 }); }
      assert.ok(!dryKeys.has(key));
      if (!buyKeys.has(key)) { paid++; buyKeys.add(key); }
      if (loseAnswer) { loseAnswer = false; throw new Error("timeout após compra"); }
      return json({ status: "SUCCESS", domain, cost: 250, orderId: 456 });
    }
    if (url.includes("/dns/retrieve/")) return json({ status: "SUCCESS", records });
    assert.ok(url.includes("/dns/create/"));
    if (body.type === "CNAME" && failDns) { failDns = false; throw new Error("falha no CNAME"); }
    records.push({ id: String(records.length), type: body.type, name: body.name ? `${body.name}.${domain}` : domain, content: body.content });
    return json({ status: "SUCCESS", id: records.length });
  });
  await assert.rejects(step(dominio, r.id), /simulação/);
  assert.equal(paid, 0);
  preflight = true;
  await assert.rejects(step(dominio, r.id), /timeout após compra/);
  await assert.rejects(step(dominio, r.id), /falha no CNAME/);
  const before = await getRun(r.id);
  assert.equal(before.costsUsd.length, 1);
  assert.equal(before.costsUsd[0].ref, "porkbun:order:456");
  assert.equal(before.steps.find(s => s.id === "dominio").output.purchaseRef, "porkbun:order:456");
  assert.equal((await step(dominio, r.id)).status, "concluido");
  assert.equal((await step(dominio, r.id)).status, "concluido");
  assert.deepEqual(records.map(x => x.type), ["A", "CNAME"]);
  assert.equal(checks, 2);
  assert.equal(paid, 1);
  assert.equal((await getRun(r.id)).costsUsd.length, 1);
  assert.equal((await getProject(r.slug)).links.site, `https://${domain}`);
});

test("recusa definitiva permite nova cotação; sem IP não troca o endereço canônico", async t => {
  keys(t, { ...pork, FAROL_PUBLIC_IP: null });
  const r = await seed("dominio-recusa"), chosen = `${r.slug}sol.xyz`;
  let firstTaken = false, paid = 0;
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const body = JSON.parse(opts.body), domain = url.split("/").pop();
    if (url.includes("/checkDomain/")) return json({ status: "SUCCESS", response: { avail: firstTaken && domain !== chosen ? "no" : "yes", price: "2.00", premium: "no" } });
    if (url.includes("/domain/create/") && body.dryRun) return json({ status: "SUCCESS", domain, dryRun: true, wouldSucceed: true, cost: 200 });
    if (url.includes("/domain/create/") && !firstTaken) {
      firstTaken = true;
      return json({ status: "ERROR", code: "DOMAIN_NOT_AVAILABLE" }, 400);
    }
    assert.ok(url.includes("/domain/create/") && domain === chosen);
    paid++;
    return json({ status: "SUCCESS", domain, cost: 200, orderId: 92 });
  });
  await assert.rejects(step(dominio, r.id), /recusado/);
  const second = await step(dominio, r.id);
  assert.equal(second.output.domain, chosen);
  assert.equal(second.output.dns, "manual");
  assert.equal((await getProject(r.slug)).links.site, `https://${r.slug}.example.test`);
  assert.equal(paid, 1);
});

test("após expiração da chave, só concilia com posse e fatura de registro do domínio correto", async t => {
  keys(t, { ...pork, FAROL_PUBLIC_IP: null });
  const r = await seed("dominio-antigo"), domain = `${r.slug}.xyz`;
  const intent = { domain, priceUsd: 2, key: "antiga", at: Date.now() - 2 * 86400000, renewalUsd: 14 };
  await patchStep(r.id, "dominio", { output: { intent } });
  let invoiced = "outro.xyz";
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.ok(!opts.method || opts.method === "GET", "não renovar nem recomprar");
    if (url.includes("/domain/get/")) return json({ status: "SUCCESS", domain: { domain } });
    assert.ok(url.endsWith("/account/invoice/15"));
    return json({ status: "SUCCESS", invoice: { id: 15, state: "PAID", currency: "USD",
      items: [{ domain: invoiced, product: "Domain Registration", status: "SUCCESS", price_cents: 200 }] } });
  });
  assert.equal((await step(dominio, r.id)).status, "espera");
  assert.equal((await step(dominio, r.id, { orderId: "15" })).status, "espera");
  invoiced = domain;
  assert.equal((await step(dominio, r.id, { orderId: "15" })).output.purchaseRef, "porkbun:order:15");
  assert.equal((await getRun(r.id)).costsUsd.length, 1);
});

test("sandbox só simula: não grava custo, domínio ou DNS de produção", async t => {
  keys(t, { ...pork, PORKBUN_API_KEY: "pk1_sb_local" });
  const r = await seed("dominio-sandbox"), domain = `${r.slug}.xyz`;
  const requests = t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (url.includes("/checkDomain/")) return json({ status: "SUCCESS", response: { avail: "yes", price: "2", premium: "no" } });
    assert.equal(JSON.parse(opts.body).dryRun, true);
    return json({ status: "SUCCESS", domain, dryRun: true, wouldSucceed: true, cost: 200 });
  });
  assert.equal((await step(dominio, r.id)).output.sandbox, true);
  assert.equal((await getRun(r.id)).costsUsd.length, 0);
  assert.equal((await getProject(r.slug)).links.site, `https://${r.slug}.example.test`);
  assert.equal(requests.mock.callCount(), 2);
});

test("social conserva o kit antes do mint, permite retry de recusa e guarda ID confirmado", async t => {
  keys(t, xKeys);
  const r = await seed("social-teste");
  let allow = false;
  const send = t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(url, "https://api.x.com/2/tweets");
    const { text } = JSON.parse(opts.body);
    assert.match(text, new RegExp(mint));
    assert.doesNotMatch(text, /revogad|100% travad/);
    return allow ? json({ data: { id: "123", text } }, 201) : json({ title: "quota" }, 429);
  });
  assert.equal((await step(social, r.id)).output.publication, "kit");
  assert.equal(send.mock.callCount(), 0);
  await launched(r);
  assert.equal((await step(social, r.id)).output.publication, "recusada");
  allow = true;
  assert.equal((await step(social, r.id)).output.publication, "confirmada");
  assert.equal((await step(social, r.id)).output.xPostId, "123");
  assert.equal(send.mock.callCount(), 2);
});

test("manual e envio ambíguo não são confirmações da API; retry não duplica o post", async t => {
  const r = await seed("social-manual");
  await launched(r);
  assert.equal((await step(social, r.id)).output.publication, "manual");
  keys(t, xKeys);
  const send = t.mock.method(globalThis, "fetch", async () => { throw new Error("timeout"); });
  assert.equal((await step(social, r.id)).output.publication, "incerta");
  assert.equal((await step(social, r.id)).output.publication, "incerta");
  assert.equal((await step(social, r.id, { xPostId: "321" })).output.publication, "manual");
  assert.equal((await step(social, r.id)).output.xPostId, "321");
  assert.equal(send.mock.callCount(), 1);
});

test("RunView oferece os dois IDs para conciliação e o site encerrado preserva mint, recibo e histórico", async t => {
  const { RunView } = require("../src/components/RunView");
  const { createElement } = require("react");
  const r = await seed("runview-ciclo"); await launched(r);
  await patchStep(r.id,"dominio",{status:"falhou",output:{intent:{domain:"runview.xyz"}}});
  await patchStep(r.id,"social",{status:"pulado",output:{publication:"incerta"}});
  await updateProject(r.slug,{stage:"encerrado",tracking:true});
  t.mock.method(monitor,"readProjectMarket",async()=>({response:{market:{phase:"desconhecida",poolAddress:null}},chain:null}));
  const screen = renderToStaticMarkup(createElement(RunView,{id:r.id,initialRun:{...await getRun(r.id),projectStage:"encerrado"}}));
  assert.match(screen,/name="orderId"/); assert.match(screen,/name="xPostId"/);
  assert.match(screen,/Conciliar sem reenviar/); assert.doesNotMatch(screen,/Confirmar lançamento \(gasta SOL\)/);
  const publicSite=await html(r.slug); assert.match(publicSite,/Operação encerrada pela equipe/);
  assert.match(publicSite,new RegExp("solscan.io/tx/"+"4".repeat(88)));
  assert.match(publicSite,/Mint confirmado no lançamento/);
});
