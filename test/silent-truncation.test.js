import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundPayload, result, MAX_RESPONSE_BYTES } from '../src/tools/util.js';
import { TYPED_TOOLS, fitRiskRows, runTrends, registerTools } from '../src/tools/index.js';

/**
 * Answers that were cut without saying so, found by calling every tool on
 * mcp.shumi.ai on 2026-12-22. Row sizes and counts are the live ones.
 */

// The backend is stubbed; without a token the client refuses before it gets there.
process.env.SHUMI_TOKEN = 'test-token';

const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
const tool = (name) => TYPED_TOOLS.find((t) => t.name === name);

// ~11.5 KB per coin, 10 KB of it in `levels`.
const riskRow = (symbol) => ({
  symbol, price: 1, trend_daily: 'UP', trend_basis: 'x'.repeat(500), funding_interpretation: 'x'.repeat(190),
  levels: {
    status: 'ok', reason: null, spot: 1, context: { a: 'x'.repeat(200) }, next_support: { p: 'x'.repeat(110) }, next_resistance: { p: 'x'.repeat(130) },
    swings: Array.from({ length: 12 }, () => ({ v: 'x'.repeat(300) })), stop_long: { v: 'x'.repeat(700) }, stop_short: { v: 'x'.repeat(650) },
    ma: { v: 'x'.repeat(320) }, prior_week: { v: 'x'.repeat(280) }, conviction_long: { v: 'x'.repeat(370) }, conviction_short: { v: 'x'.repeat(370) },
    plan_long: { v: 'x'.repeat(1900) }, plan_short: { v: 'x'.repeat(1700) },
  },
});

/** Runs a registered tool against a stubbed backend. */
async function call(name, args, data) {
  const handlers = {};
  registerTools({ registerTool: (n, _def, fn) => { handlers[n] = fn; } });
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const body = typeof data === 'function' ? data(String(url)) : data;
    return new Response(JSON.stringify({ data: body }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try { return { r: await handlers[name](args), urls }; } finally { globalThis.fetch = original; }
}

for (const n of [1, 3, 4, 5, 15]) {
  test(`get_coin_risk answers all ${n} coin(s) it was asked about`, async () => {
    const symbols = Array.from({ length: n }, (_, i) => `C${i}`);
    const { r } = await call('get_coin_risk', { symbols }, (url) => riskRow(url.split('/').pop()));
    const rows = [].concat(r.structuredContent.data);
    assert.deepEqual(rows.map((x) => x.symbol), symbols);
    assert.ok(bytes(rows) <= MAX_RESPONSE_BYTES);
    assert.ok(rows.every((x) => x.price === 1 && x.trend_daily === 'UP' && x.levels.spot === 1));
    const shortened = n > 3;
    assert.equal(/left out so that every coin fits/.test(r.content[0].text), shortened);
    assert.equal(Boolean(r.structuredContent.meta?._levels_shortened), shortened);
  });
}

test('fitRiskRows keeps the richest levels that fit, and rows that failed', () => {
  const five = fitRiskRows([...Array.from({ length: 5 }, (_, i) => riskRow(`C${i}`)), { symbol: 'NOPE', error: 'no data' }]);
  assert.ok(five.rows[0].levels.plan_long, 'five coins still carry their trade plans');
  assert.ok(!five.dropped.includes('plan_long'));
  assert.deepEqual(five.rows[5], { symbol: 'NOPE', error: 'no data' });
  assert.match(fitRiskRows(Array.from({ length: 15 }, () => riskRow('X'))).note, /and trade plans left out/);
});

const categories = Array.from({ length: 276 }, (_, i) => `Category ${i}`);

test('the default 50-row cap is reported with the real total', async () => {
  const { r } = await call('list_categories', {}, categories);
  assert.equal(r.structuredContent.data.length, 50);
  assert.match(r.content[0].text, /\[abridged: data kept 50 of 276\. Set top for more\.\]/);
});

test('top and limit above 50 are honoured', async () => {
  const all = await call('list_categories', { top: 500 }, categories);
  assert.equal(all.r.structuredContent.data.length, 276);
  assert.equal(all.r.structuredContent.meta, undefined);
  const scan = await call('scan_coins', { limit: 200 }, categories.slice(0, 200));
  assert.equal(scan.r.structuredContent.data.length, 200);
  const few = await call('list_categories', { top: 3 }, categories);
  assert.deepEqual(few.r.structuredContent.data, categories.slice(0, 3));
});

test('list_rwa_assets shows its whole default page', async () => {
  const assets = Array.from({ length: 200 }, (_, i) => ({ id: `xyz:${i}`, symbol: `S${i}`, name: 'n'.repeat(60) }));
  const { r } = await call('list_rwa_assets', {}, { count: 200, assets });
  assert.equal(r.structuredContent.data.assets.length, 200);
  const more = await call('list_rwa_assets', {}, { count: 366, assets: Array.from({ length: 366 }, (_, i) => ({ id: i })) });
  assert.match(more.r.content[0].text, /assets kept 200 of 366\. Set top for more/);
});

test('rows are dropped only after the lists inside them, and as few as possible', () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ i, note: 'x'.repeat(900), tags: Array.from({ length: 30 }, () => 'tag') }));
  const { data, truncated, oversized } = boundPayload(rows, { maxRows: 60 });
  assert.ok(data.length > 30 && data.length < 60, `kept ${data.length}`);
  assert.ok(bytes(data) <= MAX_RESPONSE_BYTES);
  assert.ok(bytes([...data, { ...data[0] }]) > MAX_RESPONSE_BYTES, 'one more row would not fit');
  assert.equal(data[0].tags.length, 5);
  assert.equal(oversized, true);
  assert.ok(truncated.some((t) => t.path === 'data' && t.of === 60));
});

