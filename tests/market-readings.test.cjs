require('./register.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { invalidate, TTL } = require('../src/lib/cache.ts');
const { getPairs, normalizePairs, WSOL } = require('../src/lib/adapters/dexscreener.ts');
const { getMintInfo } = require('../src/lib/adapters/solana.ts');
const { selectMarket, confirmSignals, tick } = require('../src/lib/tracker/monitor.ts');
const { createProject } = require('../src/lib/projects/store.ts');
const { getTrack } = require('../src/lib/tracker/store.ts');
const { listagem } = require('../src/lib/launcher/steps.ts');
const bs58 = require('bs58').default;

const [mint, dbc, damm, other] = [1, 2, 3, 4].map(n => bs58.encode(Buffer.alloc(32, n)));
const pair = (patch = {}) => ({
  chainId: 'solana', pairAddress: dbc, dexId: 'meteora',
  baseToken: { address: mint, symbol: 'ABC' }, quoteToken: { address: WSOL, symbol: 'SOL' },
  priceUsd: '12', priceNative: '0.1', marketCap: 123, fdv: 456, priceChange: { h24: 30 },
  liquidity: { usd: 1500, base: 50, quote: 4.5 }, volume: { h24: 0 }, txns: { h24: { buys: 3, sells: 20 } }, ...patch
});
const ok = data => ({
  ok: true, source: 'DEX', sourceUrl: 'https://dexscreener.com', latencyMs: 2, servedAt: '2026-01-01T04:05:06Z',
  fetchedAt: '2026-01-01T04:05:06Z', ttlMs: 15000, cacheHit: false, data
});
const response = data => new Response(JSON.stringify(data), { status: 200 });
const at = n => new Date(1_770_000_000_000 + n * 60_000).toISOString();
const scope = { venue: 'meteora-dbc', poolAddress: dbc };

test('par invertido: preço derivado, reservas e lados trocados; sem capitalização/variação do outro token', () => {
  const flipped = pair({ baseToken: { address: WSOL, symbol: 'SOL' }, quoteToken: { address: mint, symbol: 'ABC' }, priceUsd: '120', priceNative: '10' });
  const [p] = normalizePairs([flipped, flipped, pair({ pairAddress: other, chainId: 'ethereum' }),
    pair({ pairAddress: damm, baseToken: { address: other, symbol: 'X' } })], mint);
  assert.equal(p.priceUsd, '12'); assert.equal(p.priceNative, '0.1'); assert.equal(p.baseToken.address, mint);
  assert.deepEqual(p.liquidity, { usd: 1500, base: 4.5, quote: 50 }); assert.deepEqual(p.txns.h24, { buys: 20, sells: 3 });
  assert.equal(p.fdv, undefined); assert.equal(p.marketCap, undefined); assert.equal(p.priceChange, undefined);
  assert.equal(normalizePairs([flipped, flipped], mint).length, 1);
  assert.deepEqual(normalizePairs([pair({ chainId: 'ethereum' }), pair({ baseToken: { address: other } })], mint), []);
  assert.equal(normalizePairs([{ ...flipped, priceNative: '0' }], mint)[0].priceUsd, undefined);
  assert.equal(normalizePairs([pair({ liquidity: undefined, volume: { h24: -2 }, priceUsd: 'Infinity' })], mint)[0].liquidity.usd, undefined);
  assert.equal(normalizePairs([pair()], mint)[0].volume.h24, 0);
});

test('falha HTTP e payload incompleto não são lista vazia nem leitura válida; TTL preserva a data real', async t => {
  invalidate('dex:');
  t.mock.timers.enable({ apis: ['Date'], now: 1_770_000_000_000 });
  let answer = () => new Response(null, { status: 429 }), calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return answer(); });
  let r = await getPairs(mint); assert.equal(r.ok, false); assert.match(r.error, /429/); assert.equal(r.fetchedAt, undefined);
  answer = () => response({ error: 'limite' }); assert.equal((await getPairs(mint)).ok, false);
  answer = () => response([{}]); assert.equal((await getPairs(mint)).ok, false);
  answer = () => response([]); r = await getPairs(mint); assert.deepEqual(r.data, []);
  t.mock.timers.tick(1000);
  const cached = await getPairs(mint);
  assert.equal(cached.cacheHit, true); assert.equal(cached.fetchedAt, r.fetchedAt);
  assert.notEqual(cached.servedAt, cached.fetchedAt); assert.equal(cached.ttlMs, TTL.pairs); assert.equal(calls, 4);
  t.mock.timers.tick(TTL.pairs);
  answer = () => response([pair()]); r = await getPairs(mint); assert.equal(r.data.length, 1); assert.equal(r.cacheHit, false);
});

