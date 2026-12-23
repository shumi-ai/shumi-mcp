import http from 'node:http';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createHandler, sessionStartProperties } from './mcp-handler.js';
import { SERVER_VERSION } from './server.js';
import { runWithRequest } from './request-context.js';
import { resolveRequestToken } from './request-token.js';
import { initTelemetry, capture, shutdownTelemetry } from './telemetry.js';
import { primeFreeTier } from './free-tier.js';
import { challenge, createTokenCheck, metadataPaths, SCOPE } from './oauth.js';
import { AGENT_PHONEBOOK_PATH, agentPhonebookListing } from './agent-phonebook.js';

// Initialize PostHog once for the lifetime of the HTTP server (multi-tenant:
// each request is attributed to its own bearer token inside the tool handler).
initTelemetry('http');
primeFreeTier(); // fire-and-forget; the hint drops its numbers until it lands

/**
 * Remote transport — one `createMcpHandler` serving both protocol eras.
 *
 * Modern (protocol revision 2026-07-28) is stateless by construction: there is
 * no `initialize` handshake and no `Mcp-Session-Id`, so every request is
 * answered by a fresh server built from the factory below. Legacy 2025-era
 * clients are still served, via the handler's built-in `legacy: 'stateless'`
 * posture — the same factory, one instance per request, no session table. GET
 * and DELETE were session operations, so under stateless serving the handler
 * answers them 405.
 *
 * That is why `session-store.js` is gone rather than merely unused: with no
 * session id to key on there is nothing to store, and the idle-session reaper
 * it existed to provide (the OOM fix in #12) is moot when no state outlives a
 * request.
 *
 * Auth inherits the CLI model: each request carries `Authorization: Bearer
 * shumi_sk_*`, threaded to the upstream call through AsyncLocalStorage so
 * multiple users share one process safely. Server-side tiers/quota/x402 still
 * apply. With SHUMI_MCP_AUTH_SERVER set, hosts can also sign the user in (oauth.js); keys keep working.
 */

const PORT = Number(process.env.PORT || 8787);
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MCP_PATH = process.env.SHUMI_MCP_PATH || '/mcp';
const DOCS_URL = 'https://docs.shumi.ai/agents/mcp';
// Lock down in production by listing allowed browser origins (comma-separated).
// Empty = permissive (non-browser MCP clients send no Origin).
const ALLOWED_ORIGINS = (process.env.SHUMI_MCP_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Sign-in (OAuth). Setting the authorization server is the switch: it is advertised per RFC 9728, and a
// request without a token gets 401 instead of an anonymous tool list, which is what makes ChatGPT and
// Claude start the sign-in. Unset = API keys only.
const AUTH_SERVER = (process.env.SHUMI_MCP_AUTH_SERVER || '').replace(/\/+$/, '');
const PUBLIC_URL = (process.env.SHUMI_MCP_PUBLIC_URL || `http://localhost:${process.env.PORT || 8787}`).replace(/\/$/, '');

const RESOURCE = `${PUBLIC_URL}${MCP_PATH}`;
const METADATA_PATHS = metadataPaths(MCP_PATH);
const checkToken = AUTH_SERVER ? createTokenCheck({ issuer: AUTH_SERVER, audience: RESOURCE }) : null;

function protectedResourceMetadata() {
  return {
    resource: RESOURCE,
    authorization_servers: [AUTH_SERVER],
    bearer_methods_supported: ['header'],
    scopes_supported: [SCOPE],
    resource_name: 'Shumi',
    resource_documentation: DOCS_URL,
  };
}

// One handler for both eras (see mcp-handler.js for the era rules).
const mcpHandler = createHandler({
  onerror: (err) => process.stderr.write(`shumi-mcp(mcp): ${err?.stack || err}\n`),
});
const handleMcp = toNodeHandler(mcpHandler, {
  onerror: (err) => process.stderr.write(`shumi-mcp(adapter): ${err?.stack || err}\n`),
});

function originAllowed(origin) {
  if (!origin) return true; // non-browser clients omit Origin (DNS-rebinding N/A)
  if (ALLOWED_ORIGINS.length === 0) return true;
  return ALLOWED_ORIGINS.includes(origin);
}


// The handler can read the body itself, but then nothing bounds it. Read it
// here to keep the 4 MB cap and hand the parsed value over as `parsedBody`.
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Drop what was read and ignore the rest; the caller answers 413 and closes.
        chunks.length = 0;
        req.removeAllListeners('data');
        req.pause();
        return reject(Object.assign(new Error('payload too large'), { status: 413 }));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!size) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// Null for a request target or Host header that is not a valid URL ("//", for one).
