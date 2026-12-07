"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const bs58 = require("bs58").default;
const { invalidate } = require("../src/lib/cache.ts");
const { diagnosticSchema } = require("../src/lib/readiness.ts");
const { WSOL } = require("../src/lib/adapters/dexscreener.ts");

const MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const pairAddress = bs58.encode(Buffer.alloc(32, 7));
const quote = bs58.encode(Buffer.alloc(32, 8));
const pair = {
  chainId: "solana", pairAddress, dexId: "meteora",
  baseToken: { address: WSOL, symbol: "SOL" }, quoteToken: { address: quote, symbol: "OUT" },
};

function install(t, { genesis = MAINNET, slot = 100, pairs = [pair] } = {}) {
  invalidate("rpc:");
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(String(url).includes("api-key"), false);
    if (opts?.method === "POST") {
      const body = JSON.parse(opts.body);
      if (body.method === "getGenesisHash") return Response.json({ result: genesis });
      if (body.method === "getSlot") return Response.json({ result: slot });
    }
    if (String(url).includes("token-pairs")) return Response.json(pairs);
    throw new Error(`consulta inesperada: ${url}`);
  });
}

function env(values) {
  for (const [name, value] of Object.entries(values)) {
    if (value == null) delete process.env[name];
    else process.env[name] = value;
  }
}

async function diagnostic() {
  const { GET } = require("../src/app/api/health/route.ts");
  const res = await GET(new Request("http://127.0.0.1/api/health"));
  const body = diagnosticSchema.parse(await res.json());
  return { status: res.status, body };
}

test("liveness não consulta a rede e não declara escrita pronta", async () => {
  const { GET } = require("../src/app/api/health/route.ts");
  let called = false;
  const original = globalThis.fetch;
  globalThis.fetch = () => { called = true; throw new Error("rede"); };
  try {
    const res = await GET(new Request("http://127.0.0.1/api/health?quick=1"));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.mode, "quick");
    assert.equal(called, false);
    assert.equal(JSON.stringify(body).includes("api-key"), false);
  } finally {
    globalThis.fetch = original;
  }
});

test("leituras comprovadas não transformam pré-requisitos em prova de escrita", async t => {
  install(t);
  env({
    FAROL_LAUNCH_ENABLED: "sim", FAROL_CLAIM_ENABLED: "0",
    FAROL_SECRET: "cofre-de-teste-16", FAROL_SESSION_SECRET: "sessao-independente",
    FAROL_PUBLIC_URL: "https://atlas.example",
  });
  const { status, body } = await diagnostic();
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.capabilities.launch.status, "pré-requisitos básicos presentes");
  assert.equal(body.capabilities.launch.writeTested, false);
  assert.equal(body.capabilities.claim.status, "desligada");
  assert.equal(body.checks.find(c => c.id === "porkbun").status, "não configurada");
  assert.equal(body.checks.find(c => c.id === "x-api").status, "não configurada");
  assert.match(body.checks.find(c => c.id === "solana-rpc").detail, /mainnet-beta/);
});

test("resgate pode estar habilitado sem emissão e uma URL local bloqueia só a emissão", async t => {
  install(t);
  env({
    FAROL_LAUNCH_ENABLED: "1", FAROL_CLAIM_ENABLED: "true",
    FAROL_SECRET: "cofre-de-teste-16", FAROL_SESSION_SECRET: "sessao-independente",
    FAROL_PUBLIC_URL: "http://localhost:3000",
  });
  const blocked = await diagnostic();
  assert.equal(blocked.body.capabilities.launch.status, "bloqueada");
  assert.match(blocked.body.capabilities.launch.missing.join(" "), /HTTPS/);
  assert.equal(blocked.body.capabilities.claim.status, "pré-requisitos básicos presentes");

  env({ FAROL_PUBLIC_URL: "https://atlas.example" });
  install(t, { genesis: "devnet" });
  const failed = await diagnostic();
  assert.equal(failed.status, 503);
  assert.equal(failed.body.ok, false);
  assert.equal(failed.body.capabilities.launch.status, "bloqueada");
  assert.equal(failed.body.capabilities.claim.status, "bloqueada");
  assert.equal(failed.body.checks.find(c => c.id === "solana-rpc").detail.includes("devnet"), false);
});
