"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");

test("cada processo usa dados e HOME temporários; segredos herdados não chegam ao TypeScript", () => {
  const child = spawnSync(process.execPath, ["--require", require.resolve("../register.cjs"), "-e", `
    const { DATA_DIR, env } = require("@/lib/env");
    console.log(JSON.stringify([DATA_DIR, process.env.HOME, env("FAROL_SECRET"), env("OTHER_API_KEY")]));
  `], {
    env: { ...process.env, FAROL_SECRET: "sentinela", OTHER_API_KEY: "sentinela", FAROL_DATA_DIR: process.cwd() },
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  const [data, home, secret, apiKey] = JSON.parse(child.stdout);
  assert.notEqual(data, require("@/lib/env").DATA_DIR);
  assert.notEqual(data, process.cwd());
  assert.equal(path.dirname(data), path.dirname(home));
  assert.equal(secret, null);
  assert.equal(apiKey, null);
  assert.equal(fs.existsSync(path.dirname(data)), false);
});

test("fetch aceita um servidor de teste local, mas não abre conexões externas HTTP ou HTTPS", async (t) => {
  const server = http.createServer((_req, res) => res.end("local"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}`);
  assert.equal(await response.text(), "local");
  for (const protocol of ["http", "https"]) {
    await assert.rejects(fetch(`${protocol}://example.invalid`, { signal: AbortSignal.timeout(2000) }),
      (error) => error.cause?.code === "ERR_TEST_NETWORK");
  }
});
