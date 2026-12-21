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
