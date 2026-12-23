import test from 'node:test';
import assert from 'node:assert/strict';
import { TYPED_TOOLS, fitRiskRows } from '../src/tools/index.js';

// Parameters that were accepted and then did nothing (MCP audit, 2026-12-22).
const build = (name, args) => TYPED_TOOLS.find((t) => t.name === name).build(args).query;

test('top alone raises the backend limit in scan_trends and get_pair_suggestions', () => {
  assert.equal(build('scan_trends', { state: 'fresh', top: 100 }).limit, 100);
  assert.equal(build('scan_trends', { state: 'fresh', top: 5000 }).limit, 200);
  assert.equal(build('scan_trends', { state: 'fresh', top: 5, limit: 30 }).limit, 30);
  assert.equal(build('scan_trends', { state: 'fresh' }).limit, undefined);
  for (const mode of ['suggestions', 'delta-neutral']) assert.equal(build('get_pair_suggestions', { mode, top: 400 }).limit, 100);
  // In history `limit` is pairs per day, which `top` (days) must not change.
  assert.equal(build('get_pair_suggestions', { mode: 'history', top: 3 }).limit, undefined);
  assert.equal(build('get_pair_suggestions', { mode: 'history', limit: 3 }).limit, 3);
});

test('exchange is refused where it cannot apply', () => {
  const pair = { token_a: 'ETH', token_b: 'SOL' };
  for (const mode of ['history', 'signal']) {
    assert.throws(() => build('get_pair_suggestions', { mode, exchange: 'Binance', ...pair }), (e) => /cannot filter by exchange/.test(JSON.stringify(e.body)));
  }
  assert.equal(build('get_pair_suggestions', { mode: 'suggestions', exchange: 'Binance' }).exchange, 'Binance');
});

test('the risk note claims a full answer only when every coin fits', () => {
  const rows = (text) => Array.from({ length: 15 }, (_, i) => ({ symbol: `C${i}`, sentiment_summary: 'x'.repeat(text), levels: { status: 'ok', detail: 'y'.repeat(4000) } }));
  assert.match(fitRiskRows(rows(100), 40_000).note, /every coin fits/);
  assert.match(fitRiskRows(rows(4000), 40_000).note, /not every coin fits; ask for fewer/);
});
