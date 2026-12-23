import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';

const serverPath = new URL('../src/http-server.js', import.meta.url).pathname;
let child;
let port;

before(async () => {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  port = probe.address().port;
  await new Promise((r) => probe.close(r));
  child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(port), SHUMI_TELEMETRY: '0', SHUMI_MCP_AUTH_SERVER: '' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    child.once('exit', () => reject(new Error('server exited at start')));
    child.stderr.on('data', (d) => String(d).includes('stateless MCP server on') && resolve());
  });
});
after(() => child.kill('SIGKILL'));

// Raw socket: fetch() would normalise the request target before sending it.
function send(text, body) {
  return new Promise((resolve) => {
    let out = '';
    const sock = net.connect(port, 'localhost', () => {
      sock.write(text);
      if (body) sock.write(body);
    });
    sock.setTimeout(5000, () => sock.destroy());
    sock.on('data', (d) => (out += d));
    sock.on('error', () => {});
    sock.on('close', () => resolve(out.split('\r\n')[0]));
  });
}
const alive = async () => assert.equal((await fetch(`http://localhost:${port}/health`)).status, 200);

test('a malformed request target gets a 400 and the server stays up', async () => {
  assert.match(await send('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), / 400 /);
  await alive();
});

test('a malformed Host header gets a 400 and the server stays up', async () => {
  assert.match(await send('GET /health HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n'), / 400 /);
  await alive();
});

test('a body over 4 MB gets a 413 and the server stays up', async () => {
  const size = 5 * 1024 * 1024;
  const head = `POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${size}\r\n\r\n`;
  assert.match(await send(head, Buffer.alloc(size, 'a')), / 413 /);
  await alive();
});

test('invalid JSON gets a 400', async () => {
  const res = await fetch(`http://localhost:${port}/mcp`, { method: 'POST', body: '{', headers: { 'content-type': 'application/json' } });
  assert.equal(res.status, 400);
});
