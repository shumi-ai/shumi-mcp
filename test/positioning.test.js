import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TYPED_TOOLS } from '../src/tools/index.js';

const tool = TYPED_TOOLS.find((t) => t.name === 'get_coin_positioning');
const fake = (data) => {
  const calls = [];
  return { calls, get: async (route, query) => { calls.push({ route, query }); return { schemaVersion: 1, data, meta: {} }; } };
};

test('get_coin_positioning calls the typed route and leads with its summary', async () => {
  const { calls, get } = fake({ status: 'ok', symbol: 'SOL', summary: 'SOL longs are about normal.', readings: [] });
  const out = await tool.run({ symbol: ' $SOL', coinId: 'solana' }, get);
  assert.deepEqual(calls, [{ route: 'coin/positioning/SOL', query: { coinId: 'solana' } }]);
  assert.equal(out.summary, 'SOL longs are about normal.');
});

test('a coin no venue lists says so', async () => {
  const { get } = fake({ status: 'not_listed', symbol: 'FOO', readings: [] });
  assert.equal((await tool.run({ symbol: 'FOO' }, get)).summary, 'FOO: no perp on Binance, Bybit or OKX.');
});

test('perps that belong to another coin are not called missing', async () => {
  const { get } = fake({ status: 'not_listed', symbol: 'FOO', readings: [], notListed: [], otherAsset: [{ venue: 'Binance', note: "Binance's FOO perp is another asset." }] });
  assert.equal((await tool.run({ symbol: 'FOO' }, get)).summary, "FOO: no long share for this coin. Binance's FOO perp is another asset.");
});

test('a venue that failed is named in the summary', async () => {
  const { get } = fake({ status: 'partial', symbol: 'SOL', summary: 'SOL longs are about normal.', readings: [{}], unavailable: [{ label: 'OKX, all accounts', reason: 'x' }] });
  assert.equal((await tool.run({ symbol: 'SOL' }, get)).summary, 'SOL longs are about normal. No answer from: OKX, all accounts.');
});

test('the symbol must be a ticker', () => {
  const { symbol } = tool.inputSchema;
  assert.equal(symbol.safeParse(' $sol ').success, true);
  for (const bad of ['', ' ', '$', 'a/b', 'two words']) assert.equal(symbol.safeParse(bad).success, false, bad);
});
