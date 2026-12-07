"use strict";
require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { readFileSync } = require("node:fs");
const openLedger = require("./fixtures/litesvm/client.cjs");
const w = require("@solana/web3.js"), spl = require("@solana/spl-token");
const dbc = require("@meteora-ag/dynamic-bonding-curve-sdk"), damm = require("@meteora-ag/cp-amm-sdk");
const BN = require("bn.js"), bs58 = require("bs58").default;
const atlas = require("../src/lib/adapters/meteora.ts");

// getTransaction abaixo materializa a meta a partir dos saldos reais ANTES e DEPOIS da execução.
function bank(t) {
  const call = openLedger(t), txns = new Map(), intents = new Map();
  let ctx, sent = 0;
  const decode = a => a && ({ ...a, data: Buffer.from(a.data, "base64"), owner: new w.PublicKey(a.owner) });
  const conn = {
    commitment: "confirmed",
    async getLatestBlockhash() { return { blockhash: await call("hash"), lastValidBlockHeight: 150 }; },
    async getAccountInfo(k) { return decode(await call("account", String(k))); },
    async getAccountInfoAndContext(k) { return { context: { slot: ctx.slot }, value: await this.getAccountInfo(k) }; },
    async getMultipleAccountsInfo(keys) { return Promise.all(keys.map(k => this.getAccountInfo(k))); },
    async getMultipleAccountsInfoAndContext(keys) { return { context: { slot: ctx.slot }, value: await this.getMultipleAccountsInfo(keys) }; },
    async getProgramAccounts(pid, opts = {}) {
      return (await call("owned", String(pid))).map(([k, a]) => ({ pubkey: new w.PublicKey(k), account: decode(a) }))
        .filter(({ account: { data } }) => (opts.filters || []).every(f => {
          if ("dataSize" in f) return data.length === f.dataSize;
          const b = Buffer.from(bs58.decode(f.memcmp.bytes)); return data.subarray(f.memcmp.offset, f.memcmp.offset + b.length).equals(b);
        }));
    },
    async getTokenLargestAccounts(mint) {
      const accounts = await this.getProgramAccounts(spl.TOKEN_2022_PROGRAM_ID, { filters: [{ memcmp: { offset: 0, bytes: String(mint) } }] });
      return { context: { slot: ctx.slot }, value: accounts.map(({ pubkey, account }) => ({
        address: pubkey, amount: String(spl.unpackAccount(pubkey, account, spl.TOKEN_2022_PROGRAM_ID).amount),
      })) };
    },
    async getMinimumBalanceForRentExemption(size) { assert.equal(size, spl.ACCOUNT_SIZE); return 2039280; },
    async getSlot() { return ctx.slot; }, async getBlockTime() { return ctx.clock; }, async getEpochInfo() { return { epoch: ctx.epoch }; },
    async getBlockHeight() { return 10; },
    async getTransaction(sig) { return txns.get(sig) ?? null; },
    async getSignatureStatuses(sigs) { return { value: sigs.map(sig => txns.has(sig) ? { err: null, confirmationStatus: "confirmed" } : null) }; },
    async confirmTransaction({ signature }) { assert.ok(txns.has(signature)); return { value: { err: null } }; },
    async sendRawTransaction(wire) {
      const tx = w.Transaction.from(wire), sig = bs58.encode(tx.signature);
      assert.equal(intents.get(sig)?.signedTransaction, wire.toString("base64"), "intenção precisa preceder a transmissão");
      if (txns.has(sig)) return sig;
      const msg = tx.compileMessage(), keys = msg.accountKeys, pre = await this.getMultipleAccountsInfo(keys);
      const ret = await call("process", wire.toString("base64"));
      assert.equal(ret.ok, true, [ret.error, ...ret.logs].join("\n")); sent++;
      const post = await this.getMultipleAccountsInfo(keys);
      const tokens = accounts => accounts.flatMap((a, i) => {
        if (!a?.owner.equals(spl.TOKEN_PROGRAM_ID) || a.data.length !== spl.ACCOUNT_SIZE) return [];
        const token = spl.unpackAccount(keys[i], a);
        return [{ accountIndex: i, mint: String(token.mint), uiTokenAmount: { amount: String(token.amount), decimals: token.mint.equals(spl.NATIVE_MINT) ? 9 : 6 } }];
      });
      txns.set(sig, { slot: ctx.slot, transaction: { signatures: tx.signatures.map(s => bs58.encode(s.signature)), message: msg },
        meta: { err: null, fee: ret.fee, preBalances: pre.map(a => a?.lamports ?? 0), postBalances: post.map(a => a?.lamports ?? 0),
          preTokenBalances: tokens(pre), postTokenBalances: tokens(post) } });
      return sig;
    },
  };
  return { conn, intents, txns, get sent() { return sent; },
    async init(roles) { ctx = await call("genesis", Object.fromEntries(Object.entries(roles).map(([k, s]) => [k, String(s.publicKey)]))); assert.ok(ctx.sigverify); },
    async exec(tx, signers) {
      tx.feePayer = signers[0].publicKey; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash; tx.sign(...signers);
      const ret = await call("process", tx.serialize().toString("base64"));
      assert.equal(ret.ok, true, [ret.error, ...ret.logs].join("\n")); return ret;
    } };
}

