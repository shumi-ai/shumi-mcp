import { z } from 'zod';
import { apiGet, apiSend } from '../http-client.js';
import { errorPayload } from '../errorMap.js';
import { unwrap, result, safe } from './util.js';

/**
 * Alert tools: the agent sets, lists, pauses and cancels condition alerts on
 * the user's Shumi account. Fires are delivered by the Shumi Telegram bot to
 * the chat the account linked, so an alert keeps working after the agent's
 * session ends.
 *
 * Each tool maps 1:1 to a coinrotator-ai `/api/cli/alerts*` route (the routes
 * the CLI and web chat share). The server owns the rule language, validation
 * and plan limits (lib/alerts/rule.js): this file describes the shape so the
 * model can write a rule, and relays the server's message when a rule is
 * refused. Alert routes are account state, never metered.
 */

// ── Rule shape ─────────────────────────────────────────────────────────────
// Kept loose on purpose: the server validates and its error names the fix
// ("unknown metric …; known: …"). A strict copy here would drift from it.

export const RULE_GUIDE = [
  'A rule is JSON: { name?, scope, when, fire?, expires?, position? }.',
  'scope: { kind: "coin", coin: "<coin id>" } or { kind: "watchlist", coins: ["<coin id>", ...] }. Plus and Pro also allow { kind: "top", n }, { kind: "category", value } and { kind: "exchange", value } (up to rank 300 on Plus, 1000 on Pro). Only Pro allows { kind: "market" }.',
  'Coin ids are CoinRotator ids (e.g. "bitcoin", "solana"), never tickers: always get them from resolve_coin first. The server does not yet reject an unknown id, so an alert on a ticker or a wrong id is saved and never fires.',
  'when: one condition { metric, op, value, window? }, or { all: [...] }, { any: [...] }, { not: {...} }, at most 3 deep.',
  'Number metrics take >, <, >=, <=, crosses_above, crosses_below. State metrics take ==, !=, becomes, leaves.',
  'Common metrics: price (USD); price.change (window 4h, 24h or 7d, in %); trend.daily, trend.weekly, trend.4h (UP, DOWN, HODL); trend.daily.usd (UP, DOWN: the USD SuperTrend break itself); trend.daily.days (streak length); funding.apr and funding.apr_24h (APR %); oi.change_24h_pct; stretch.x; price.vs_30d_high_pct; sentiment.stance; unlock.next_days; notice.listing (window 1h, 6h or 24h). The server lists every metric when one is unknown.',
  'fire: { mode: "crossing" } (default: fires each time the condition turns true), { mode: "once" }, or { mode: "every", cooldown: "1h" }.',
  'expires: a date (YYYY-MM-DD) or ISO time in the future.',
  'position (Plus and up): { coin, entry, since: "YYYY-MM-DD", side: "long"|"short" } with exit conditions such as { trailing_stop_pct: 15 }, { ladder: [10, 25] }, { trend_against: "daily" }; leave scope out.',
].join('\n');