function parseRequestUrl(req) {
  const base = `http://${req.headers.host || 'localhost'}`;
  return URL.canParse(req.url, base) ? new URL(req.url, base) : null;
}

/**
 * `mcp.session_started` for the HTTP transport.
 *
 * The `oninitialized` hook in server.js cannot serve this here: it hangs off
 * the `notifications/initialized` message, which under stateless serving is a
 * separate request answered by a different instance, so it never fires. The
 * event is captured at the transport edge instead, off the body we already
 * parse for the size cap. Which requests count as first contact — and what the
 * modern era does not tell us — is documented on sessionStartProperties().
 */
function captureSessionStart(body) {
  const props = sessionStartProperties(body, SERVER_VERSION);
  if (props) capture('mcp.session_started', props);
}

function writeJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function rpcError(res, status, message, id = null) {
  writeJson(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id });
}

async function handleRequest(req, res) {
  const url = parseRequestUrl(req);
  if (!url) return rpcError(res, 400, 'Bad request');

  if (url.pathname === '/health') {
    return writeJson(res, 200, { ok: true, server: 'shumi-mcp', stateless: true });
  }

  // RFC 9728 Protected Resource Metadata — only advertised once an AS is set.
  if (AUTH_SERVER && METADATA_PATHS.includes(url.pathname)) {
    return writeJson(res, 200, protectedResourceMetadata());
  }

  // Ownership proof for the Agent Phonebook directory (see agent-phonebook.js).
  if (url.pathname === AGENT_PHONEBOOK_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
    return writeJson(res, 200, agentPhonebookListing());
  }

  // MCP directories (brick.blue and others) link the bare host, so a browser or
  // crawler landing on / gets the setup docs instead of a JSON-RPC 404. Only
  // GET/HEAD: a client that POSTs to / is misconfigured and should see the error.
  if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(301, { Location: DOCS_URL });
    return res.end();
  }

  if (url.pathname !== MCP_PATH) {
    return rpcError(res, 404, 'Not found');
  }

  const token = resolveRequestToken(req, url);

  // With sign-in on, no token or a spent one gets a 401 that points at the metadata document, so the
  // host signs in or refreshes. API keys and CLI logins are not checked here, only upstream.
  const session = checkToken && token ? await checkToken(token) : { oauth: false };
  if (checkToken && (!token || session.invalid)) {
    res.setHeader('WWW-Authenticate', challenge(`${PUBLIC_URL}${METADATA_PATHS[1]}`, session.invalid));
    return rpcError(res, 401, session.invalid ? 'Sign-in expired' : 'Authentication required');
  }

  if (!originAllowed(req.headers.origin)) {
    return rpcError(res, 403, 'Origin not allowed');
  }

  try {
    const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
    // Attribution needs the caller's token, so capture inside the context.
    return await runWithRequest({ token, oauth: session.oauth, userId: session.userId }, () => {
      captureSessionStart(body);
      return handleMcp(req, res, body);
    });
  } catch (err) {
    if (err?.status && !res.headersSent) {
      if (err.status === 413) {
        res.setHeader('Connection', 'close');
        res.once('finish', () => req.destroy());
      }
      return rpcError(res, err.status, err.message);
    }
    throw err;
  }
}

// One bad request must never end the process, so nothing escapes this handler.
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    process.stderr.write(`shumi-mcp(http): ${err?.stack || err}\n`);
    if (!res.headersSent) rpcError(res, 500, 'Internal error');
    else res.destroy();
  });
});

server.listen(PORT, () => {
  process.stderr.write(`shumi-mcp: stateless MCP server on http://localhost:${PORT}${MCP_PATH}\n`);
});

// Flush queued analytics on shutdown (Render sends SIGTERM on deploy/scale).
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    server.close();
    await mcpHandler.close();
    await shutdownTelemetry();
    // A crash handler may already be flushing with exitCode 1; keep it.
    process.exit(process.exitCode ?? 0);
  });
}
