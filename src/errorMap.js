import { ApiError } from './http-client.js';
import { defaultHint } from './hints.js';
import { currentRequest } from './request-context.js';

/**
 * Translate an ApiError (or any thrown error) into an MCP tool result with
 * `isError: true`. Mirrors the CLI's exit-code mapping (shumi-cli/src/lib/
 * exitCodes.js) but for MCP: instead of an exit code we hand the agent a
 * structured `{ error: { code, message, hint } }` payload so it can relay the
 * server's hint (e.g. "out of free queries — upgrade at …") to the user.
 *
 * We never swallow auth/billing failures — they carry the actionable hint.
 */

function codeForStatus(status) {
  if (status === 401 || status === 403) return 'AUTH_REQUIRED';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 402) return 'PAYMENT_REQUIRED';
  if (status >= 400 && status < 500) return 'UPSTREAM_4XX';
  if (status >= 500) return 'UPSTREAM_5XX';
  if (status === 0) return 'NETWORK';
  return 'INTERNAL';
}

/**
 * The message a caller may see. The API's quota messages quote prices, link to checkout or suggest a
 * bigger plan, which ChatGPT's app rules forbid in a tool answer, so callers who signed in from a host get a plain one.
 */
export function errorMessage(err) {
  const e = err?.body?.error;
  const message = (e && typeof e === 'object' && e.message) || (typeof e === 'string' && e) || err?.message || 'Request failed';
  const sells = err?.status === 402 || (err?.status === 429 && /https?:|\$\d|upgrade|subscribe/i.test(message));
  return sells && currentRequest()?.oauth ? 'This Shumi account has no queries left right now.' : message;
}

/** Build the structured error payload (also used to shape NLP errors uniformly). */
export function errorPayload(err) {
  const status = err instanceof ApiError ? err.status : undefined;
  const e = err?.body?.error;
  const fromBody = e && typeof e === 'object' ? e : null;

  const code = fromBody?.code || (status !== undefined ? codeForStatus(status) : 'INTERNAL');
  const message = errorMessage(err);
  const ownHint = status !== undefined ? defaultHint(status) : undefined;
  const hint = currentRequest()?.oauth ? ownHint : fromBody?.hint || ownHint;

  return { error: { code, message, ...(hint ? { hint } : {}) } };
}

/** Wrap a thrown error as an MCP `CallToolResult` with isError set. */
export function toMcpError(err) {
  return {
    content: [{ type: 'text', text: JSON.stringify(errorPayload(err), null, 2) }],
    isError: true,
  };
}