const RULE_SCHEMA = z
  .object({
    name: z.string().max(80).optional().describe('Short label the user will see in Telegram and in list_alerts.'),
    scope: z
      .object({
        kind: z.enum(['coin', 'watchlist', 'market', 'top', 'category', 'exchange']),
        coin: z.string().optional().describe('Coin id for kind "coin".'),
        coins: z.array(z.string()).optional().describe('Coin ids for kind "watchlist".'),
        value: z.string().optional().describe('Category or exchange name.'),
        n: z.number().int().optional().describe('How many top coins for kind "top".'),
      })
      .passthrough()
      .optional(),
    when: z.record(z.string(), z.unknown()).describe('The condition tree. See the tool description.'),
    fire: z
      .object({ mode: z.enum(['crossing', 'once', 'every']).optional(), cooldown: z.string().optional() })
      .passthrough()
      .optional(),
    expires: z.string().optional(),
    position: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const ALERT_ID = z.union([z.string(), z.number()]).describe('The alert id from list_alerts or create_alert.');

// ── Errors ─────────────────────────────────────────────────────────────────

/**
 * errorPayload's default 402 hint is about query quota ("you've used your free
 * queries"). An alert refused with PLAN_LIMIT is about the plan's alert caps,
 * so give the agent a hint that matches, and keep the server's details
 * (limit, used, max) for it to relay.
 */
export function alertErrorPayload(err) {
  const payload = errorPayload(err);
  const body = err?.body?.error;
  const details = body && typeof body === 'object' ? body.details : undefined;
  if (payload.error.code === 'PLAN_LIMIT') {
    const full = details?.reason === 'limit' && details?.used != null && details?.max != null;
    payload.error.hint = full
      ? 'The plan allows no more active alerts. Offer to cancel one (list_alerts, then update_alert with action "cancel"), or upgrade at https://shumi.ai/pricing.'
      : 'This rule needs a higher plan. Tell the user what the plan does not include; upgrade at https://shumi.ai/pricing.';
  } else if (payload.error.code === 'RATE_LIMITED' || err?.status === 429) {
    payload.error.hint = 'Too many alert checks this minute. Wait a minute, then try again.';
  } else if (err?.status === 401 || payload.error.code === 'AUTH_REQUIRED') {
    payload.error.hint = 'Alerts belong to a Shumi account. Set a Shumi key (SHUMI_TOKEN); create one free at https://shumi.ai/api.';
  }
  if (details) payload.error.details = details;
  return payload;
}

function toAlertError(err) {
  return { content: [{ type: 'text', text: JSON.stringify(alertErrorPayload(err), null, 2) }], isError: true };
}

// ── Tools ──────────────────────────────────────────────────────────────────

const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const UPDATE_ROUTE = {
  pause: (id) => ({ method: 'POST', route: `alerts/${id}/pause` }),
  resume: (id) => ({ method: 'POST', route: `alerts/${id}/resume` }),
  cancel: (id) => ({ method: 'DELETE', route: `alerts/${id}` }),
};

/** Tell the agent what to do when the account has no Telegram chat to deliver to. */
export function summarizeCreate(d) {
  const a = d?.alert || {};
  const head = `Alert #${a.id ?? '?'} "${a.name ?? 'alert'}" is ${a.state ?? 'saved'} on the ${d?.plan ?? 'current'} plan.`;
  if (d?.telegramLinked === false) {
    return `${head} No Telegram chat is linked, so it will fire but nobody is told. Call link_telegram and give the user the command it returns.`;
  }
  return `${head} Fires go to the user's linked Telegram chat.`;
}

export const ALERT_TOOLS = [
  {
    name: 'check_alert',
    title: 'Check an alert rule',
    description: `Validate an alert rule and evaluate it once on live data, without saving it. Returns whether it matches right now, whether it would fire the moment it is armed, and how many coins it watches. Use it before create_alert to catch a mistake and to tell the user what to expect. At most 6 checks a minute.\n\n${RULE_GUIDE}`,
    inputSchema: { rule: RULE_SCHEMA },
    annotations: { ...READ, idempotentHint: true },
    build: ({ rule }) => ({ method: 'POST', route: 'alerts/check', body: { rule } }),
    summarize: (d) =>
      `Rule is valid on the ${d.plan} plan; watches ${d.members} coin(s); matches now: ${d.matchesNow ? 'yes' : 'no'}${d.firesOnArm ? '; it would fire as soon as it is armed' : ''}.`,
  },
  {
    name: 'create_alert',
    title: 'Set an alert',
    description: `Save an alert rule on the user's Shumi account. Shumi checks it every minute and sends each fire to the user's linked Telegram chat, including after this session ends. Only call it after the user has agreed to the exact alert. Do not retry a failed or timed-out create without calling list_alerts first: it may already exist.\n\n${RULE_GUIDE}`,
    inputSchema: { rule: RULE_SCHEMA },
    annotations: WRITE,
    build: ({ rule }) => ({ method: 'POST', route: 'alerts', body: { rule, via: 'mcp' } }),
    summarize: summarizeCreate,
  },
  {
    name: 'list_alerts',
    title: 'List alerts',
    description: "The user's alerts with their id, name, state (armed, paused, done, expired; revoked = cancelled) and rule, plus their plan.",
    inputSchema: {},
    annotations: READ,
    build: () => ({ method: 'GET', route: 'alerts' }),
    summarize: (d) => {
      const live = (d.alerts || []).filter((a) => a.state !== 'revoked');
      return `${live.length} alert(s) on the ${d.plan} plan.`;
    },
  },
  {
    name: 'update_alert',
    title: 'Pause, resume or cancel an alert',
    description:
      'Pause an alert (it stops checking), resume a paused one, or cancel one for good. Cancel cannot be undone: confirm with the user first.',
    inputSchema: {
      id: ALERT_ID,
      action: z.enum(['pause', 'resume', 'cancel']),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    build: ({ id, action }) => UPDATE_ROUTE[action](encodeURIComponent(String(id))),
  },
  {
    name: 'list_alert_fires',
    title: 'Recent alert fires',
    description: "The user's alert fires from the last 30 days, newest first: which alert, when, the message Shumi sent, and whether Telegram delivered it.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).optional().describe('How many fires (default 20).'),
    },
    annotations: READ,
    build: ({ limit }) => ({ method: 'GET', route: 'alerts/fires', query: { limit } }),
    summarize: (d) => `${(d.fires || []).length} recent fire(s).`,
  },
  {
    name: 'link_telegram',
    title: 'Link Telegram for alert delivery',
    description:
      'Get a one-time code that links a Telegram chat to this Shumi account, so alerts reach it. Give the user the returned "send" command to send to the Shumi bot (@SHUMINOTEbot) in Telegram. The code expires in about 15 minutes, and a new code replaces the old one.',
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    build: () => ({ method: 'POST', route: 'alerts/link-code' }),
    summarize: (d) => `Send this to @SHUMINOTEbot in Telegram within ${d.expiresInMinutes} minutes: ${d.send}`,
  },
];

/** Run one alert tool call. Exported for tests (inject `get` / `send`). */
export async function runAlertTool(def, args, { get = apiGet, send = apiSend } = {}) {
  try {
    const { method, route, query, body } = def.build(args || {});
    const env = method === 'GET' ? await get(route, query || {}) : await send(method, route, body);
    const data = unwrap(env);
    return result(data, {
      summary: def.summarize ? safe(def.summarize, data) : undefined,
      meta: env?.meta,
    });
  } catch (err) {
    return toAlertError(err);
  }
}

export function registerAlertTools(server, outputSchema) {
  for (const def of ALERT_TOOLS) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.inputSchema,
        outputSchema,
        annotations: def.annotations,
      },
      async (args = {}) => runAlertTool(def, args),
    );
  }
}
