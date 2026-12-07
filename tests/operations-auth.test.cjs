"use strict";
require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const auth = require("../src/lib/auth");
const { currentUser, apiSession } = require("../src/lib/session");
const { createUser, updateUser, deleteUser } = require("../src/lib/users");
const wallets = require("../src/app/api/wallets/route");
const { createWallet } = require("../src/lib/wallets/vault");
const runs = require("../src/app/api/runs/route");
const run = require("../src/app/api/runs/[id]/route");
const advance = require("../src/app/api/runs/[id]/advance/route");
const projects = require("../src/app/api/projects/route");
const project = require("../src/app/api/projects/[slug]/route");
const { NextRequest } = require("next/server");
const { proxy } = require("../src/proxy");

const request = (method = "GET", headers = {}, body) => new Request("https://atlas.test/api", {
  method, headers, body: body === undefined ? undefined : JSON.stringify(body),
});
const ctx = { params: Promise.resolve({ id: "inexistente", slug: "teste-operacao" }) };
const secret = () => crypto.randomBytes(32).toString("hex");

test("produção sem credenciais fecha proxy e handlers; leituras públicas continuam funcionando", async () => {
  process.env.NODE_ENV = "production";
  assert.equal(auth.authEnabled(), true);
  assert.equal(await apiSession(request()), null);
  assert.equal(proxy(new NextRequest("https://atlas.test/api/runs")).status, 401);
  assert.equal(proxy(new NextRequest("https://atlas.test/api/projects")).status, 200);
  for (const [fn, method] of [[runs.GET, "GET"], [runs.POST, "POST"], [run.GET, "GET"], [advance.POST, "POST"],
    [projects.POST, "POST"], [project.PATCH, "PATCH"], [wallets.GET, "GET"], [wallets.POST, "POST"]]) {
    assert.equal((await fn(request(method), ctx)).status, 401);
  }
  assert.equal((await projects.GET()).status, 200);
  assert.equal((await project.GET(request(), ctx)).status, 404);
  // Sem contexto HTTP o Next rejeita headers(); importa que NÃO retorne o admin local.
  await assert.rejects(() => currentUser(), /request|headers/i);
});

test("cofre e token de scripts não assinam cookies; mudar só a chave de sessão revoga cookies", () => {
  process.env.FAROL_SECRET = secret();
  process.env.FAROL_ADMIN_TOKEN = process.env.FAROL_SECRET;
  assert.equal(auth.tokenMatches(process.env.FAROL_SECRET), false);
  process.env.FAROL_ADMIN_TOKEN = secret();
  for (const collision of [undefined, process.env.FAROL_SECRET, process.env.FAROL_ADMIN_TOKEN]) {
    if (collision) process.env.FAROL_SESSION_SECRET = collision;
    else delete process.env.FAROL_SESSION_SECRET;
    assert.throws(() => auth.createSessionToken("u", "operador"), /SESSION_SECRET/);
  }
  process.env.FAROL_SESSION_SECRET = secret();
  const token = auth.createSessionToken("u", "operador");
  assert.equal(auth.readSessionToken(token).role, "operador");
  process.env.FAROL_SESSION_SECRET = secret();
  assert.equal(auth.readSessionToken(token), null);
});

test("operador ativo opera projetos/execuções, mas exportar exige papel atual de admin, segredo e auditoria", async () => {
  process.env.NODE_ENV = "production";
  process.env.FAROL_SESSION_SECRET = secret();
  process.env.FAROL_SECRET = secret();
  process.env.FAROL_ADMIN_TOKEN = secret();
  const vaultSecret = process.env.FAROL_SECRET;
  await createUser({ email: "seed@example.test", password: secret(), role: "admin" });
  const u = await createUser({ email: "user@example.test", password: secret(), role: "admin" });
  const cookie = { cookie: `${auth.COOKIE}=${auth.createSessionToken(u.id, "admin")}` };
  await updateUser(u.id, { role: "operador" });
  assert.equal((await runs.GET(request("GET", cookie))).status, 200);
  assert.equal((await run.GET(request("GET", cookie), ctx)).status, 404);
  assert.equal((await advance.POST(request("POST", cookie, {}), ctx)).status, 404);
  // Brief inválido: verifica admissão sem iniciar execução ou tocar em integrações.
  assert.equal((await runs.POST(request("POST", cookie, {}))).status, 400);
  assert.equal((await projects.POST(request("POST", cookie, { slug: "teste-operacao", name: "Teste", ticker: "TST" }))).status, 201);
  assert.equal((await project.PATCH(request("PATCH", cookie, { tagline: "Operação" }), ctx)).status, 200);
  assert.equal((await project.GET(request(), ctx)).status, 200);
  const { pubkey } = await createWallet({ slug: "teste-operacao", role: "operacao", label: "Teste sem saldo" });
  assert.equal((await wallets.GET(request("GET", cookie))).status, 200);
  const payload = { pubkey, secret: vaultSecret };
  assert.equal((await wallets.POST(request("POST", cookie, payload))).status, 403);
  assert.equal(proxy(new NextRequest("https://atlas.test/api/wallets", { method: "POST", headers: cookie })).status, 403);
  await deleteUser(u.id);
  assert.equal((await wallets.GET(request("GET", cookie))).status, 401);
  const admin = { "x-farol-token": process.env.FAROL_ADMIN_TOKEN };
  assert.equal((await wallets.POST(request("POST", admin, { pubkey, secret: secret() }))).status, 403);
  const ok = await wallets.POST(request("POST", admin, payload));
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get("cache-control"), /no-store/);
  const body = await ok.json();
  assert.ok(typeof body.secretKey === "string" && body.secretKey.length > 32);
  const audit = path.join(process.env.FAROL_DATA_DIR, "wallet-exports.jsonl");
  const log = await fs.readFile(audit, "utf8");
  assert.ok(![vaultSecret, body.secretKey, process.env.FAROL_ADMIN_TOKEN].some(v => log.includes(v)));
  const rows = log.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(x => x.result), ["negada", "autorizada"]);
  assert.ok(rows.every(x => x.actor === "script" && x.pubkey === pubkey && x.at));
  await fs.rename(audit, `${audit}.saved`);
  await fs.mkdir(audit);
  const blocked = await wallets.POST(request("POST", admin, payload));
  assert.equal(blocked.status, 503);
  assert.equal(Object.hasOwn(await blocked.json(), "secretKey"), false);
});

test("avanço sem corpo preservado; JSON inválido e execução falha não viram sucesso", async t => {
  process.env.FAROL_ADMIN_TOKEN = secret();
  const headers = { "x-farol-token": process.env.FAROL_ADMIN_TOKEN };
  t.mock.method(require("../src/lib/launcher/store"), "getRun", async () => ({ status: "espera" }));
  const launch = t.mock.method(require("../src/lib/launcher/runner"), "advance", async () => ({ status: "falhou" }));
  const invalid = new Request("https://atlas.test/api", { method:"POST", headers, body:"{" });
  assert.equal((await advance.POST(invalid, ctx)).status, 400);
  assert.equal(launch.mock.callCount(), 0);
  const failed = await advance.POST(request("POST", headers), ctx);
  assert.equal(failed.status, 409);
  assert.equal((await failed.json()).ok, false);
  assert.equal(launch.mock.callCount(), 1);
});