test('slot vem do próprio getAccountInfo finalizado e não muda em resposta do cache', async t => {
  invalidate('rpc:'); t.mock.timers.enable({ apis: ['Date'], now: 1_770_000_000_000 });
  let slot = 123;
  let genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'getGenesisHash') return response({ result: genesis });
    assert.equal(body.method, 'getAccountInfo'); assert.equal(body.params[1].commitment, 'finalized');
    return response({ result: { context: { slot }, value: { owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', data: { program: 'spl-token', parsed: { type: 'mint', info: { supply: '1234', decimals: 2, mintAuthority: null, freezeAuthority: null } } } } } });
  });
  const fresh = await getMintInfo(mint); assert.equal(fresh.data.slot, 123);
  slot = 456; t.mock.timers.tick(2000);
  const hit = await getMintInfo(mint); assert.equal(hit.data.slot, 123); assert.equal(hit.fetchedAt, fresh.fetchedAt); assert.notEqual(hit.servedAt, fresh.servedAt);
  t.mock.timers.tick(TTL.mint); assert.equal((await getMintInfo(mint)).data.slot, 456);
  slot = undefined; invalidate('rpc:mint:'); assert.equal((await getMintInfo(mint)).ok, false);
  genesis = 'devnet'; invalidate('rpc:'); assert.match((await getMintInfo(mint)).error, /mainnet/);
});

test('pool exato por fase, mint e rede; confirmação on-chain não equivale a executabilidade ou perfil verificado', () => {
  const rows = ok([pair({ pairAddress: other }), pair({ pairAddress: damm }), pair()]);
  const chain = { found: true, phase: 'curve', sources: { dbc: { pool: dbc, config: other, slot: 122 }, damm: { pool: damm, slot: 123 } }, curveComplete: false, migrated: false };
  const pick = (r, c) => selectMarket(mint, r, scope, c, null);
  assert.deepEqual(pick(rows, chain).data.map(p => p.pairAddress), [dbc]);
  assert.equal(pick(ok([pair({ pairAddress: other })]), chain).market.discovery, 'sem-par');
  for (const p of [pair({ chainId: 'base' }), pair({ baseToken: { address: other } }), pair({ quoteToken: { address: other } })])
    assert.equal(pick(ok([p]), chain).market.discovery, 'sem-par');
  assert.equal(pick(rows, null).market.discovery, 'indisponivel');
  assert.equal(pick(rows, { ...chain, sources: { dbc: { pool: dbc, config: other } } }).market.discovery, 'indisponivel');
  assert.equal(pick(rows, { ...chain, sources: { dbc: { pool: other } } }).market.discovery, 'indisponivel');
  assert.equal(selectMarket(mint, rows, { ...scope, configAddress: damm }, chain, null).market.discovery, 'indisponivel');
  assert.equal(pick(rows, { ...chain, phase: 'awaiting-external-migration', curveComplete: true }).market.phase, 'migracao');
  assert.deepEqual(pick(rows, { ...chain, phase: 'migration-unverified', curveComplete: true }).data, []);
  assert.deepEqual(pick(rows, { ...chain, phase: 'damm-v2', migrated: true, sources: { dbc: chain.sources.dbc } }).data, []);
  const migrated = pick(rows, { ...chain, phase: 'damm-v2', migrated: true, curveComplete: true });
  assert.deepEqual(migrated.data.map(p => p.pairAddress), [damm]); assert.equal(migrated.market.discovery, 'descoberto');
  assert.equal(migrated.market.dammSlot, 123);
  assert.equal(migrated.market.executable, 'nao-consultado'); assert.equal(migrated.market.verified, 'nao-consultado');
});

test('confirma transições sem alertas em cache, lacunas, mudança de pool ou campo faltante; recupera sem reindexar', () => {
  let last = null, serial = 0;
  function push(data = {}) {
    const s = {
      marketReadAt: at(++serial), discovery: 'descoberto', phase: 'dbc', poolAddress: dbc, liquidityUsd: 100,
      sells24h: 10, buys24h: 10, chainReadAt: null, ...data
    };
    const { signals, events } = confirmSignals(last, s); last = { ...s, signals }; return events.map(e => e.kind);
  }
  assert.deepEqual(push(), []); assert.deepEqual(push({ marketReadAt: at(1) }), []); assert.deepEqual(push(), ['indexado']);
  assert.deepEqual(push({ discovery: 'sem-par', liquidityUsd: null }), []); assert.deepEqual(push({ discovery: 'indisponivel', liquidityUsd: null }), []);
  assert.deepEqual(push({ liquidityUsd: null }), []); assert.deepEqual(push({ liquidityUsd: 0, sells24h: 75 }), []);
  assert.deepEqual(push({ liquidityUsd: 0, sells24h: 75 }), ['alerta', 'alerta']);
  assert.deepEqual(push({ liquidityUsd: 0, sells24h: 75 }), []);
  assert.deepEqual(push({ discovery: 'indisponivel', poolAddress: null, liquidityUsd: null }), []);
  assert.deepEqual(push({ liquidityUsd: 0, sells24h: 75 }), []); assert.deepEqual(push({ liquidityUsd: 0, sells24h: 75 }), []);
  assert.deepEqual(push({ poolAddress: damm, liquidityUsd: 1 }), []);
  assert.deepEqual(push({ poolAddress: damm, liquidityUsd: 1 }), ['indexado']);
});

test('graduação e lock são eventos distintos com provas independentes', () => {
  let last = null;
  function push(n, phase, pool, migrated, lpLockVerified) {
    const s = { chainReadAt: at(Number(n)), dbcSlot: Number(n), dbcPool: dbc, dbcConfig: other, dammSlot: Number(n), phase, poolAddress: pool, migrated, lpLockVerified, discovery: 'indisponivel', curveComplete: true };
    const r = confirmSignals(last, s); last = { ...s, signals: r.signals }; return r.events.map(e => e.kind);
  }
  assert.deepEqual(push('1', 'migracao', null, false, false), []); assert.deepEqual(push('2', 'migracao', null, false, false), []);
  assert.deepEqual(push('3', 'damm-v2', damm, true, false), []); assert.deepEqual(push('3', 'damm-v2', damm, true, false), []);
  assert.deepEqual(push('4', 'damm-v2', damm, true, false), ['graduou']); assert.deepEqual(push('5', 'damm-v2', damm, true, true), []);
  assert.deepEqual(push('6', 'damm-v2', damm, true, true), ['lp-travada']); assert.deepEqual(push('7', 'damm-v2', damm, true, true), []);
});

test('listagem não bloqueia o monitor; snapshot preserva o último preço datado mas não inventa métricas atuais', async t => {
  const slug = 'leitura-de-teste';
  await createProject({ slug, name: 'Leitura', ticker: 'ABC', mint, tracking: true, launch: { venue: 'manual', poolAddress: dbc } });
  let reply = new Response(null, { status: 503 });
  t.mock.method(globalThis, 'fetch', async () => reply.clone());
  const step = () => listagem.run({ run: { slug }, log: async () => { } });
  invalidate('dex:'); let r = await step(); assert.equal(r.status, 'pulado'); assert.equal(r.output.indexed, false);
  assert.equal(r.output.market.discovery, 'indisponivel'); assert.ok(r.output.links.jupiter);
  reply = response([pair({ pairAddress: other })]); invalidate('dex:'); r = await step();
  assert.equal(r.status, 'pulado'); assert.equal(r.output.market.discovery, 'sem-par');
  reply = response([pair()]); invalidate('dex:'); r = await step(); assert.equal(r.status, 'concluido');
  await tick(); const before = (await getTrack(slug)).snapshots.at(-1);
  assert.equal(before.priceUsd, 12); assert.equal(before.quoteReserve, 4.5); assert.equal(before.liquidityUsd, 1500);
  reply = response([]); invalidate('dex:'); await tick();
  let s = (await getTrack(slug)).snapshots.at(-1);
  assert.equal(s.discovery, 'sem-par'); assert.equal(s.priceUsd, null); assert.equal(s.liquidityUsd, null); assert.equal(s.volume24hUsd, null);
  assert.deepEqual(s.lastValidPrice, { usd: 12, at: before.marketReadAt, pool: dbc });
  assert.deepEqual(s.lastValidLiquidity, { usd: 1500, at: before.marketReadAt, pool: dbc });
  reply = new Response(null, { status: 502 }); invalidate('dex:'); await tick(); s = (await getTrack(slug)).snapshots.at(-1);
  assert.equal(s.discovery, 'indisponivel'); assert.equal(s.marketReadAt, null); assert.deepEqual(s.lastValidPrice, before.lastValidPrice);
  assert.equal((await getTrack(slug)).events.some(e => e.kind === 'alerta'), false);
});

test('API pública cruza rede, pool DBC/config registrado e evidência DAMM; não serve cache HTTP por cima', async t => {
  const { GET } = require('../src/app/api/market/[mint]/route.ts');
  const meteora = require('../src/lib/adapters/meteora.ts');
  const token = bs58.encode(Buffer.alloc(32, 5));
  await createProject({
    slug: 'pool-na-api', name: 'Pool API', ticker: 'API', mint: token,
    launch: { venue: 'meteora-dbc', poolAddress: dbc, configAddress: other }
  });
  const call = m => GET(new Request('http://localhost/'), { params: Promise.resolve({ mint: m }) });
  assert.equal((await call('a'.repeat(32))).status, 400);
  let genesis = 'devnet', probes = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => opts?.method === 'POST'
    ? response({ result: genesis })
    : response([pair({ baseToken: { address: token, symbol: 'API' }, pairAddress: dbc }), pair({ baseToken: { address: token, symbol: 'API' }, pairAddress: damm })]));
  t.mock.method(meteora, 'poolStatus', async (mint, conn, binding) => {
    assert.equal(mint, token); assert.deepEqual(binding, { expectedPool: dbc, expectedConfig: other });
    probes++;
    return {
      found: true, phase: 'damm-v2', curveComplete: true, migrated: true, lpLockVerified: null, fees: null,
      sources: { dbc: { pool: dbc, config: other, slot: 552 }, damm: { pool: damm, slot: 555 } }, curveProgress: 1
    };
  });
  invalidate('rpc:'); invalidate('dbc:'); invalidate('dex:');
  const foreign = await (await call(token)).json(); assert.equal(foreign.market.discovery, 'indisponivel'); assert.equal(probes, 0);
  genesis = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
  const res = await call(token); assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json(); assert.equal(body.market.discovery, 'descoberto'); assert.equal(body.market.dammSlot, 555);
  assert.equal(body.market.dbcSlot, 552);
  assert.deepEqual(body.data.map(p => p.pairAddress), [damm]); assert.equal(probes, 1);
});

