"use strict";

const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const test = require("node:test");
const { Connection } = require("@solana/web3.js");
const { CpAmm } = require("@meteora-ag/cp-amm-sdk");
const { DynamicBondingCurveClient } = require("@meteora-ag/dynamic-bonding-curve-sdk");

test("SDKs Meteora compartilham web3.js 1.x; o cliente RPC aceita chamadas simples e em lote", async () => {
  const methods = [];
  const connection = new Connection("http://127.0.0.1:8899", {
    commitment: "confirmed",
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body);
      function reply({ jsonrpc, id, method }) {
        methods.push(method);
        assert.equal(jsonrpc, "2.0");
        assert.equal(typeof id, "string");
        return { jsonrpc, id, result: method === "getSlot" ? 42 : null };
      }
      return Response.json(Array.isArray(request) ? request.map(reply) : reply(request));
    },
  });
  assert.ok(new CpAmm(connection));
  assert.ok(new DynamicBondingCurveClient(connection, "confirmed"));
  assert.equal(await connection.getSlot(), 42);
  assert.deepEqual(await connection.getParsedTransactions(["a", "b"]), [null, null]);
  assert.deepEqual(methods, ["getSlot", "getTransaction", "getTransaction"]);
});

test("Anchor continua lendo Anchor.toml de um Buffer com o parser corrigido", () => {
  const fromSdk = createRequire(require.resolve("@meteora-ag/dynamic-bonding-curve-sdk"));
  const fromAnchor = createRequire(fromSdk.resolve("@coral-xyz/anchor"));
  const { parse } = fromAnchor("toml");
  assert.equal(parse(Buffer.from('[provider]\ncluster = "localnet"\n')).provider.cluster, "localnet");
});
