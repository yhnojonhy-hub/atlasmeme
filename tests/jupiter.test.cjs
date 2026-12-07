"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const bs58 = require("bs58").default;
const { WSOL } = require("../src/lib/adapters/dexscreener.ts");
const { readJupiter } = require("../src/lib/adapters/jupiter.ts");

const mint = bs58.encode(Buffer.alloc(32, 9));
const hop = bs58.encode(Buffer.alloc(32, 10));

function payload(overrides = {}) {
  return {
    inputMint: WSOL, outputMint: mint, inAmount: "10000000", outAmount: "42",
    swapMode: "ExactIn", transaction: null, routePlan: [
      { swapInfo: { inputMint: WSOL, outputMint: hop, inAmount: "10000000", outAmount: "7" } },
      { swapInfo: { inputMint: hop, outputMint: mint, inAmount: "7", outAmount: "42" } },
    ],
    ...overrides,
  };
}

test("Jupiter separa indexação, selo e cotação sem aceitar ordem assinável", async t => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const target = new URL(url);
    seen.push(target.pathname);
    assert.equal(opts.headers["x-api-key"], "chave-somente-servidor");
    if (target.pathname.endsWith("/search")) {
      return Response.json([{ id: mint, isVerified: false, decimals: 9 }, { id: hop, isVerified: true, decimals: 6 }]);
    }
    return Response.json(payload());
  });
  const first = await readJupiter(mint, "chave-somente-servidor");
  assert.equal(first.token.ok && first.token.data.indexed, true);
  assert.equal(first.token.data.verified, false);
  assert.equal(first.quote.ok && first.quote.data.status, "cotada");
  assert.equal(first.quote.data.steps, 2);
  assert.equal(JSON.stringify(first).includes("chave-somente-servidor"), false);

  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("/search")) return Response.json([{ id: hop, decimals: 9 }]);
    return Response.json(payload({ transaction: "ordem-nao-assinada" }));
  });
  const second = await readJupiter(mint);
  assert.equal(second.token.ok && second.token.data.indexed, false);
  assert.equal(second.quote.ok, false);
  assert.match(second.quote.error, /SOL → mint/);

  const same = await readJupiter(WSOL);
  assert.equal(same.quote, null);
  assert.deepEqual(seen, ["/tokens/v2/search", "/swap/v2/order"]);
});

test("a rota recusa mint inválido e não repassa cabeçalho do cliente", async t => {
  t.mock.method(globalThis, "fetch", async (_url, opts) => {
    assert.equal(opts.headers["x-api-key"], undefined);
    return new Response("indisponivel", { status: 401 });
  });
  const { GET } = require("../src/app/api/market/[mint]/jupiter/route.ts");
  const bad = await GET(new Request("http://127.0.0.1", { headers: { "x-api-key": "vazada" } }), { params: Promise.resolve({ mint: "abc" }) });
  assert.equal(bad.status, 400);
  const other = bs58.encode(Buffer.alloc(32, 11));
  const res = await GET(new Request("http://127.0.0.1"), { params: Promise.resolve({ mint: other }) });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.token.ok, false);
  assert.match(body.token.error, /HTTP 401/);
  assert.equal(JSON.stringify(body).includes("vazada"), false);
});
