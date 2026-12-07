"use strict";
require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Connection, PublicKey, Keypair, Transaction, TransactionInstruction } = require("@solana/web3.js");
const spl = require("@solana/spl-token");
const dbc = require("@meteora-ag/dynamic-bonding-curve-sdk");
const { sendClaimLeg, resolveClaimIntent } = require("../src/lib/adapters/meteora-claim-receipt.ts");

// Prepara uma intenção válida no sandbox e interrompe antes do primeiro envio.
async function signedFixture() {
  const payer = Keypair.generate(), mint = Keypair.generate().publicKey, pool = Keypair.generate().publicKey;
  const vault = dbc.deriveDbcTokenVaultAddress(pool, spl.NATIVE_MINT), quote = Keypair.generate().publicKey;
  const idl = dbc.DynamicBondingCurveIdl.instructions.find(i => i.name === "claim_creator_trading_fee");
  const baseAta = spl.getAssociatedTokenAddressSync(mint, payer.publicKey);
  const fields = { pool, token_a_account: baseAta, token_b_account: quote, quote_vault: vault, base_mint: mint,
    quote_mint: spl.NATIVE_MINT, creator: payer.publicKey, token_base_program: spl.TOKEN_PROGRAM_ID, token_quote_program: spl.TOKEN_PROGRAM_ID };
  const draft = new Transaction().add(new TransactionInstruction({ programId: dbc.DYNAMIC_BONDING_CURVE_PROGRAM_ID,
    keys: idl.accounts.map(a => ({ pubkey: fields[a.name] ?? (a.address ? new PublicKey(a.address) : Keypair.generate().publicKey),
      isSigner: !!a.signer, isWritable: !!a.writable })),
    data: Buffer.concat([Buffer.from(idl.discriminator), Buffer.alloc(16)]) }));
  let recorded;
  const c = { async getMinimumBalanceForRentExemption() { return 2039280; },
    async getLatestBlockhash() { return { blockhash: String(Keypair.generate().publicKey), lastValidBlockHeight: 75 }; } };
  const leg = { mint: String(mint), pool: String(pool), role: "creator", source: "dbc", recipient: String(payer.publicKey), quoteVault: String(vault) };
  await assert.rejects(() => sendClaimLeg(c, leg, payer, draft, { beforeSend(i) { recorded = i; throw Error("interrompido"); } }), /interrompido/);
  return recorded;
}

// Teste de transporte/contabilidade, não substitui o ensaio BPF em chain-graduation.
test("intenção assinada não permite trocar pool/beneficiário; RPC ausente/expirado não liquida caixa", async () => {
  const recorded = await signedFixture(), { mint, quoteVault: vault } = recorded;
  let height = 50, writes = 0, record = null, status = null;
  const c = {
    async getTransaction() { return record; }, async getSignatureStatuses() { return { value: [status] }; },
    async getBlockHeight() { return height; }, async sendRawTransaction(bytes) {
      writes++; assert.equal(bytes.toString("base64"), recorded.signedTransaction); return recorded.signature;
    } };
  assert.equal(writes, 0);
  await assert.rejects(() => resolveClaimIntent(c, { ...recorded, pool: String(mint) }, true), /diverge/);
  await assert.rejects(() => resolveClaimIntent(c, { ...recorded, recipient: String(mint) }, true), /assinatura inválida/);
  assert.deepEqual(await resolveClaimIntent(c, recorded), { status: "pending" });
  assert.equal(writes, 0);
  assert.deepEqual(await resolveClaimIntent(c, recorded, true), { status: "pending" }); assert.equal(writes, 1);
  status = { confirmationStatus: "confirmed", err: null };
  assert.deepEqual(await resolveClaimIntent(c, recorded, true), { status: "pending" }); assert.equal(writes, 1);
  status = null; height = 76;
  assert.deepEqual(await resolveClaimIntent(c, recorded, true), { status: "expired-unseen" }); assert.equal(writes, 1);
  const tx = Transaction.from(Buffer.from(recorded.signedTransaction, "base64")), msg = tx.compileMessage();
  const keys = msg.accountKeys.map(String), vi = keys.indexOf(String(vault));
  const token = n => [{ accountIndex: vi, mint: String(spl.NATIVE_MINT), uiTokenAmount: { amount: String(n), decimals: 9 } }];
  const pre = keys.map(() => 0), post = [...pre]; pre[0] = 50_000; post[0] = 60_001;
  record = { slot: 42, transaction: { signatures: [recorded.signature], message: msg }, meta: {
    err: null, fee: 10000, preTokenBalances: token(20_000), postTokenBalances: token(0), preBalances: pre, postBalances: post } };
  await assert.rejects(() => resolveClaimIntent(c, recorded), /não concilia/); // 1 lamport indevido
  post[0] = 60_000;
  const confirmed = await resolveClaimIntent(c, recorded);
  assert.equal(confirmed.status, "confirmed"); assert.equal(confirmed.receipt.receivedLamports, "20000");
  assert.equal(confirmed.receipt.walletDeltaLamports, "10000");
  record.meta.err = { InstructionError: [3, "Custom"] };
  assert.equal((await resolveClaimIntent(c, recorded)).status, "failed");
  assert.equal(writes, 1);
});

