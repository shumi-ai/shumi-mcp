/**
 * Small helpers shared by tool handlers: unwrap the server envelope, apply
 * client-side token-saving filters (mirrors the CLI's --top/--fields in
 * shumi-cli/src/lib/typedCmd.js), and shape the MCP result.
 */

/** Unwrap the `{ data, meta }` envelope to its payload, keeping `meta` aside. */
export function unwrap(env) {
  if (env && typeof env === 'object' && 'data' in env) return env.data;
  return env;
}

function pick(obj, keep) {
  const out = {};
  for (const k of keep) if (k in obj) out[k] = obj[k];
  return out;
}

function fieldSet(fields) {
  return new Set(
    String(fields)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * What `fields` can and cannot do to this payload. Returns undefined when it
 * applies normally, otherwise a one-line note for the summary.
 *
 * `fields` whitelists TOP-LEVEL keys. Before this check, a name that sat one
 * level down (`fields: "price"` on `{ prices: {...}, ts }`) or that did not
 * exist returned `{}` with no explanation, and on a list of plain names it was
 * silently ignored. Now a request that would keep nothing keeps everything and
 * says which keys exist.
 */
export function fieldsNote(data, fields) {
  if (!fields) return undefined;
  const keep = fieldSet(fields);
  if (!keep.size) return undefined;
  const asked = [...keep].join(', ');
  if (Array.isArray(data)) {
    const rows = data.filter((r) => r && typeof r === 'object' && !Array.isArray(r));
    if (!data.length) return undefined;
    if (!rows.length) return `[fields ignored: rows here are plain values, not objects, so there is nothing to select.]`;
    if (rows.some((r) => [...keep].some((k) => k in r))) return undefined;
    return `[fields ignored: no row has ${asked}. Row keys: ${Object.keys(rows[0]).slice(0, 25).join(', ')}.]`;
  }
  if (data && typeof data === 'object') {
    if ([...keep].some((k) => k in data)) return undefined;
    return `[fields ignored: ${asked} is not a top-level key here. Top-level keys: ${Object.keys(data).slice(0, 25).join(', ')}.]`;
  }
  return undefined;
}

/**
 * --top / --fields equivalents. `top` slices an array (or the first
 * array-valued field of an object); `fields` whitelists top-level keys. A
 * `fields` value that would keep nothing is not applied (see `fieldsNote`).
 */
export function applyFilters(data, { top, fields } = {}) {
  let d = data;
  if (top && Array.isArray(d)) {
    d = d.slice(0, top);
  } else if (top && d && typeof d === 'object') {
    for (const k of Object.keys(d)) {
      if (Array.isArray(d[k])) {
        d = { ...d, [k]: d[k].slice(0, top) };
        break;
      }
    }
  }
  if (fields && !fieldsNote(d, fields)) {
    const keep = fieldSet(fields);
    if (Array.isArray(d)) {
      d = d.map((row) => (row && typeof row === 'object' ? pick(row, keep) : row));
    } else if (d && typeof d === 'object') {
      d = pick(d, keep);
    }
  }
  return d;
}

/**
 * Make `structuredContent` pass the tool's declared output schema, so a type
 * drift upstream costs one field and not the whole answer.
 *
 * The SDK validates structuredContent against outputSchema and fails the call
 * when it does not match. `get_coin_historical` went down that way: the schema
 * said `fundingRate` is a string, the backend sends a number whenever futures
 * data exists, and the caller got "Output validation error" in place of data.
 *
 * On a mismatch this removes the offending leaves from structuredContent only
 * and lists them in `meta._schema_mismatch`. The text block keeps the full
 * payload, so nothing is lost for the model. A mismatch that has no removable
 * path (the payload root is the wrong type) is left for the SDK to report.
 *
 * `schema` is a zod object for the whole envelope. Returns
 * `{ structuredContent, mismatches }`; `mismatches` is undefined when valid.
 */
export function conformStructured(schema, structuredContent) {
  let current = structuredContent;
  const removed = [];
  for (let pass = 0; pass < 5; pass++) {
    const parsed = schema.safeParse(current);
    if (parsed.success) break;
    const paths = parsed.error.issues.map((i) => i.path).filter((path) => path.length >= 2 && path[0] === 'data');
    if (!paths.length) return { structuredContent, mismatches: undefined };
    current = structuredClone(current);
    for (const path of paths) {
      let node = current;
      for (const key of path.slice(0, -1)) node = node?.[key];
      const last = path[path.length - 1];
      if (node && typeof node === 'object' && !Array.isArray(node) && last in node) {
        delete node[last];
        removed.push(path.slice(1).join('.'));
      } else if (Array.isArray(node)) {
        // A wrong-typed array element: drop the whole list it sits in.
        let parent = current;
        for (const key of path.slice(0, -2)) parent = parent?.[key];
        const listKey = path[path.length - 2];
        if (parent && typeof parent === 'object' && !Array.isArray(parent)) {
          delete parent[listKey];
          removed.push(path.slice(1, -1).join('.'));
        }
      }
    }
  }
  if (!removed.length || !schema.safeParse(current).success) return { structuredContent, mismatches: undefined };
  const mismatches = [...new Set(removed)];
  return {
    structuredContent: { ...current, meta: { ...(current.meta || {}), _schema_mismatch: mismatches } },
    mismatches,
  };
}

/**
 * Context guard: bound how much any single tool result can put into a model's
 * context window.
 *
 * `top` bounds the NUMBER of rows, which is no protection at all when one row is
 * enormous. Measured against production: `get_market_sentiment` returned 885 KB
 * — roughly 227k tokens, more than most context windows hold — and 838 KB of it
 * was a single `sources` array of 4,569 provenance links hanging off the first of
 * 22 rows. `get_signal` and `get_coin_sentiment` carried the same array at ~265 KB.
 * A trader asking "how does the market feel?" wants the one-paragraph summary and
 * the stance; nobody wants 4,569 URLs, and no agent survives being handed them.
 *
 * So arrays are capped at every depth, not just the top level. The ROW list (the payload itself,
 * or its first array) is what the caller asked for: it follows `maxRows`, and lists nested inside
 * the rows are shortened before any row is dropped. It used to be the other way round for large
 * answers: one cap applied to every list, so four coins of `get_coin_risk` became one, and
 * `top: 200` still returned 50. What was dropped
 * is reported in `meta._truncated` rather than being silently swallowed — the
 * model is told the data was abridged and by how much, so it can narrow with
 * `fields` or a symbol instead of assuming it saw everything.
 *
 * The byte ceiling is ~10k tokens. That is deliberately tight: it is a per-CALL
 * budget, and an agent answering one trading question may make several. A 50-item
 * cap alone left market sentiment at 59 KB (~15k tokens) because 22 rows each kept
 * 50 sources — the ceiling is what actually forces those lists down.
 *
 * Both limits are env-tunable for self-hosters who really do want the firehose.
 */
const MAX_ARRAY_ITEMS = Number(process.env.SHUMI_MCP_MAX_ARRAY_ITEMS) || 50;
export const MAX_RESPONSE_BYTES = Number(process.env.SHUMI_MCP_MAX_RESPONSE_BYTES) || 40_000;
const MAX_STRING_CHARS = 4000;

// The list `top` applies to: the payload itself, or the first array-valued key of an object.
function rowListPath(data) {
  if (Array.isArray(data)) return '';
  if (!data || typeof data !== 'object') return null;
  return Object.keys(data).find((k) => Array.isArray(data[k])) ?? null;
}

function capArrays(value, caps, dropped, path = '') {
  if (Array.isArray(value)) {
    const maxItems = path === caps.rowPath ? caps.rows : caps.nested;
    if (value.length > maxItems) dropped.push({ path: path || 'data', kept: maxItems, of: value.length });
    return value.slice(0, maxItems).map((v, i) => capArrays(v, caps, dropped, `${path}[${i}]`));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = capArrays(v, caps, dropped, path ? `${path}.${k}` : k);
    return out;
  }
  return value;
}

function capStrings(value) {
  if (typeof value === 'string') return value.length > MAX_STRING_CHARS ? `${value.slice(0, MAX_STRING_CHARS)}…[truncated]` : value;
  if (Array.isArray(value)) return value.map(capStrings);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = capStrings(v);
    return out;
  }
  return value;
}

const sizeOf = (value) => Buffer.byteLength(JSON.stringify(value) ?? '');

/**
 * Returns `{ data, truncated, oversized }`. `truncated` is undefined when nothing was
 * dropped, so an untouched response carries no extra noise. `oversized` is true when the byte
 * ceiling, and not `maxRows`, decided what was dropped.
 */
export function boundPayload(data, { maxRows = MAX_ARRAY_ITEMS } = {}) {
  const rowPath = rowListPath(data);
  const cut = (rows, nested) => {
    const dropped = [];
    const out = capArrays(data, { rowPath, rows, nested }, dropped);
    return { data: out, dropped, fits: sizeOf(out) <= MAX_RESPONSE_BYTES };
  };
  const done = ({ data: out, dropped }, oversized) =>
    (dropped.length ? { data: out, truncated: dropped, oversized } : { data: out });

  const nestedCaps = [MAX_ARRAY_ITEMS, 20, 10, 5].filter((n) => n <= MAX_ARRAY_ITEMS);
  for (const nested of nestedCaps) {
    const attempt = cut(maxRows, nested);
    if (attempt.fits) return done(attempt, nested !== nestedCaps[0]);
  }
  // Every row is as short as its lists allow. Keep as many rows as fit.
  const total = rowPath === null ? 0 : (rowPath === '' ? data : data[rowPath]).length;
  for (const nested of [Math.min(5, MAX_ARRAY_ITEMS), 1]) {
    let lo = 0;
    let hi = Math.min(maxRows, total);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (cut(mid, nested).fits) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0) return done(cut(lo, nested), true);
  }
  // Pathological: still oversized with one item per array, so the bulk is in
  // strings rather than lists. Clip those too rather than ship a payload that
  // cannot be read.
  const last = cut(1, 1);
  return {
    data: capStrings(last.data),
    truncated: last.dropped.length ? last.dropped : [{ path: 'data', kept: 0, of: 0, reason: 'oversized strings clipped' }],
    oversized: true,
  };
}

