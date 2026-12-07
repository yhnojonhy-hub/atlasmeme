"use strict";
require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Keypair, SystemProgram, Transaction } = require("@solana/web3.js");
const spl = require("@solana/spl-token");
const sdk = require("@meteora-ag/dynamic-bonding-curve-sdk");
const bs58 = require("bs58").default;
const { executeLaunch, LaunchConsent } = require("@/lib/launcher/launch-chain");
const { LaunchConflict, LaunchRejected, LaunchPending, openLaunchJournal, launchKeys } = require("@/lib/launcher/launch-journal");
const { buildLaunchConfig } = require("@/lib/adapters/meteora");
const { BriefSchema } = require("@/lib/launcher/types");

function fixture(t) {
  const creator = Keypair.generate(), treasury = Keypair.generate();
  const brief = BriefSchema.parse({ name: "Teste retry", ticker: "TST", theme: "Ensaio" });
  const args = { creator, treasury, name: brief.name, symbol: brief.ticker, uri: "https://atlas.example/meta", params: buildLaunchConfig(brief) };
  const opts = { namespace: `project:${creator.publicKey}`, runId: "test" };
  const meta = { name: brief.name, symbol: brief.ticker, image: "https://atlas.example/image" };
  const results = { slot: 1, height: 1, status: null, sends: [], error: null, genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", accept: false, outcome: null, meta };
  t.mock.method(globalThis, "fetch", async () => Response.json(results.meta));
  const account = (owner, data, executable = false) => ({ owner, data, executable, lamports: 100_000_000 });
  const mint = Buffer.alloc(spl.MINT_SIZE); mint[44] = 9; mint[45] = 1;
  const accounts = new Map([
    [String(spl.NATIVE_MINT), account(spl.TOKEN_PROGRAM_ID, mint)],
    [String(creator.publicKey), account(SystemProgram.programId, Buffer.alloc(0))],
    ...[sdk.DYNAMIC_BONDING_CURVE_PROGRAM_ID, sdk.METAPLEX_PROGRAM_ID, spl.TOKEN_PROGRAM_ID]
      .map(k => [String(k), account(SystemProgram.programId, Buffer.alloc(0), true)]),
  ]);
  const conn = {
    commitment: "finalized",
    async getGenesisHash() { return results.genesis; },
    async getEpochInfo() { return { epoch: 1, absoluteSlot: results.slot, blockHeight: results.height }; },
    async getAccountInfo(k) { return accounts.get(String(k)) ?? null; },
    async getAccountInfoAndContext(k) { return { context: { slot: results.slot }, value: await this.getAccountInfo(k) }; },
    async getMultipleAccountsInfo(ks) { return Promise.all(ks.map(k => this.getAccountInfo(k))); },
    async getMultipleAccountsInfoAndContext(ks, config) { assert.equal(config.minContextSlot, results.slot); return { value: await this.getMultipleAccountsInfo(ks) }; },
    async getFeeForMessage() { return { value: 10000 }; },
    async getMinimumBalanceForRentExemption(bytes) { return (bytes + 128) * 6960; },
    async getLatestBlockhash() { return { blockhash: String(Keypair.generate().publicKey), lastValidBlockHeight: results.height + 150 }; },
    async simulateTransaction(tx) { assert.ok(tx.signatures.every(sig => sig.every(n => n === 0))); return { value: { err: results.error } }; },
    async sendRawTransaction(wire) {
      const tx = Transaction.from(wire), sig = bs58.encode(tx.signature);
      assert.equal((await openLaunchJournal(opts.namespace)).current.config.signature, sig);
      assert.ok(tx.verifySignatures()); results.sends.push(sig);
      if (!results.accept) throw Error("timeout");
      return sig;
    },
    async confirmTransaction() { return { value: { err: results.outcome } }; },
    async getSignatureStatuses(sigs, config) {
      assert.deepEqual(config, { searchTransactionHistory: true });
      assert.deepEqual(sigs, results.sends.slice(-1));
      return { context: { slot: results.slot }, value: [results.status] };
    },
  };
  return {
    args, opts, results, accounts, run: overrides => executeLaunch(conn, args, { ...opts, ...overrides }),
    read: async () => (await openLaunchJournal(opts.namespace)).current
  };
}

test("timeout sem conta visível não reenfileira enquanto vivo; expirado e ausente conserva as chaves", async t => {
  const f = fixture(t);
  await assert.rejects(f.run(), LaunchPending);
  const first = await f.read();
  assert.equal(first.config.state, "pending"); assert.equal(first.config.signature, f.results.sends[0]);
  await assert.rejects(f.run(), /ainda ambígua/); assert.equal(f.results.sends.length, 1);
  f.results.height = 152; f.results.slot = 220;
  f.results.status = { confirmationStatus: "confirmed", err: null };
  await assert.rejects(f.run(), LaunchPending); assert.equal(f.results.sends.length, 1);
  f.results.status = null;
  await assert.rejects(f.run(), LaunchPending);
  const second = await f.read();
  assert.equal(second.configAddress, first.configAddress); assert.equal(second.mint, first.mint);
  assert.notEqual(second.config.signature, first.config.signature); assert.equal(f.results.sends.length, 2);
  f.results.genesis = "outra";
  await assert.rejects(f.run(), LaunchConflict); assert.equal(f.results.sends.length, 2);
});

test("falha definitiva do bloco, inclusive a descoberta após restart, não vira timeout", async t => {
  const f = fixture(t); f.results.accept = true; f.results.outcome = { InstructionError: [0, "InvalidArgument"] };
  await assert.rejects(f.run(), LaunchRejected);
  assert.equal((await f.read()).config.state, "failed");
  f.results.accept = false;
  await assert.rejects(f.run(), LaunchPending);
  f.results.status = { confirmationStatus: "finalized", err: f.results.outcome };
  await assert.rejects(f.run(), LaunchRejected); assert.equal(f.results.sends.length, 2);
  assert.equal((await f.read()).config.state, "failed");
});

test("pré-condições, HTTPS servido, consentimento e simulação impedem até o primeiro envio", async t => {
  const f = fixture(t);
  const mainnet = f.results.genesis;
  f.results.genesis = "devnet";
  await assert.rejects(f.run(), LaunchConflict);
  assert.equal(await f.read(), null);
  f.results.genesis = mainnet;
  await assert.rejects(f.run({ authorized: false }), LaunchConsent);
  f.results.meta = { ...f.results.meta, symbol: "DIVERGE" };
  await assert.rejects(f.run(), /metadados HTTPS/);
  f.results.meta.symbol = f.args.symbol;
  f.results.error = { InstructionError: [0, "InvalidArgument"] };
  await assert.rejects(f.run(), LaunchRejected);
  f.accounts.delete(String(sdk.METAPLEX_PROGRAM_ID));
  await assert.rejects(f.run(), /programas executáveis/);
  const keys = launchKeys(f.args.creator, f.opts.namespace);
  f.accounts.set(String(keys.baseMint.publicKey), f.accounts.get(String(spl.NATIVE_MINT)));
  await assert.rejects(f.run(), LaunchConflict);
  assert.equal(await f.read(), null); assert.equal(f.results.sends.length, 0);
});