test("LiteSVM: curva completa, migração externa, NFT/lock reais, fees DBC e LP, reconciliação após interrupção", {
  timeout: 90000,
}, async t => {
  const b = bank(t), c = b.conn;
  const roles = Object.fromEntries(["creator", "treasury", "trader", "keeper"].map(k => [k, w.Keypair.generate()]));
  const { creator, treasury, trader, keeper } = roles;
  await b.init(roles);
  const config = w.Keypair.generate(), base = w.Keypair.generate(), mint = String(base.publicKey);
  const d = new dbc.DynamicBondingCurveClient(c, "confirmed"), cp = new damm.CpAmm(c);
  const params = atlas.buildLaunchConfig({ tradingFeeBps: 200, creatorSharePct: 50, initialMarketCapSol: 30,
    migrationMarketCapSol: 400, teamAllocationPct: 0, teamVestingMonths: 0 });
  await b.exec(await d.partner.createConfig2({ ...params, config: config.publicKey, feeClaimer: treasury.publicKey,
    leftoverReceiver: treasury.publicKey, quoteMint: spl.NATIVE_MINT, payer: creator.publicKey }), [creator, config]);
  await b.exec(await d.creator.createPool({ config: config.publicKey, baseMint: base.publicKey, payer: creator.publicKey,
    poolCreator: creator.publicKey, name: "Controle local", symbol: "LOCAL", uri: "https://example.invalid/local.json" }), [creator, base]);
  const pool = dbc.deriveDbcPoolAddress(spl.NATIVE_MINT, base.publicKey, config.publicKey);
  const binding = { expectedPool: String(pool), expectedConfig: String(config.publicKey) };
  const status = () => atlas.poolStatus(mint, c, binding);
  const market = state => require("../src/lib/tracker/monitor").selectMarket(mint, {ok:true,data:[]},
    {venue:"meteora-dbc",poolAddress:binding.expectedPool,configAddress:binding.expectedConfig}, state, new Date().toISOString()).market;
  const curve = await atlas.poolStatus(mint, Object.assign(Object.create(c), {getProgramAccounts() { throw Error("Não descobrir por mint quando existir registro."); }}), binding);
  assert.equal(curve.phase, "curve");
  assert.equal(market(curve).phase, "dbc");
  assert.equal(market(curve).dbcSlot, await c.getSlot());
  // Somente neste banco efêmero, o mesmo estímulo do controle medido no snapshot.
  await b.exec(await d.pool.swap2({ pool, owner: trader.publicKey, swapBaseForQuote: false, referralTokenAccount: null,
    swapMode: dbc.SwapMode.PartialFill, amountIn: new BN(100_000_000_000), minimumAmountOut: new BN(1) }), [trader]);
  const complete = await status();
  assert.deepEqual([complete.phase, complete.migrated, complete.curveComplete, complete.lpLockVerified], ["awaiting-external-migration", false, true, null]);
  const args = { mint, creator, treasury, connection: c, ...binding };
  await assert.rejects(() => atlas.claimDbcFees({ ...args, treasury: keeper }), /feeClaimer/);
  await assert.rejects(() => atlas.claimDbcFees({ ...args, expectedPool: String(config.publicKey) }), /lançamento/);
  const receipts = new Map();
  const callbacks = { beforeSend(i) { b.intents.set(i.signature, structuredClone(i)); },
    afterConfirmed(r) { assert.ok(b.txns.has(r.signature)); receipts.set(r.signature, r); } };
  // Perda da gravação do recibo: a perna creator ocorreu e a partner ainda não foi enviada.
  await assert.rejects(() => atlas.claimDbcFees({ ...args, callbacks: { ...callbacks, afterConfirmed() { throw Error("disco cheio"); } } }), /disco cheio/);
  assert.equal(b.sent, 1);
  const [first] = b.intents.values(), recovered = await atlas.reconcileClaimIntent(first, { connection: c, rebroadcast: true });
  assert.equal(recovered.status, "confirmed"); assert.equal(recovered.receipt.receivedLamports, complete.sources.dbc.unclaimedCreatorLamports);
  const residual = await atlas.claimDbcFees({ ...args, callbacks });
  assert.equal(residual.receipts.length, 1); assert.equal(residual.receipts[0].receivedLamports, complete.sources.dbc.unclaimedPartnerLamports);
  assert.equal(b.sent, 2);
  const cfg = dbc.DAMM_V2_MIGRATION_FEE_ADDRESS[params.migrationFeeOption];
  const target = dbc.deriveDammV2PoolAddress(cfg, base.publicKey, spl.NATIVE_MINT);
  assert.equal(await c.getAccountInfo(target), null);
  const external = await d.migration.migrateToDammV2({ pool, dammConfig: cfg, payer: keeper.publicKey });
  const migration = await b.exec(external.transaction, [keeper, external.firstPositionNftKeypair, external.secondPositionNftKeypair]);
  assert.ok(migration.logs.some(l => l.includes("PermanentLockPosition")));
  const migrated = await status();
  assert.equal(market(migrated).phase, "damm-v2");
  assert.equal(market(migrated).poolAddress, String(target));
  assert.equal(market(migrated).dammSlot, migrated.sources.damm.slot);
  assert.deepEqual([migrated.phase, migrated.migrated, migrated.lpLockVerified], ["damm-v2", true, true], JSON.stringify(migrated));
  const ev = migrated.sources.damm, [p] = ev.positions;
  assert.equal(ev.pool, String(target)); assert.equal(ev.positions.length, 1);
  assert.equal(p.owner, String(treasury.publicKey)); assert.equal(p.permanent, ev.liquidity);
  assert.equal(p.vested, "0"); assert.equal(p.unlocked, "0"); assert.ok(BigInt(p.permanent) > 0n);
  // Contraprovas sobre a resposta RPC: mesmo marcador DBC, destino incorreto ou NFT ausente.
  function missing(pub) {
    return Object.assign(Object.create(c), { async getMultipleAccountsInfoAndContext(keys) {
      const snap = await c.getMultipleAccountsInfoAndContext(keys);
      return { ...snap, value: snap.value.map((a, i) => String(keys[i]) === pub ? null : a) };
    } });
  }
  const noPool = await atlas.poolStatus(mint, missing(ev.pool));
  assert.deepEqual([noPool.phase, noPool.migrated, noPool.lpLockVerified, noPool.fees], ["migration-unverified", false, null, null]);
  const noNft = await atlas.poolStatus(mint, missing(p.nftAccount));
  assert.deepEqual([noNft.phase, noNft.migrated, noNft.lpLockVerified, noNft.fees], ["damm-v2", true, null, null]);
  const ps = await cp.fetchPoolState(target);
  const accrue = async () => b.exec(await cp.swap({ payer: trader.publicKey, pool: target, inputTokenMint: ps.tokenBMint, outputTokenMint: ps.tokenAMint,
    amountIn: new BN(100_000_000), minimumAmountOut: new BN(1), tokenAMint: ps.tokenAMint, tokenBMint: ps.tokenBMint,
    tokenAVault: ps.tokenAVault, tokenBVault: ps.tokenBVault, tokenAProgram: spl.TOKEN_PROGRAM_ID, tokenBProgram: spl.TOKEN_PROGRAM_ID,
    referralTokenAccount: null, poolState: await cp.fetchPoolState(target) }), [trader]);
  await accrue();
  const active = await status();
  assert.equal(active.fees.partnerUnclaimedSol, 0.001599999); assert.equal(active.fees.creatorUnclaimedSol, 0);
  assert.equal(active.sources.damm.totalLpQuoteLamports, "1600000");
  assert.equal(active.sources.damm.totalProtocolQuoteLamports, "400000");
  assert.deepEqual(active.sources.dbc, migrated.sources.dbc);
  // WSOL pessoal prévio não pode ser fechado, nem entrar no recibo.
  const ata = spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT, treasury.publicKey);
  await b.exec(new w.Transaction().add(spl.createAssociatedTokenAccountIdempotentInstruction(treasury.publicKey, ata, treasury.publicKey, spl.NATIVE_MINT),
    w.SystemProgram.transfer({ fromPubkey: treasury.publicKey, toPubkey: ata, lamports: 7654321 }), spl.createSyncNativeInstruction(ata)), [treasury]);
  const before = (await c.getAccountInfo(treasury.publicKey)).lamports;
  let captured;
  // Queda entre gravar a intenção e enviar: retransmite só os mesmos bytes.
  await assert.rejects(() => atlas.claimDbcFees({ ...args, callbacks: {
    beforeSend(i) { callbacks.beforeSend(i); captured = i; throw Error("reinício"); },
  } }), /reinício/);
  assert.equal(b.sent, 2);
  assert.equal((await atlas.reconcileClaimIntent(captured, { connection: c, rebroadcast: true })).status, "pending");
  const resolution = await atlas.reconcileClaimIntent(captured, { connection: c, rebroadcast: true });
  assert.equal(resolution.status, "confirmed");
  const r = resolution.receipt;
  const after = (await c.getAccountInfo(treasury.publicKey)).lamports;
  assert.equal(r.receivedLamports, "1599999"); assert.equal(after - before, Number(r.walletDeltaLamports));
  assert.equal(BigInt(r.walletDeltaLamports) + BigInt(r.networkFeeLamports), BigInt(r.receivedLamports));
  assert.equal(r.source, "damm-v2"); assert.equal(r.recipient, String(treasury.publicKey)); assert.equal(r.position, p.position);
  assert.equal(spl.unpackAccount(ata, await c.getAccountInfo(ata)).amount, 7654321n);
  const again = await atlas.claimDbcFees({ ...args, callbacks });
  assert.equal(again.receipts.length, 0); assert.equal(b.sent, 3);
  const end = await status();
  assert.equal(end.sources.damm.positions[0].claimedQuoteLamports, r.receivedLamports);
  assert.equal(end.fees.partnerUnclaimedSol, 0); assert.equal(end.lpLockVerified, true);
  await accrue();
  const lp = await atlas.claimDbcFees({ ...args, callbacks });
  assert.equal(lp.receipts.length, 1); assert.equal(lp.receipts[0].source, "damm-v2");
  assert.deepEqual(receipts.get(lp.partner), lp.receipts[0]); assert.equal(b.sent, 4);
  assert.equal(lp.creatorSol, 0); assert.equal(lp.partnerSol, Number(lp.receipts[0].receivedLamports) / 1e9);
  // Transferência REAL do NFT para terceiro: a LP continua travada, mas ele passa a deter o direito às taxas.
  const nftMint = new w.PublicKey(p.nftMint), otherAta = spl.getAssociatedTokenAddressSync(nftMint, keeper.publicKey, false, spl.TOKEN_2022_PROGRAM_ID);
  await b.exec(new w.Transaction().add(spl.createAssociatedTokenAccountIdempotentInstruction(treasury.publicKey, otherAta, keeper.publicKey, nftMint, spl.TOKEN_2022_PROGRAM_ID),
    spl.createTransferCheckedInstruction(new w.PublicKey(p.nftAccount), nftMint, otherAta, treasury.publicKey, 1n, 0, [], spl.TOKEN_2022_PROGRAM_ID)), [treasury]);
  await accrue();
  const transferred = await status(), outside = transferred.sources.damm.positions[0];
  assert.equal(outside.owner, String(keeper.publicKey)); assert.equal(outside.nftAccount, String(otherAta)); assert.equal(outside.role, null);
  assert.equal(transferred.lpLockVerified, true); assert.ok(BigInt(outside.unclaimedQuoteLamports) > 0n);
  assert.equal(transferred.fees.partnerUnclaimedSol, 0);
  assert.equal((await atlas.claimDbcFees({ ...args, callbacks })).receipts.length, 0); assert.equal(b.sent, 4);
  const versions = Object.fromEntries(["@meteora-ag/cp-amm-sdk", "@meteora-ag/dynamic-bonding-curve-sdk", "@solana/web3.js",
    "@solana/spl-token"].map(name => [name, JSON.parse(readFileSync(path.resolve(__dirname, "../node_modules", name, "package.json"))).version]));
  t.diagnostic(JSON.stringify({ versions, dbcCreator: recovered.receipt.receivedLamports, dbcPartner: residual.receipts[0].receivedLamports,
    pool: ev.pool, position: p.position, nftOwner: p.owner, liquidity: ev.liquidity, permanent: p.permanent,
    lpGross: r.receivedLamports, walletDelta: r.walletDeltaLamports, fee: r.networkFeeLamports, signature: r.signature,
    lpFeesPool: active.sources.damm.totalLpQuoteLamports, protocol: active.sources.damm.totalProtocolQuoteLamports,
    newOwner: outside.owner, afterTransferTeamUnclaimedSol: transferred.fees.partnerUnclaimedSol }));
});