test("POST administrativo concilia só a assinatura pendente durante o stop, sem cofre, assinatura nem envio", async t => {
  const { POST } = require("../src/app/api/projects/[slug]/claim/route");
  const { createProject } = require("../src/lib/projects/store");
  const { createRun, patchStep } = require("../src/lib/launcher/store");
  const { getTrack, startTrack, saveClaim } = require("../src/lib/tracker/store");
  const { resolveLedgerClaim } = require("../src/lib/ledger-chain");
  const vault = require("../src/lib/wallets/vault"), adapter = require("../src/lib/adapters/meteora");
  const i = await signedFixture(), slug = "claim-stop", name = "Consulta isolada", ticker = "LOCAL";
  const run = await createRun({ slug, name, ticker, theme: "Projeto de teste" });
  const config = String(Keypair.generate().publicKey), launchSig = require("bs58").default.encode(Buffer.alloc(64, 21));
  await createProject({ slug, name, ticker, stage: "encerrado", mint: i.mint, runId: run.id,
    launch: { venue: "meteora-dbc", poolAddress: i.pool, configAddress: config, txSignature: launchSig } });
  await patchStep(run.id, "lancamento", { status: "concluido", output: { mint: i.mint, poolAddress: i.pool, configAddress: config, signatures: { pool: launchSig } } });
  await startTrack(slug, i.mint);
  await saveClaim(slug, { signature: i.signature, wallet: i.recipient, role: i.role, phase: i.source, pool: i.pool,
    lastValidBlockHeight: i.lastValidBlockHeight, intent: i }, null);

  const blocked = [];
  for (const [obj, method] of [[vault, "loadKeypair"], [vault, "listWallets"], [adapter, "launchOnDbc"], [adapter, "claimDbcFees"],
    [Transaction.prototype, "sign"], [Transaction.prototype, "partialSign"], [Connection.prototype, "sendTransaction"],
    [Connection.prototype, "sendRawTransaction"], [require("../src/lib/adapters/dexscreener"), "getSolUsd"]]) {
    blocked.push(t.mock.method(obj, method, () => assert.fail(method)));
  }
  const c = new Connection("http://127.0.0.1:8899");
  t.mock.method(require("@solana/web3.js"), "Connection", function () { return c; });
  let tx = null;
  const lookup = t.mock.method(Connection.prototype, "getTransaction", async sig => { assert.equal(sig, i.signature); return tx; });
  t.mock.method(Connection.prototype, "getSignatureStatuses", async (sigs, opts) => {
    assert.deepEqual(sigs, [i.signature]); assert.ok(opts.searchTransactionHistory); return { value: [null] };
  });
  t.mock.method(c, "getBlockHeight", async () => i.lastValidBlockHeight - 1); // ainda poderia retransmitir
  process.env.FAROL_ADMIN_TOKEN = "admin-ficticio-claim";
  process.env.FAROL_CLAIM_ENABLED = "0";
  t.after(() => { delete process.env.FAROL_ADMIN_TOKEN; delete process.env.FAROL_CLAIM_ENABLED; process.env.FAROL_LAUNCH_ENABLED = "0"; });
  const post = (query, admin = true) => POST(new Request(`https://atlas.test/api/projects/${slug}/claim${query}`,
    { method: "POST", headers: admin ? { "x-farol-token": process.env.FAROL_ADMIN_TOKEN } : {} }), { params: Promise.resolve({ slug }) });
  assert.equal((await post("?reconcile=1", false)).status, 403);
  assert.equal((await post("")).status, 403);
  process.env.FAROL_LAUNCH_ENABLED = "1"; // override explícito de claim desligado prevalece
  assert.equal((await post("")).status, 403);
  process.env.FAROL_LAUNCH_ENABLED = "0";
  assert.equal(lookup.mock.callCount(), 0);

  for (const enabled of ["0", "1"]) {
    process.env.FAROL_CLAIM_ENABLED = enabled;
    const res = await post("?reconcile=1"), body = await res.json();
    assert.equal(res.status, 202); assert.equal(body.pending, 1); assert.equal(body.reconciled, true);
    assert.deepEqual(body.receipts.map(r => r.signature), [i.signature]);
    assert.equal(JSON.stringify(body).includes(i.signedTransaction), false);
  }
  process.env.FAROL_CLAIM_ENABLED = "0";
  // Mesmo um caller interno que peça retry não pode transmitir com o envio desligado.
  assert.equal((await resolveLedgerClaim(i, true)).status, "pending");
  assert.equal(lookup.mock.callCount(), 3);

  const msg = Transaction.from(Buffer.from(i.signedTransaction, "base64")).compileMessage();
  const pre = msg.accountKeys.map(() => 0), postBalances = [...pre]; pre[0] = 50_000; postBalances[0] = 60_000;
  const tokens = amount => [{ accountIndex: msg.accountKeys.map(String).indexOf(i.quoteVault), mint: String(spl.NATIVE_MINT), uiTokenAmount: { amount, decimals: 9 } }];
  tx = { slot: 42, transaction: { signatures: [i.signature], message: msg }, meta: { err: null, fee: 10000,
    preBalances: pre, postBalances, preTokenBalances: tokens("20000"), postTokenBalances: tokens("0") } };
  const settled = await post("?reconcile=1");
  assert.equal(settled.status, 200); assert.equal((await settled.json()).receivedLamports, "20000");
  const again = await post("?reconcile=1");
  assert.equal(again.status, 200); assert.deepEqual((await again.json()).receipts, []);
  const rows = (await getTrack(slug)).claimLedger;
  assert.equal(rows.length, 1); assert.equal(rows[0].status, "confirmed"); assert.equal(rows[0].solUsd, null);
  assert.equal(lookup.mock.callCount(), 4);
  for (const fn of blocked) assert.equal(fn.mock.callCount(), 0);
});
