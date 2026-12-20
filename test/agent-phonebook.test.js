import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { AGENT_PHONEBOOK_PATH, agentPhonebookListing } from '../src/agent-phonebook.js';

test('the listing names one MCP agent on the host that serves the file', () => {
  const { agents, ...rest } = agentPhonebookListing();
  assert.deepEqual(rest, {}, 'no report key or other top-level field');
  assert.equal(agents.length, 1);
  const [a] = agents;
  assert.equal(a.protocol, 'mcp');
  // The directory rejects an endpoint on another host than the file's.
  assert.equal(new URL(a.endpoint).host, 'mcp.shumi.ai');
  assert.equal(a.homepage, 'https://shumi.ai');
  assert.ok(!('contact' in a) && !('agc_worker' in a));
});

async function freePort() {
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('the hosted server serves the file without a key, and only on GET/HEAD', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [new URL('../src/http-server.js', import.meta.url).pathname], {
    env: { ...process.env, PORT: String(port), SHUMI_TELEMETRY: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const guard = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    await new Promise((resolve, reject) => {
      child.stderr.on('data', (d) => String(d).includes('stateless MCP server on') && resolve());
      child.on('exit', (c) => reject(new Error(`server exited ${c}`)));
    });
    const base = `http://127.0.0.1:${port}`;
    const res = await fetch(base + AGENT_PHONEBOOK_PATH);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await res.json(), agentPhonebookListing());
    const post = await fetch(base + AGENT_PHONEBOOK_PATH, { method: 'POST', body: '{}' });
    assert.equal(post.status, 404);
  } finally {
    clearTimeout(guard);
    child.kill('SIGTERM');
  }
});