test('runner alcança acompanhamento sem par e retry atualiza só listagem', async t => {
  const { createRun, updateRun } = require('../src/lib/launcher/store.ts');
  const { advance } = require('../src/lib/launcher/runner.ts');
  const { getProject } = require('../src/lib/projects/store.ts');
  const token = bs58.encode(Buffer.alloc(32, 6)), slug = 'retry-listagem';
  const run = await createRun({ name: 'Retry listagem', ticker: 'RPC', theme: 'Teste leitura', slug });
  await createProject({ slug, name: 'Retry listagem', ticker: 'RPC', runId: run.id, mint: token, launch: { venue: 'manual', poolAddress: dbc } });
  await updateRun(run.id, r => ({ ...r, steps: r.steps.map(s => ['listagem', 'acompanhamento'].includes(s.id) ? s : { ...s, status: 'concluido' }) }));
  let rows = [];
  t.mock.method(globalThis, 'fetch', async () => response(rows));
  invalidate('dex:');
  let done = await advance(run.id); const listing = () => done.steps.find(s => s.id === 'listagem');
  assert.equal(done.status, 'concluido'); assert.equal(listing().status, 'pulado'); assert.equal((await getProject(slug)).tracking, true);
  const snapCount = (await getTrack(slug)).snapshots.length; assert.ok(snapCount);
  rows = [pair({ baseToken: { address: token, symbol: 'RPC' } })]; invalidate('dex:');
  done = await advance(run.id, { stepId: 'listagem' }); assert.equal(listing().status, 'concluido'); assert.equal(listing().output.indexed, true);
  assert.equal((await getTrack(slug)).snapshots.length, snapCount);
});
