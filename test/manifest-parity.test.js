import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerTools } from '../src/tools/index.js';
import { createShumiServer } from '../src/server.js';

/**
 * Surface parity guard (spec: coinrotator-ai docs/specs/surface-parity.md, invariant 6).
 *
 * test/fixtures/manifest.json is a copy of the API manifest snapshot. `npm run manifest:sync` refreshes
 * it from coinrotator-ai main, so run it once coinrotator-ai#738 has landed.
 * Every string `surfaces.mcp` must resolve here: `tool`, `tool.param` (an input param of that
 * tool) or `resource:<uri>` (a registered resource). `{ exempt }` and `{ pending }` entries are
 * skipped but listed, so a gap stays visible in the test output.
 */

const manifest = JSON.parse(readFileSync(new URL('./fixtures/manifest.json', import.meta.url), 'utf8'));

function registeredTools() {
  const tools = new Map();
  registerTools({ registerTool: (name, config) => tools.set(name, config) });
  return tools;
}

function registeredResourceUris() {
  // McpServer keeps its resources in a private map keyed by URI; there is no public listing
  // without a transport round trip. The assertion fails loudly if that internal ever moves.
  const map = createShumiServer()._registeredResources;
  assert.ok(map && typeof map === 'object', 'McpServer no longer exposes _registeredResources; update this test');
  return new Set(Object.keys(map));
}

function unresolved(routes, tools, resources) {
  const bad = [];
  for (const r of routes) {
    const v = r.surfaces?.mcp;
    if (typeof v !== 'string') continue;
    if (v.startsWith('resource:')) {
      if (!resources.has(v.slice('resource:'.length))) bad.push(`${r.path}: resource ${v}`);
      continue;
    }
    const [tool, param] = v.split('.');
    const cfg = tools.get(tool);
    if (!cfg) bad.push(`${r.path}: tool ${tool}`);
    else if (param && !(param in cfg.inputSchema)) bad.push(`${r.path}: ${tool} has no input param "${param}"`);
  }
  return bad;
}

test('every string surfaces.mcp in the manifest resolves to a tool, tool param or resource', () => {
  const bad = unresolved(manifest.routes, registeredTools(), registeredResourceUris());
  assert.deepEqual(bad, [], `unresolved surfaces.mcp entries:\n  ${bad.join('\n  ')}`);
});

test('every manifest route declares surfaces.mcp; exempt and pending are listed, not silent', (t) => {
  const skipped = [];
  for (const r of manifest.routes) {
    const v = r.surfaces?.mcp;
    assert.ok(v, `${r.path} has no surfaces.mcp`);
    if (typeof v !== 'string') skipped.push(`${r.path}: ${v.exempt ? `exempt (${v.exempt})` : `pending (${v.pending})`}`);
  }
  if (skipped.length) t.diagnostic(`skipped ${skipped.length}:\n  ${skipped.join('\n  ')}`);
});

test('the parity check itself detects a renamed entry', () => {
  const routes = [
    { path: '/x', surfaces: { mcp: 'get_fast_movez' } },
    { path: '/y', surfaces: { mcp: 'get_prices.nope' } },
    { path: '/z', surfaces: { mcp: 'resource:shumi://nope' } },
  ];
  assert.equal(unresolved(routes, registeredTools(), registeredResourceUris()).length, 3);
});
