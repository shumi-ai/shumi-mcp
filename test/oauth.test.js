import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

// Runs the real HTTP server against a stub authorization server and a stub Shumi API.

const serverPath = new URL('../src/http-server.js', import.meta.url).pathname;
const PUBLIC_URL = 'https://mcp.example.test';
const RESOURCE = `${PUBLIC_URL}/mcp`;

const listen = async (handler) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
};

const keys = await generateKeyPair('RS256');
const otherKeys = await generateKeyPair('RS256');
const children = [];
let authServer;
let api;
let apiStatus = 200;
let apiBody = { error: { code: 'X', message: 'no' } };
let jwksUp = true;
const apiTokens = [];

async function freePort() {
  const s = await listen(() => {});
  const { port } = s.server.address();
  await new Promise((r) => s.server.close(r));
  return port;
}

async function startServer(env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(port), SHUMI_TELEMETRY: '0', SHUMI_API_URL: api.url, ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  await new Promise((resolve, reject) => {
    child.stderr.on('data', (d) => String(d).includes('stateless MCP server on') && resolve());
    child.on('exit', (c) => reject(new Error(`server exited ${c}`)));
  });
  return `http://127.0.0.1:${port}`;
}

const token = ({ key = keys.privateKey, iss = authServer.url, aud = RESOURCE, exp = '1h' } = {}) =>
  new SignJWT({}).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuer(iss).setAudience(aud)
    .setSubject('shumi_466').setIssuedAt().setExpirationTime(exp).sign(key);

const rpc = (base, bearer, method = 'tools/list', params = {}) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
const callTool = async (base, bearer) =>
  (await rpc(base, bearer, 'tools/call', { name: 'get_global_market', arguments: {} })).text();

let on;
let off;
before(async () => {
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  authServer = await listen((req, res) => {
    res.writeHead(jwksUp && req.url === '/oauth2/jwks' ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  api = await listen((req, res) => {
    if (req.headers.authorization) apiTokens.push(req.headers.authorization);
    res.writeHead(apiStatus, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(apiStatus === 200 ? { data: {}, meta: {} } : apiBody));
  });
  [on, off] = await Promise.all([
    startServer({ SHUMI_MCP_AUTH_SERVER: `${authServer.url}/`, SHUMI_MCP_PUBLIC_URL: PUBLIC_URL }),
    startServer({ SHUMI_MCP_AUTH_SERVER: '' }),
  ]);
});
after(() => {
  for (const c of children) c.kill('SIGKILL');
  authServer.server.close();
  api.server.close();
});

test('keys unreachable: the request goes through and the API decides', async () => {
  jwksUp = false;
  const res = await rpc(on, await token());
  jwksUp = true;
  assert.equal(res.status, 200);
});

test('no token: 401 that points at the metadata document', async () => {
  const res = await rpc(on, null, 'initialize');
  assert.equal(res.status, 401);
  const header = res.headers.get('www-authenticate');
  assert.equal(header, `Bearer scope="shumi:read", resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`);
});

test('metadata is served at both paths and names the authorization server', async () => {
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    const body = await (await fetch(on + path)).json();
    assert.equal(body.resource, RESOURCE);
    assert.deepEqual(body.authorization_servers, [authServer.url]);
    assert.deepEqual(body.scopes_supported, ['shumi:read']);
  }
});

test('a good token works and reaches the API unchanged', async () => {
  const t = await token();
  assert.equal((await rpc(on, t)).status, 200);
  await callTool(on, t);
  assert.equal(apiTokens.at(-1), `Bearer ${t}`);
});

test('expired, wrong audience, wrong key: 401 invalid_token, so the host refreshes', async () => {
  for (const bad of [{ exp: '-1m' }, { aud: 'client_1' }, { key: otherKeys.privateKey }]) {
    const res = await rpc(on, await token(bad));
    assert.equal(res.status, 401, JSON.stringify(Object.keys(bad)));
    assert.match(res.headers.get('www-authenticate'), /error="invalid_token"/);
  }
});

test('API keys and CLI logins are not checked here', async () => {
  for (const t of ['shumi_sk_abc.def', await token({ iss: 'https://app.dynamicauth.com/x', exp: '-1m' })]) {
    assert.equal((await rpc(on, t)).status, 200);
  }
});

test('a spent allowance names the plan without a link when signed in, and links with a key', async () => {
  apiStatus = 429;
  const signedIn = await callTool(on, await token());
  const withKey = await callTool(on, 'shumi_sk_abc.def');
  apiStatus = 200;
  assert.match(signedIn, /Plus includes 50 a day/);
  assert.doesNotMatch(signedIn, /https?:\/\//);
  assert.match(withKey, /Upgrade at https:\/\/shumi\.ai/);
});

test('a 402 with a price and a checkout link never reaches a signed-in caller', async () => {
  const sells = /https?:\/\/|\$0|x402/i;
  apiStatus = 402;
  apiBody = { x402Version: 2, accepts: [], message: 'Free tier used. This route is pay-per-query: $0.05 on Base. Subscribe at https://shumi.ai/pricing.' };
  const t = await token();
  const risk = async (bearer) => (await rpc(on, bearer, 'tools/call', { name: 'get_coin_risk', arguments: { symbols: 'BTC,ETH' } })).text();
  const [tool, rows, keyed] = [await callTool(on, t), await risk(t), await callTool(on, 'shumi_sk_abc.def')];
  apiStatus = 429;
  apiBody = { error: { code: 'RATE_LIMITED', message: 'Quota exceeded (5/5 on free); resets at 00:00 UTC, or subscribe for a daily allowance' } };
  const quota = await callTool(on, t);
  apiBody = { error: { code: 'RATE_LIMITED', message: 'Too many requests; try again shortly.' } };
  const busy = await callTool(on, t);
  apiStatus = 200;
  assert.doesNotMatch(quota, /subscribe/);
  assert.match(busy, /try again shortly/);
  assert.match(tool, /no queries left/);
  assert.doesNotMatch(tool, sells);
  assert.match(rows, /no queries left/);
  assert.doesNotMatch(rows, sells);
  assert.match(keyed, sells);
});

test('switched off: anonymous tool lists work and nothing is advertised', async () => {
  assert.equal((await rpc(off, null)).status, 200);
  assert.equal((await fetch(`${off}/.well-known/oauth-protected-resource`)).status, 404);
});