test("LiteSVM: posição parcialmente desbloqueada não comprova 100% de lock", {
  timeout: 90000,
}, async t => {
  const b = bank(t), c = b.conn;
  const roles = Object.fromEntries(["creator", "treasury", "trader", "keeper"].map(k => [k, w.Keypair.generate()]));
  const { creator, treasury, trader, keeper } = roles; await b.init(roles);
  const d = new dbc.DynamicBondingCurveClient(c, "confirmed"), config = w.Keypair.generate(), base = w.Keypair.generate();
  const params = atlas.buildLaunchConfig({ tradingFeeBps: 200, creatorSharePct: 50, initialMarketCapSol: 30,
    migrationMarketCapSol: 400, teamAllocationPct: 0, teamVestingMonths: 0 });
  await b.exec(await d.partner.createConfig2({ ...params, partnerPermanentLockedLiquidityPercentage: 90, partnerLiquidityPercentage: 10,
    config: config.publicKey, feeClaimer: treasury.publicKey, leftoverReceiver: treasury.publicKey, quoteMint: spl.NATIVE_MINT, payer: creator.publicKey }), [creator, config]);
  await b.exec(await d.creator.createPool({ config: config.publicKey, baseMint: base.publicKey, payer: creator.publicKey,
    poolCreator: creator.publicKey, name: "Controle parcial", symbol: "LOCAL", uri: "https://example.invalid/local.json" }), [creator, base]);
  const pool = dbc.deriveDbcPoolAddress(spl.NATIVE_MINT, base.publicKey, config.publicKey);
  await b.exec(await d.pool.swap2({ pool, owner: trader.publicKey, swapBaseForQuote: false, referralTokenAccount: null,
    swapMode: dbc.SwapMode.PartialFill, amountIn: new BN(100_000_000_000), minimumAmountOut: new BN(1) }), [trader]);
  const m = await d.migration.migrateToDammV2({ pool, dammConfig: dbc.DAMM_V2_MIGRATION_FEE_ADDRESS[params.migrationFeeOption], payer: keeper.publicKey });
  await b.exec(m.transaction, [keeper, m.firstPositionNftKeypair, m.secondPositionNftKeypair]);
  const s = await atlas.poolStatus(String(base.publicKey), c);
  assert.equal(s.migrated, true); assert.equal(s.lpLockVerified, false, JSON.stringify(s));
  assert.ok(s.sources.damm.positions.some(p => BigInt(p.unlocked) > 0n));
  assert.ok(BigInt(s.sources.damm.permanent) < BigInt(s.sources.damm.liquidity));
  t.diagnostic(JSON.stringify({ migrated: s.migrated, lpLockVerified: s.lpLockVerified,
    permanent: s.sources.damm.permanent, liquidity: s.sources.damm.liquidity,
    unlocked: s.sources.damm.positions.map(p => p.unlocked) }));
});
