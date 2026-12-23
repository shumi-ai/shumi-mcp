import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ALERT_TOOLS, alertErrorPayload, runAlertTool, summarizeCreate } from '../src/tools/alerts.js';
import { ApiError } from '../src/http-client.js';
import { createShumiServer } from '../src/server.js';

const byName = (name) => {
  const def = ALERT_TOOLS.find((d) => d.name === name);
  assert.ok(def, `tool ${name} exists`);
  return def;
};

const RULE = {
  name: 'SOL USD trend flip',
  scope: { kind: 'coin', coin: 'solana' },
  when: { any: [{ metric: 'trend.daily.usd', op: 'becomes', value: 'UP' }, { metric: 'trend.daily.usd', op: 'becomes', value: 'DOWN' }] },
  fire: { mode: 'crossing' },
};

test('each alert tool maps to its /api/cli/alerts route', () => {
  assert.deepEqual(byName('check_alert').build({ rule: RULE }), { method: 'POST', route: 'alerts/check', body: { rule: RULE } });
  assert.deepEqual(byName('create_alert').build({ rule: RULE }), { method: 'POST', route: 'alerts', body: { rule: RULE, via: 'mcp' } });
  assert.deepEqual(byName('list_alerts').build({}), { method: 'GET', route: 'alerts' });
  assert.deepEqual(byName('list_alert_fires').build({ limit: 5 }), { method: 'GET', route: 'alerts/fires', query: { limit: 5 } });
  assert.deepEqual(byName('link_telegram').build({}), { method: 'POST', route: 'alerts/link-code' });
  const update = byName('update_alert');
  assert.deepEqual(update.build({ id: 42, action: 'pause' }), { method: 'POST', route: 'alerts/42/pause' });
  assert.deepEqual(update.build({ id: '42', action: 'resume' }), { method: 'POST', route: 'alerts/42/resume' });
  assert.deepEqual(update.build({ id: 42, action: 'cancel' }), { method: 'DELETE', route: 'alerts/42' });
});

test('an alert id cannot reach another route', () => {
  assert.equal(byName('update_alert').build({ id: '1/../../billing', action: 'pause' }).route, 'alerts/1%2F..%2F..%2Fbilling/pause');
});

test('only reads are flagged read-only; cancel is flagged destructive', () => {
  const ro = Object.fromEntries(ALERT_TOOLS.map((d) => [d.name, d.annotations.readOnlyHint]));
  assert.deepEqual(ro, {
    check_alert: true, create_alert: false, list_alerts: true, update_alert: false, list_alert_fires: true, link_telegram: false,
  });
  assert.equal(byName('update_alert').annotations.destructiveHint, true);
  assert.equal(byName('create_alert').annotations.idempotentHint, false);
});

test('create_alert sends GET through get and writes through send', async () => {
  const calls = [];
  const send = async (method, route, body) => {
    calls.push({ method, route, body });
    return { data: { alert: { id: 7, name: RULE.name, state: 'armed' }, plan: 'plus', telegramLinked: true } };
  };
  const get = async () => assert.fail('create must not GET');
  const r = await runAlertTool(byName('create_alert'), { rule: RULE }, { get, send });
  assert.equal(r.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', route: 'alerts', body: { rule: RULE, via: 'mcp' } }]);
  assert.match(r.content[0].text, /^Alert #7 "SOL USD trend flip" is armed on the plus plan\. Fires go to/);
  assert.equal(r.structuredContent.data.alert.id, 7);
});

test('an unlinked account is told to call link_telegram', () => {
  const s = summarizeCreate({ alert: { id: 3, name: 'x', state: 'armed' }, plan: 'free', telegramLinked: false });
  assert.match(s, /nobody is told\. Call link_telegram/);
});

test('a full plan gets a cancel-or-upgrade hint, not the query-quota hint', async () => {
  const err = new ApiError(402, {
    error: { code: 'PLAN_LIMIT', message: '1 of 1 alert rules in use on the free plan', details: { reason: 'limit', limit: 'activeRules', used: 1, max: 1 } },
  });
  const p = alertErrorPayload(err);
  assert.equal(p.error.code, 'PLAN_LIMIT');
  assert.match(p.error.hint, /no more active alerts/);
  assert.doesNotMatch(p.error.hint, /free Shumi queries/);
  assert.deepEqual(p.error.details, { reason: 'limit', limit: 'activeRules', used: 1, max: 1 });

  const r = await runAlertTool(byName('create_alert'), { rule: RULE }, { send: async () => { throw err; } });
  assert.equal(r.isError, true);
});

test('a rate-limited check says wait, not the query-quota hint', () => {
  const p = alertErrorPayload(new ApiError(429, { error: { code: 'RATE_LIMITED', message: 'At most 6 checks a minute; try again shortly.' } }));
  assert.match(p.error.hint, /Wait a minute/);
  assert.doesNotMatch(p.error.hint, /free Shumi queries/);
});

test('a plan feature refusal says the plan does not include it', () => {
  const err = new ApiError(402, {
    error: { code: 'PLAN_LIMIT', message: 'position rules are not on the free plan', details: { reason: 'limit', limit: 'positionRules' } },
  });
  assert.match(alertErrorPayload(err).error.hint, /needs a higher plan/);
});

test('a bad rule relays the server message unchanged', () => {
  const msg = 'unknown metric "rsi"; known: price, price.change';
  const p = alertErrorPayload(new ApiError(400, { error: { code: 'BAD_REQUEST', message: msg, details: { reason: 'bad_request' } } }));
  assert.equal(p.error.message, msg);
  assert.equal(p.error.hint, undefined);
});

test('the server lists the alert tools with their schemas and annotations', async () => {
  const server = createShumiServer();
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const d of ALERT_TOOLS) assert.ok(names.includes(d.name), `${d.name} listed`);
  const create = tools.find((t) => t.name === 'create_alert');
  assert.deepEqual(create.inputSchema.required, ['rule']);
  assert.equal(create.annotations.readOnlyHint, false);
  const res = await client.callTool({ name: 'update_alert', arguments: { id: 1, action: 'explode' } });
  assert.equal(res.isError, true);
  await client.close();
});