test('the size limit counts bytes, not characters', () => {
  const rows = Array.from({ length: 50 }, () => ({ t: '価'.repeat(600) }));
  assert.ok(bytes(boundPayload(rows).data) <= MAX_RESPONSE_BYTES);
});

test('the note names only parameters the tool has', () => {
  const big = Array.from({ length: 60 }, () => ({ t: 'x'.repeat(2000) }));
  const text = (data, opts) => result(data, opts).content[0].text.split('\n')[0];
  assert.match(text(big, { maxRows: 60, hint: { top: true, fields: true } }), /Size limit reached; use fields to keep fewer columns\./);
  assert.match(text(big, { maxRows: 60, hint: { top: true, narrow: 'filter by type or dex' } }), /Size limit reached; filter by type or dex\./);
  assert.doesNotMatch(text(big, { maxRows: 60 }), /fields|top/);
  assert.doesNotMatch(text(categories), /fields|top/);
  // On { rows: [...] } `fields` selects top-level keys, so it would not help.
  assert.doesNotMatch(text({ rows: big }, { maxRows: 60, hint: { top: true, fields: true } }), /fields/);
  // A long list inside a row is not something `top` can extend.
  assert.doesNotMatch(text([{ sources: categories }], { hint: { top: true, fields: true } }), /top|fields/);
});

// The route sends three rows per date, oldest first.
const DAY = 86_400_000;
const history = Array.from({ length: 31 }, (_, d) =>
  ['DOWN', 'HODL', 'UP'].map((trend) => ({ date: Date.UTC(2026, 10, 22) + d * DAY, amount: d, trend }))).flat();
const trends = (args) => runTrends({ state: 'historical', ...args }, async () => ({ data: history }));

test('scan_trends historical starts with the latest date and says what is left out', async () => {
  const { r } = await call('scan_trends', { state: 'historical' }, history);
  const rows = r.structuredContent.data;
  assert.equal(rows.length, 48);
  assert.equal(rows[0].date, Date.UTC(2026, 11, 22));
  assert.match(r.content[0].text, /Latest 16 of 31 dates, newest first/);
});

test('scan_trends historical: limit counts whole dates', async () => {
  const five = await trends({ limit: 5 });
  assert.equal(five.env.data.length, 15);
  assert.deepEqual(five.env.data.slice(0, 3).map((x) => x.trend), ['DOWN', 'HODL', 'UP']);
  const all = await trends({ limit: 200 });
  assert.equal(all.env.data.length, 93);
  assert.equal(all.summary, undefined);
  const { r } = await call('scan_trends', { state: 'historical', limit: 31 }, history);
  assert.equal(r.structuredContent.data.length, 93, 'more than 50 rows when asked for');
});

test('get_pair_suggestions history: limit is per day, so no day is cut', async () => {
  const snapshots = Array.from({ length: 8 }, (_, i) => ({ date: `d${i}`, pairs: [1, 2] }));
  const { r } = await call('get_pair_suggestions', { mode: 'history', limit: 2 }, { snapshots });
  assert.equal(r.structuredContent.data.snapshots.length, 8);
  assert.equal(r.structuredContent.meta, undefined);
});

test('lists the backend caps are asked for whole, so the total is known', () => {
  assert.equal(tool('list_categories').build({}).query.limit, 1000);
  assert.equal(tool('list_rwa_assets').build({}).query.top, 1000);
  assert.equal(tool('list_rwa_assets').build({ top: 5 }).query.top, 5);
});

test('get_pair_suggestions sends limit for history and refuses filters a mode cannot apply', () => {
  const { build } = tool('get_pair_suggestions');
  assert.equal(build({ mode: 'history', limit: 3 }).query.limit, 3);
  assert.equal(build({ mode: 'suggestions', symbol: 'ETH' }).query.symbol, 'ETH');
  assert.equal(build({ mode: 'delta-neutral', dex_only: true }).query['dex-only'], '1');
  assert.throws(() => build({ mode: 'suggestions', dex_only: true }), /delta-neutral/);
  assert.throws(() => build({ mode: 'history', symbol: 'ETH' }), /cannot filter by symbol/);
  assert.throws(() => build({ mode: 'signal', symbol: 'ETH' }), /token_a and token_b/);
});

test('ask_shumi offers no archetype, since every other value fails on the server', () => {
  let schema;
  registerTools({ registerTool: (n, def) => { if (n === 'ask_shumi') schema = def.inputSchema; } });
  assert.deepEqual(Object.keys(schema), ['query']);
});