/**
 * How to get the rest, naming only parameters that help here. `narrow` is the tool's own way to
 * ask for less (e.g. "filter by type or dex").
 */
function restHint(data, { oversized, isRows }, { top, fields, narrow } = {}) {
  // `top` counts rows; nothing lengthens a list inside one.
  if (!isRows) return 'Those lists are shortened to keep the answer readable.';
  if (!oversized) return top ? 'Set top for more.' : 'This tool cannot return the rest.';
  // On an object `fields` picks top-level keys, which does not make its rows smaller.
  const ways = [fields && Array.isArray(data) && 'use fields to keep fewer columns', narrow].filter(Boolean);
  return `Size limit reached${ways.length ? `; ${ways.join(', or ')}` : ''}.`;
}

/**
 * Build an MCP CallToolResult with BOTH a text block (compact JSON, optionally
 * led by a one-line summary — for clients/models without structured support and
 * for backward compatibility) AND `structuredContent` (the typed envelope, for
 * clients that consume structured output). Compact, not pretty-printed, to save
 * tokens on every call. `structuredContent` is always an object so it validates
 * against the permissive shared output schema.
 */
export function result(data, { summary, meta, maxRows, hint } = {}) {
  const { data: bounded, truncated, oversized } = boundPayload(data, { maxRows });
  const json = JSON.stringify(bounded);
  const lines = [];
  if (summary) lines.push(summary);
  if (truncated) {
    // Say it in the text block too: a model reading only `content` would
    // otherwise treat an abridged list as the complete one. The row list comes
    // first, since a missing row matters more than a shortened list inside one.
    const rowPath = rowListPath(data) || 'data';
    const rowCut = truncated.find((t) => t.path === rowPath);
    const lead = rowCut || truncated.reduce((a, b) => (b.of > a.of ? b : a));
    lines.push(`[abridged: ${lead.path} kept ${lead.kept} of ${lead.of}${truncated.length > 1 ? `, +${truncated.length - 1} more list(s)` : ''}. ${restHint(data, { oversized, isRows: Boolean(rowCut) }, hint)}]`);
  }
  const text = lines.length ? `${lines.join('\n')}\n${json}` : json;
  const fullMeta = truncated ? { ...(meta || {}), _truncated: truncated } : meta;
  const structuredContent = fullMeta === undefined ? { data: bounded } : { data: bounded, meta: fullMeta };
  return { content: [{ type: 'text', text }], structuredContent };
}

/** Run a summarizer defensively — a formatting bug must never fail the tool. */
export function safe(fn, data) {
  try {
    return fn(data);
  } catch {
    return undefined;
  }
}
