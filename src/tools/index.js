import { z } from 'zod';
import { apiGet, askQuery, ApiError } from '../http-client.js';
import { errorMessage, toMcpError } from '../errorMap.js';
import { capture } from '../telemetry.js';
import { unwrap, applyFilters, fieldsNote, conformStructured, result, MAX_RESPONSE_BYTES } from './util.js';
import { canonicalCategory, rowsOf } from './scanResolve.js';
import { ALERT_TOOLS, registerAlertTools } from './alerts.js';

/**
 * Tool registry for the Shumi MCP server. Each typed tool maps 1:1 to a
 * coinrotator-ai `/api/cli/*` route (the same routes the shumi CLI calls), so
 * gating/tiers/x402 apply server-side unchanged. Tools are outcome-named, use
 * enum'd params where the CLI does, and are flagged read-only.
 *
 * `TYPED_TOOLS` is also consumed by the `shumi://capabilities` resource so the
 * data surface is described in exactly one place.
 */

const INTERVAL = z.enum(['1d', '1w']).describe('Trend interval: 1d (daily) or 1w (weekly).');

// Default cap on list-returning tools so a naive call can't dump the whole
// universe into the model's context (token cost). Callers raise/lower via `top`.
const DEFAULT_LIST_CAP = Number(process.env.SHUMI_MCP_MAX_ARRAY_ITEMS) || 50;

export const FUNDING_MOMENTUM_DESCRIPTION =
  'Perpetual funding-rate positioning context, market-wide or for one symbol. APR is already in percent units (1.7 = 1.7%). Positive funding means longs pay and shorts receive; negative funding means shorts pay and longs receive. Rates are one venue\'s own, named in `source` (Hyperliquid, or Variational where Hyperliquid lists no contract); get_coin_risk quotes the average across all venues, so the two can differ, even in sign. Name the source when you quote one. Funding is context only, not a standalone directional, timing, or entry signal.';

export const COIN_RISK_DESCRIPTION =
  'Bundled risk context for one or more coins: price, funding APR, deterministic funding_paying_side, funding_receiving_side, carry_if_long and carry_if_short fields, daily/weekly trend, sentiment stance, and BTC correlation. `funding_apr` is the average across all venues when `funding_source` is hourly_aggregate, otherwise the named venue\'s own rate. Funding applies to perpetual positions only; spot positions neither pay nor receive it. Relay the carry fields exactly rather than inferring direction from crowding. The best single tool for "should I be worried about X".';

// Permissive shared output schema. The server's `{ data, meta }` envelope is
// always a JSON object, so this validates while we leave the inner data shape
// open. Per-tool tightening is a fast-follow once we capture live payloads.
/** The envelope, with `data` typed for the tools we have a verified shape for. */
function outputSchemaFor(toolName) {
  const dataSchema = DATA_SCHEMAS[toolName];
  return dataSchema ? { ...SHARED_OUTPUT_SCHEMA, data: dataSchema } : SHARED_OUTPUT_SCHEMA;
}

/**
 * Last step of every typed tool: make the structured half of the answer pass
 * the declared output schema (see `conformStructured`). A mismatch is reported
 * to telemetry by field path only, never by value.
 */
export function conformResult(toolName, res) {
  if (!DATA_SCHEMAS[toolName] || !res?.structuredContent) return res;
  const { structuredContent, mismatches } = conformStructured(z.object(outputSchemaFor(toolName)), res.structuredContent);
  if (!mismatches) return res;
  capture('mcp.output_schema_mismatch', { tool_name: toolName, paths: mismatches.slice(0, 20) });
  return { ...res, structuredContent };
}

const SHARED_OUTPUT_SCHEMA = {
  data: z.unknown().describe('The tool payload, unwrapped from the CLI envelope.'),
  meta: z.unknown().optional().describe('Envelope metadata. Carries `_truncated` when a list was abridged to fit the response budget.'),
};

/**
 * A list of coin symbols, accepted either as an array or as a comma-separated
 * string, and normalised to an array.
 *
 * `get_coin_risk` took `symbols` as an array while `get_prices` took the same
 * parameter name as a comma-separated string. A model that learned the shape
 * from one tool sent it to the other and got a validation error, for a
 * parameter meaning exactly the same thing in both. Rather than pick a winner
 * and break whichever callers learned the other, both now accept both.
 */
const SYMBOL_LIST = z
  .union([z.array(z.string().min(1)), z.string().min(1)])
  .transform((v) => (Array.isArray(v) ? v : v.split(',').map((t) => t.trim()).filter(Boolean)));

// The two NLP tools return prose, not an envelope, so SHARED_OUTPUT_SCHEMA does
// not describe them. They shipped with no outputSchema at all, which left them
// the only tools a host could not introspect — it had to guess that the payload
// was an answer string. Declaring a schema also obliges every non-error return
// to carry structuredContent, which is why answerResult() exists rather than the
// two ad-hoc returns that were here before.
const ANSWER_OUTPUT_SCHEMA = {
  answer: z.string().optional().describe('The synthesized natural-language answer. Absent only when the engine produced no prose.'),
  steps: z.unknown().optional().describe('Raw engine steps. Present only as a fallback when `answer` is absent.'),
};

/**
 * Shape an NLP engine response for both content-only and structured hosts.
 *
 * `answer` is optional rather than required because the engine can legitimately
 * return steps with no prose, and filling `answer` with a JSON blob to satisfy a
 * required field would hand the caller a string that is not an answer.
 */
function answerResult(res) {
  const text = res?.text;
  if (text) return { content: [{ type: 'text', text }], structuredContent: { answer: text } };
  const steps = res?.steps ?? res;
  return { content: [{ type: 'text', text: JSON.stringify(steps) }], structuredContent: { steps } };
}

/**
 * The current trend lives in `currentTrend`, computed server-side from the last COMPLETE day.
 * `trends` is the run history, and its last row used to be read as "the trend now" — which
 * during the 00:20–01:30 UTC cron window was a half-written day. Older backends do not send
 * `currentTrend`, hence the fallback sentence.
 */
export const LOOKUP_COIN_DESCRIPTION =
  'Look up a single coin and its core metrics (price, trend, metadata) by symbol, name, CoinGecko/internal id, or on-chain contract address. ' +
  'Read the coin\'s CURRENT trend from `currentTrend` ({ trend: UP|DOWN|HODL, since, days, asOf, incompleteDayExcluded }; `currentTrendWeekly` when present is the weekly one), not from the last row of `trends` — `trends` is the history of past trend runs. ' +
  'Quote it as "<trend> since <since> (<days> days, as of <asOf>)". Only when `currentTrend` is absent, fall back to the last `trends` row.';

/**
 * `/api/coins/filter` sort keys. change24h / change7d answer movers questions ("what's pumping",
 * "top gainers/losers today / this week").
 */
export const SCAN_SORT_FIELDS = ['marketCap', 'change24h', 'change7d', 'streak', 'price'];

export const SCAN_COINS_DESCRIPTION =
  'Filter the tracked universe by trend direction, category and market-cap band, and sort the result. ' +
  'For movers questions ("what\'s pumping", "top gainers/losers today", "biggest movers") use sort_by="change24h" ("change7d" for the week) — sort_order="desc" for gainers, "asc" for losers — ' +
  'and quote each row\'s change from the row itself (`change_24h_pct` / `change_7d_pct`, or `change24h` / `change7d`). With the default marketCap sort rows are plain coin names; ' +
  'a change sort may return `{ rows: [...] }` with a coverage summary instead of a bare list. ' +
  'Pass ONE category per call; the server ignores case and punctuation ("meme", "Layer 2" and "DeFi" all work) and rejects an unknown name with close matches (list_categories has the names). ' +
  'There is no exchange filter yet: `exchange` is rejected with an explanation, because the only venue data behind this scan is spot listings. Do not present a scan as "coins on <exchange>". ' +
  'An empty result means no coin matched all the filters.';

export const TYPED_TOOLS = [
  {
    name: 'lookup_coin',
    title: 'Look up a coin',
    description: LOOKUP_COIN_DESCRIPTION,
    inputSchema: {
      by: z.enum(['symbol', 'name', 'id', 'contract']).default('symbol').describe('How `identifier` is interpreted.'),
      identifier: z.string().min(1).describe('The symbol (BTC), name (Bitcoin), id (bitcoin), or contract address.'),
      chain: z
        .string()
        .optional()
        .describe('Chain for contract lookups (ethereum, bsc, solana, base, …). Required when by="contract".'),
    },
    build: ({ by, identifier, chain }) => {
      const id = encodeURIComponent(identifier);
      switch (by) {
        case 'name':
          return { route: `coin/by-name/${id}` };
        case 'id':
          return { route: `coin/by-id/${id}` };
        case 'contract':
          if (!chain) throw new ApiError(400, { error: { code: 'BAD_REQUEST', message: 'chain is required when by="contract".' } });
          return { route: `coin/by-contract/${id}`, query: { chain } };
        case 'symbol':
        default:
          return { route: 'coin/lookup', query: { symbol: identifier } };
      }
    },
  },
  {
    name: 'resolve_coin',
    title: 'Resolve a coin (fuzzy)',
    description:
      'Fuzzily resolve a symbol, name, or contract to canonical coin candidates. Use this first when the user input is ambiguous, before calling other tools.',
    inputSchema: {
      query: z.string().min(1).describe('Symbol, name, or contract to resolve.'),
      limit: z.number().int().positive().max(50).optional().describe('Max candidates to return.'),
    },
    build: ({ query, limit }) => ({ route: 'resolve', query: { q: query, limit } }),
  },
  {
    name: 'get_coin_sentiment',
    title: 'Coin sentiment',
    description: 'On-chain/social sentiment aggregates for a single coin.',
    inputSchema: { symbol: z.string().min(1).describe('Coin symbol, e.g. BTC.') },
    build: ({ symbol }) => ({ route: `coin/sentiment/${encodeURIComponent(symbol)}` }),
  },
  {
    name: 'get_coin_historical',
    title: 'Coin metrics at a past point in time',
    description:
      'Market cap, volume, open interest, funding rate and price for a coin AS OF a chosen point in the past. Returns a single snapshot, not a series: call it once per point you want to compare (e.g. amount=7 interval=d for a week ago, then amount=1 interval=h for the latest full hour). Use this to answer "how has funding/open interest changed since…".',
    inputSchema: {
      symbol: z.string().min(1).describe('Coin symbol, e.g. ETH.'),
      amount: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe('How far back to look, in units of `interval`. Omit for one day ago.'),
      interval: z.enum(['h', 'd']).optional().describe('Unit for `amount`: h (hours) or d (days). Defaults to hours.'),
    },
    // The route has always taken these; the tool simply never passed them, so
    // every call returned "now" and the tool could not answer the historical
    // question its own name promises. Verified against production: amount=5&
    // interval=d returns a materially different snapshot from the bare call.
    build: ({ symbol, amount, interval }) => ({
      route: `coin/historical/${encodeURIComponent(symbol)}`,
      query: { ...(amount != null ? { amount: String(amount) } : {}), ...(interval ? { interval } : {}) },
    }),
  },
  {
    name: 'get_market_health',
    title: 'Market health',
    description: 'Overall market health: the UP/HODL/DOWN trend distribution and extreme movers. Set context for the full bundle.',
    inputSchema: { context: z.boolean().optional().describe('Include the full market-context bundle (breadth velocity, regime age, leadership).') },
    build: ({ context }) => ({ route: 'market/health', query: context ? { context: '1' } : {} }),
  },
  {
    name: 'get_global_market',
    title: 'Global market aggregates',
    description: 'Global market aggregates: BTC dominance, total market cap, total volume.',
    inputSchema: {},
    build: () => ({ route: 'market/global' }),
  },
  {
    name: 'get_market_crossing',
    title: 'Market trend crossing',
    description:
      'The most recent regime crossing — when one trend cohort (UP/HODL/DOWN) overtook another market-wide. Answers "has the market flipped?". Returns an empty `crossings` array plus a message when no crossing has fired.',
    inputSchema: {},
    build: () => ({ route: 'market/crossing' }),
  },
  {
    name: 'get_prices',
    title: 'Bulk live prices',
    description: 'Live prices for the symbols you name, optionally with 4h/24h/7d baseline overlays. For a ranked list of coins use scan_coins.',
    inputSchema: {
      // Optional in the schema so a call without it gets the explanation below
      // and not a bare validation error. The backend has no "all coins" mode.
      symbols: SYMBOL_LIST.optional().describe('Required. Symbols as an array ["BTC","ETH"] or a comma-separated string "BTC,ETH".'),
      baselines: z.boolean().optional().describe('Include 4h/24h/7d baseline price overlay.'),
    },
    listFilters: true,
    // The route takes a comma-separated string on the wire regardless of the
    // shape the caller used.
    build: ({ symbols, baselines }) => {
      if (!symbols?.length) {
        throw badRequest('symbols is required, e.g. "BTC,ETH". There is no all-coins mode; use scan_coins for a ranked list.');
      }
      return { route: 'market/prices', query: { symbols: symbols.join(','), ...(baselines ? { baselines: '1' } : {}) } };
    },
  },
  {
    name: 'scan_trends',
    title: 'Scan trends',
    description:
      'Trend scanner. state=fresh (coins whose trend just changed), stale (coins whose UP or DOWN trend has run longest), aligned (daily and weekly trend agree), historical (how many coins were UP, HODL and DOWN on each past date, newest first). extreme returns the same list as fresh.',
    inputSchema: {
      state: z.enum(['fresh', 'stale', 'aligned', 'extreme', 'historical']).default('fresh').describe('Which trend slice to return.'),
      interval: INTERVAL.optional(),
      limit: z.number().int().positive().max(200).optional().describe('Max results; for historical, how many of the latest dates (default 16).'),
    },
    listFilters: true,
    run: (args, get) => runTrends(args, get),
    // The backend sends 10 rows unless told otherwise, so `top` alone has to raise that too.
    build: ({ state, interval, limit, top }) => ({ route: 'trends', query: { action: state, interval, limit: limit ?? atMost(top, 200) } }),
  },
  {
    name: 'scan_coins',
    title: 'Scan / filter coins',
    description: SCAN_COINS_DESCRIPTION,
    inputSchema: {
      trend: z.enum(['UP', 'HODL', 'DOWN']).optional().describe('Filter by trend direction.'),
      category: z
        .string()
        .optional()
        .describe('ONE category, e.g. "Meme", "Layer 2" or "DeFi"; case and punctuation are ignored (list_categories has the names). Comma-joined values are rejected; call once per category.'),
      mcap_min: z.number().optional().describe('Minimum market cap in USD.'),
      mcap_max: z.number().optional().describe('Maximum market cap in USD.'),
      exchange: z
        .string()
        .optional()
        .describe('Not supported yet: the server rejects it with an explanation (its venue data covers spot listings only, so a filtered answer would mislead). Leave unset.'),
      interval: INTERVAL.optional(),
      limit: z.number().int().positive().max(200).optional().describe('Max results.'),
      sort_by: z
        .enum(SCAN_SORT_FIELDS)
        .optional()
        .describe('Sort key (default marketCap). change24h / change7d = 24h / 7d price change, for movers / "what\'s pumping" questions.'),
      sort_order: z.enum(['asc', 'desc']).optional().describe('desc (default) = largest first; asc = smallest first (e.g. biggest 24h losers).'),
    },
    listFilters: true,
    run: (args, get) => runScan(args, get),
    // The upstream /api/coins/filter reads categories / marketCapMin / marketCapMax / sortBy /
    // sortOrder. It silently ignores unknown keys, so sending the old snake_case names meant the
    // category and market-cap filters never applied (a scan with mcap_max=1000000 returned
    // Bitcoin first).
    //
    // `exchange` goes out as `exchange`, NOT `exchanges`. /api/cli/scan refuses `exchange` with an
    // explanation (coinrotator-ai eaca92dd), because the upstream `exchanges` filter only matches
    // spot-ticker venue names: "Hyperliquid" would return Hyperliquid spot listings only, and
    // "coinbase" nothing, both presented as the answer. Sending `exchanges` skipped that refusal.
    // The server owns the rule, so the value is passed through and its 400 becomes the tool error.
    build: ({ trend, category, mcap_min, mcap_max, exchange, interval, limit, sort_by, sort_order }) => ({
      route: 'scan',
      query: {
        trend,
        categories: category,
        marketCapMin: mcap_min,
        marketCapMax: mcap_max,
        exchange,
        interval,
        limit,
        sortBy: sort_by,
        sortOrder: sort_order,
      },
    }),
  },
  {
    name: 'get_market_sentiment',
    title: 'Market sentiment',
    description:
      'Aggregate market sentiment. view=market/latest/summary (overall), narratives, categories, slopes/entity-slopes (what is trending), health (pipeline status).',
    inputSchema: {
      view: z
        .enum(['market', 'latest', 'summary', 'narratives', 'categories', 'health', 'slopes', 'entity-slopes'])
        .default('market')
        .describe('Which sentiment view to return.'),
    },
    listFilters: true,
    build: ({ view }) => ({ route: 'sentiment', query: { action: view } }),
  },
  {
    name: 'list_narratives',
    title: 'List narratives',
    description: 'List the currently active market narratives (e.g. "AI coins", "DeFi summer").',
    inputSchema: {},
    listFilters: true,
    build: () => ({ route: 'narratives' }),
  },
  {
    name: 'get_narrative',
    title: 'Narrative sentiment',
    description: 'Sentiment and momentum for a single named narrative.',
    inputSchema: { name: z.string().min(1).describe('Narrative name, e.g. "AI coins".') },
    build: ({ name }) => ({ route: 'sentiment', query: { action: 'narrative', name } }),
  },
  {
    name: 'list_categories',
    title: 'List categories',
    description: 'List tracked crypto categories by their exact names (e.g. "Meme", "Layer-2"), the names scan_coins expects.',
    inputSchema: {},
    listFilters: true,
    // The route answers with 50 names unless told otherwise. Ask for all, so a cut list says so.
    build: () => ({ route: 'category/list', query: { limit: 1000 } }),
  },
  {
    name: 'get_category',
    title: 'Category detail',
    description: 'Detail for one category. view=info (trend breakdown), coins (member coins), sentiment.',
    inputSchema: {
      name: z.string().min(1).describe('Category name, e.g. "Layer 2".'),
      view: z.enum(['info', 'coins', 'sentiment']).default('info').describe('Which category view to return.'),
    },
    listFilters: true,
    build: ({ name, view }) => ({ route: `category/${view}/${encodeURIComponent(name)}` }),
  },
  {
    name: 'get_funding_momentum',
    title: 'Funding momentum',
    description: FUNDING_MOMENTUM_DESCRIPTION,
    inputSchema: { symbol: z.string().optional().describe('Restrict to one symbol, e.g. BTC. Omit for the market-wide view.') },
    maxRows: 200, // no `top` here, and a row is ~150 bytes
    build: ({ symbol }) => ({ route: 'funding/momentum', query: { symbol } }),
  },
  {
    name: 'get_funding_alerts',
    title: 'Funding alerts',
    description: 'Discrete funding-rate alert events (asset, trigger zone, funding at trigger, fired-at time).',
    inputSchema: {},
    listFilters: true,
    build: () => ({ route: 'funding/alerts' }),
  },
  {
    name: 'get_regime',
    title: 'Market regime',
    description:
      'The current market regime, as two dated readings: bitcoin (which side of its 50-day trend line Bitcoin last closed on, how far, and since when) and breadth (the share of the top 1,000 coins in a daily uptrend, averaged over five days, with the latest day beside it). agree says whether they point the same way. When they disagree, report both and say so; never reduce them to one word. It describes the market and is not a forecast. For the last 24 hours use get_fast_moves. ' +
      'The other views, and symbol, read the closed trade log of a retired regime engine (newest signal 2026-08-22): never present them as current.',
    inputSchema: {
      view: z.enum(['market', 'active', 'signals', 'confidence']).default('market').describe('market = the current regime. active, signals and confidence = the retired engine\'s log. Ignored when symbol is set.'),
      symbol: z.string().optional().describe('If set, returns the retired engine\'s past trades for this symbol, not the current regime.'),
    },
    build: ({ view, symbol }) =>
      symbol ? { route: 'regime', query: { action: 'history', symbol } } : { route: 'regime', query: { action: view } },
  },
  {
    name: 'get_signal',
    title: 'Synthesized signal',
    description:
      'Synthesized verdict for a coin, combining trend, funding, sentiment and regime. `confidence` (same as `coverage`) says how many inputs answered, ' +
      'not how strong the call is: never present it as conviction. Strength is the size of `score`; 0.5 is a weak lean. Quote the evidence, conflicts included.',
    inputSchema: { symbol: z.string().min(1).describe('Coin symbol, e.g. SOL.') },
    build: ({ symbol }) => ({ route: `signal/${encodeURIComponent(symbol)}` }),
  },
  {
    name: 'get_signal_quality',
    title: 'Signal quality',
    description: 'Signal validation envelope for an asset: Sharpe ratio, win rate, sample size, reliability tier.',
    inputSchema: {
      asset: z.string().min(1).describe('Asset symbol, e.g. BTC.'),
      signal_type: z.string().optional().describe('Signal type (default: mean_reversion).'),
    },
    build: ({ asset, signal_type }) => ({ route: 'signal-quality', query: { asset, signal_type } }),
  },
  {
    name: 'get_pair_suggestions',
    title: 'Pair / delta-neutral suggestions',
    description:
      'Pair-trading and delta-neutral funding-arbitrage intelligence. mode=suggestions (pair ideas), delta-neutral (funding arb), history (backtest), signal (state for a specific pair — needs token_a & token_b).',
    inputSchema: {
      mode: z.enum(['suggestions', 'delta-neutral', 'history', 'signal']).default('suggestions').describe('Which pair view to return.'),
      symbol: z.string().optional().describe('Only pairs with this coin (suggestions, delta-neutral).'),
      exchange: z.string().optional().describe('Filter by exchange (suggestions, delta-neutral).'),
      dex_only: z.boolean().optional().describe('DEX exchanges only (delta-neutral; refused in other modes).'),
      token_a: z.string().optional().describe('First token (required for mode="signal"), e.g. ETH.'),
      token_b: z.string().optional().describe('Second token (required for mode="signal"), e.g. SOL.'),
      limit: z.number().int().positive().max(100).optional().describe('Max results; for history, max pairs per day (default 20).'),
    },
    listFilters: true,
    build: ({ mode, symbol, exchange, dex_only, token_a, token_b, limit: asked, top }) => {
      // As in scan_trends. In history `limit` counts pairs per day and `top` counts days.
      const limit = asked ?? (mode === 'history' ? undefined : atMost(top, 100));
      // A filter the mode cannot apply used to be dropped, so the list looked filtered and was not.
      if (dex_only && mode !== 'delta-neutral') throw badRequest('dex_only works with mode="delta-neutral" only.');
      if (symbol && (mode === 'history' || mode === 'signal')) {
        throw badRequest(mode === 'signal' ? 'mode="signal" takes token_a and token_b, not symbol.' : 'mode="history" cannot filter by symbol. Leave symbol out, or use mode="suggestions".');
      }
      if (exchange && (mode === 'history' || mode === 'signal')) {
        throw badRequest(`mode="${mode}" cannot filter by exchange. Leave exchange out, or use mode="suggestions" or "delta-neutral".`);
      }
      if (mode === 'signal') {
        if (!token_a || !token_b) {
          throw new ApiError(400, { error: { code: 'BAD_REQUEST', message: 'token_a and token_b are required when mode="signal".' } });
        }
        return { route: 'pairs', query: { action: 'signal', tokenA: token_a, tokenB: token_b } };
      }
      if (mode === 'history') return { route: 'pairs', query: { action: 'history', limit } };
      return {
        route: 'pairs',
        query: { action: mode, symbol, exchange, ...(dex_only ? { 'dex-only': '1' } : {}), limit },
      };
    },
  },
  {
    name: 'list_rwa_assets',
    title: 'List real-world assets',
    description:
      'List the tradable real-world assets — stocks and ETFs (AAPL, NVDA, SPY), metals and commodities (GOLD, SILVER, BRENT), stock indices (SP500, JP225) and FX. These trade as perps on Hyperliquid builder DEXes and are NOT crypto tokens; the crypto tools will not find them. Use this to answer "which stocks/commodities can I look at?".',
    inputSchema: {
      type: z.enum(['equity', 'etf', 'commodity', 'index', 'fx']).optional().describe('Filter by asset class.'),
      dex: z.string().optional().describe('Filter by builder-DEX slug, e.g. "xyz".'),
      top: z.number().int().positive().max(1000).optional().describe('Max assets to return (default 200). Filter with type or dex to see every asset of one kind.'),
    },
    // Metadata-only rows (~120 bytes), so the shared 50-row default does not apply: it hid most
    // of the 366 assets from "what's available" (2026-12-22).
    maxRows: 200,
    narrow: 'filter by type or dex',
    // The route stops at 200 unless told otherwise. Ask for all, so a cut list says so.
    build: ({ type, dex, top }) => ({ route: 'rwa/assets', query: { type, dex, top: top ?? 1000 } }),
  },
  {
    name: 'get_rwa_asset',
    title: 'Real-world asset detail',
    description:
      'Price, daily/weekly trend and perp funding for one real-world asset (stock, ETF, commodity, index, FX). Look up by ticker (AAPL, GOLD) or by namespaced id (xyz:AAPL). Funding belongs to the PERPETUAL CONTRACT, not the underlying — `funding.apr` is the annualized rate in percent, `funding.hourlyRate` is the raw per-hour fraction. Do not use the crypto coin tools for these.',
    inputSchema: {
      by: z.enum(['symbol', 'id']).default('symbol').describe('How `identifier` is interpreted.'),
      identifier: z.string().min(1).describe('Ticker (AAPL, GOLD, SP500) or namespaced id (xyz:AAPL).'),
    },
    build: ({ by, identifier }) => {
      const id = encodeURIComponent(identifier);
      return { route: by === 'id' ? `rwa/asset/${id}` : `rwa/symbol/${id}` };
    },
  },
  {
    name: 'get_unlocks',
    title: 'Token unlock schedule',
    description:
      'Scheduled token unlocks for ONE coin: the next unlock (date, days until, tokens, USD value, % of market cap, recipients such as team/investors/ecosystem, cliff or monthly tranche), what releases over 30 and 90 days, % unlocked and locked, the final unlock date, the last unlock, and how price moved in the 7 days before and after its last 3-6 unlocks (history, not a forecast). Sources: DropsTab cross-checked with DefiLlama, each figure with its source link and fetch time; `state` says `upcoming`, `fully_unlocked`, `no_unlock_data` or `not_covered` (then `publishedSchedule` may carry the project\'s own vesting terms). Answers "when is ARB\'s next unlock?", "who gets the OP unlock?", "how did SUI trade around its unlocks?".',
    inputSchema: {
      symbol: z.string().min(1).max(20).describe('Coin ticker, e.g. ARB.'),
      coinId: z.string().optional().describe('Coin id (e.g. "arbitrum") when a previous result gave it; wins over the ticker when several coins share it.'),
    },
    build: ({ symbol, coinId }) => ({ route: `unlocks/${encodeURIComponent(symbol)}`, query: { coinId } }),
  },
  {
    name: 'get_unlock_calendar',
    title: 'Unlock calendar (market-wide)',
    description:
      'Upcoming token unlocks ACROSS THE MARKET when no single coin is named: each row has date, days until, coin, tokens, USD value, % of market cap, recipients and insider (team + investor) share, with its source. Defaults: next 7 days, top 500 coins, at least 0.5 % of market cap, ranked by % of market cap. Only coins DropsTab tracks; each recipient\'s next release only. Answers "biggest unlocks this week?", "big VC unlocks this month?". For one coin use get_unlocks.',
    inputSchema: {
      days: z.number().int().min(1).max(30).optional().describe('Window in days from today (default 7).'),
      maxRank: z.number().int().min(10).max(5000).optional().describe('Only coins up to this market-cap rank (default 500).'),
      minPct: z.number().min(0.5).max(100).optional().describe('Minimum size in % of market cap (default and floor 0.5).'),
      sort: z.enum(['pct', 'usd', 'date']).optional().describe('pct = biggest share of market cap (default), usd = biggest dollar value, date = soonest.'),
      limit: z.number().int().min(1).max(50).optional().describe('Rows to return (default 15).'),
      insidersOnly: z.boolean().optional().describe('Only unlocks with a team or investor leg.'),
    },
    build: ({ days, maxRank, minPct, sort, limit, insidersOnly }) => ({
      route: 'unlocks/calendar',
      query: { days, maxRank, minPct, sort, limit, insidersOnly },
    }),
  },
  {
    name: 'get_holders',
    title: 'Token holder tracking',
    description:
      'Tracked token-holder cohorts. view=watchlist (which token contracts are tracked), movements (recent holder-count changes for one contract). Answers "is the holder base growing or bleeding?".',
    inputSchema: {
      view: z.enum(['watchlist', 'movements']).default('watchlist').describe('Which holder view to return.'),
      contract: z.string().optional().describe('Token contract address. Required when view="movements".'),
      limit: z.number().int().positive().max(200).optional().describe('Max results.'),
    },
    listFilters: true,
    build: ({ view, contract, limit }) => {
      if (view === 'movements' && !contract) {
        throw new ApiError(400, { error: { code: 'BAD_REQUEST', message: 'contract is required when view="movements".' } });
      }
      return { route: 'holders', query: { action: view, contract, limit } };
    },
  },
  {
    name: 'get_wallets',
    title: 'Wallet tracking',
    description:
      'Tracked wallets. view=watchlist (which wallets are tracked), movements (recent balance changes for one wallet address). Answers "what did this wallet do recently?".',
    inputSchema: {
      view: z.enum(['watchlist', 'movements']).default('watchlist').describe('Which wallet view to return.'),
      address: z.string().optional().describe('Wallet address. Required when view="movements".'),
      limit: z.number().int().positive().max(200).optional().describe('Max results.'),
    },
    listFilters: true,
    build: ({ view, address, limit }) => {
      if (view === 'movements' && !address) {
        throw new ApiError(400, { error: { code: 'BAD_REQUEST', message: 'address is required when view="movements".' } });
      }
      return { route: 'wallets', query: { action: view, address, limit } };
    },
  },
  {
    name: 'get_futures_signals',
    title: 'Futures signals',
    description:
      'Perpetual-futures signal engine. view=state (currently open signals), log (recent fires), history (one asset\'s past signals — needs asset).',
    inputSchema: {
      view: z.enum(['state', 'log', 'history']).default('state').describe('Which futures view to return.'),
      asset: z.string().optional().describe('Asset symbol, e.g. BTC. Required when view="history".'),
    },
    listFilters: true,
    build: ({ view, asset }) => {
      if (view === 'history' && !asset) {
        throw new ApiError(400, { error: { code: 'BAD_REQUEST', message: 'asset is required when view="history".' } });
      }
      return { route: 'futures', query: { action: view, asset } };
    },
  },
  {
    name: 'get_basket',
    title: 'Basket snapshots',
    description: 'Daily snapshots of the tracked basket — composition and performance over time.',
    inputSchema: {},
    listFilters: true,
    build: () => ({ route: 'basket' }),
  },
  {
    name: 'get_transcripts',
    title: 'Transcript highlights',
    description:
      'Highlights mined from tracked video/podcast transcripts. view=highlights (extracted claims with the coins, sectors and macro tags they mention), sources (which channels are tracked). Answers "what are people actually saying about X?".',
    inputSchema: {
      view: z.enum(['highlights', 'sources']).default('highlights').describe('Which transcript view to return.'),
    },
    listFilters: true,
    build: ({ view }) => ({ route: 'transcripts', query: { action: view } }),
  },
  // Surface-parity tools (spec: coinrotator-ai docs/specs/surface-parity.md). Each maps 1:1 to a
  // typed /api/cli route. Payload shapes are left open (no DATA_SCHEMAS entry) until live payloads are captured.
  {
    name: 'get_fast_moves',
    title: 'Fast movers',
    description:
      'Coins moving fastest right now across short windows, ranked, for "what is moving?" and "anything breaking out?" questions. Market-wide; takes no symbol. For one coin\'s own context use get_coin_risk, for a sorted 24h/7d change list use scan_coins with sort_by. With `plans`, the top 3 movers carry `trade`: a side with its plan, or `none` with the reason. Plans use daily levels, so say that when the coin has just moved a lot.',
    inputSchema: {
      plans: z.boolean().optional().describe('Add a trade plan, or the reason there is none, to the top 3 movers.'),
    },
    listFilters: true,
    build: ({ plans }) => ({ route: 'market/fast-moves', query: plans ? { plans: '1' } : {} }),
  },
  {
    name: 'get_coinbase_premium',
    title: 'Coinbase premium',
    description:
      'Coinbase spot price versus offshore venues for BTC and ETH: a read on US spot demand (premium = US buying, discount = US selling). Omit `asset` for both.',
    inputSchema: { asset: z.enum(['BTC', 'ETH']).optional().describe('Restrict to one asset. Omit for BTC and ETH.') },
    build: ({ asset }) => ({ route: 'market/coinbase-premium', query: { asset } }),
  },
  {
    name: 'get_btc_kalman50',
    title: 'BTC vs its 50-day Kalman line',
    description:
      'Which side of its 50-day Kalman trend line Bitcoin last closed on, and how far away it is. Uses the last completed daily close, so it is thin between 00:00 and 00:30 UTC. Answers "is BTC above or below its trend line?".',
    inputSchema: {},
    build: () => ({ route: 'market/btc-kalman50' }),
  },
  {
    name: 'get_coin_onchain',
    title: 'On-chain positioning',
    description:
      'On-chain positioning for one coin: holder concentration, smart-money flow, liquidity, and the creator (developer) wallet in `holders.creator` (whether it still holds or has sold out, and its share of supply), read from the chain the token trades on. Use it for "is the dev dumping?". `holding` can mean it kept a little after selling most, so quote `supplyShare`; `none_held` means the creator wallet holds none (sold, moved out or never held): never say it sold out, even when `creator.sales` shows sales, because the rest may have been moved to another wallet. `creator.sales` (Solana only, read from the chain) is the creator wallet\'s own selling: with `saleCount` above 0, say when it sold (`firstSaleAt` to `lastSaleAt`) and the `largestSale` as a percent of total supply with the SOL or USD received, and when `transferOutCount` is also above 0, say that tokens were moved out too; never add sale shares together. A transfer out is tokens that left the wallet with no SOL, USDC or USDT coming back: say moved out, never sold. `sold` with `saleCount` 0 means GMGN marks the wallet as sold out but no sale for SOL, USDC or USDT was found: say that, with the transfer when `transferOutCount` is above 0, and claim neither that it sold out nor that it did not sell. `complete` false means older moves may be missing. No `sales` field means sales were not read: never say when or how much the creator sold, and never say it did not sell. `serialLauncher` marks a creator with 20+ tokens created (a launch bot, not a team). `security` is the contract check for rug or honeypot questions: mint and freeze authority (Solana), owner renounced, honeypot, verified (EVM), taxes, liquidity locked or burnt, `sellBlocked`; a null field was not checked on that chain. `holders.riskShares` gives bundler and insider shares; its `phishing` share is address-poisoning dust, not a rug signal. Works for on-chain tokens; majors without a token contract may return no data. Pass `chain` and `address` when you have them to skip the lookup, or `coinId` to disambiguate a shared ticker.',
    inputSchema: {
      symbol: z.string().min(1).describe('Coin ticker, e.g. WIF.'),
      chain: z.string().optional().describe('Chain (solana, ethereum, base, bsc, …) when known.'),
      address: z.string().optional().describe('Token contract address when known.'),
      coinId: z.string().optional().describe('Coin id when a previous result gave it; wins over the ticker when several coins share it.'),
    },
    build: ({ symbol, chain, address, coinId }) => ({
      route: `coin/onchain/${encodeURIComponent(symbol)}`,
      query: { chain, address, coinId },
    }),
  },
  {
    name: 'get_coin_positioning',
    title: 'Long/short positioning',
    description:
      'Are longs or shorts crowded on a coin? Share of accounts long on Binance, Bybit and OKX perps, compared with where that coin usually sits over the past 30 days, plus Binance top traders by position size. Lead with the summary it returns. Most accounts are long on most coins most of the time, so a high `longPct` alone is not crowding: judge by `vsUsual` (higher, normal, lower) and `usual`. All-accounts readings count accounts, not money; only top traders by position size weigh size. Venues often differ, so name them and never average. It describes positioning now and does not forecast price. Use this instead of web search for long/short ratios. For what longs or shorts pay, use get_funding_momentum; for holders and wallets on chain, get_coin_onchain. `not_listed` means no perp for this coin on these venues; if `otherAsset` is filled, the perps on that ticker belong to another coin.',
    inputSchema: {
      symbol: z.string().trim().regex(/^\$?[A-Za-z0-9]{1,20}$/, 'symbol must be a ticker of 1-20 letters or digits, e.g. SOL').describe('Coin ticker, e.g. SOL. Not a coin name.'),
      coinId: z.string().optional().describe('Coin id when several coins share the ticker.'),
    },
    build: ({ symbol, coinId }) => ({
      route: `coin/positioning/${encodeURIComponent(symbol.trim().replace(/^\$/, ''))}`,
      query: { coinId },
    }),
    async run(args, get) {
      const { route, query } = this.build(args);
      const env = await get(route, query);
      const d = unwrap(env);
      // Some agents read only the summary, so a venue that is missing from it is named there.
      const others = (d?.otherAsset ?? []).map((o) => o.note).filter(Boolean);
      const failed = (d?.unavailable ?? []).map((u) => u.label).filter(Boolean);
      let lead = d?.summary;
      if (d?.status === 'not_listed') {
        lead = others.length ? `${d.symbol}: no long share for this coin.` : `${d.symbol}: no perp on Binance, Bybit or OKX.`;
      }
      const summary = [lead, ...others, failed.length ? `No answer from: ${failed.join('; ')}.` : ''].filter(Boolean).join(' ');
      return { env, summary: summary || undefined };
    },
  },
  {
    name: 'get_coin_quote_trends',
    title: 'Coin trend per quote currency',
    description:
      'A coin\'s trend measured against each quote leg (USD, BTC, ETH) per interval. Answers "is X only up in dollars, or also against BTC?". For the plain USD trend use lookup_coin.',
    inputSchema: {
      symbol: z.string().min(1).describe('Coin ticker, e.g. SOL.'),
      coinId: z.string().optional().describe('Coin id when several coins share the ticker.'),
      intervals: z.string().optional().describe('Comma-separated intervals, e.g. "1d,1w". Omit for the default set.'),
    },
    build: ({ symbol, coinId, intervals }) => ({
      route: `coin/quote-trends/${encodeURIComponent(symbol)}`,
      query: { coinId, intervals },
    }),
  },
  {
    name: 'get_category_performance',
    title: 'Category performance ranking',
    description:
      'Rank categories (sectors) by price performance over 7, 14 or 30 days. view=sectors (default) ranks the curated sectors, view=all every category. order=best (default) or worst first. Answers "which sector is leading?" and "what is lagging?". For the members or trend breakdown of one category use get_category.',
    inputSchema: {
      // Some hosts send numbers as strings; "30" means 30.
      days: z
        .union([z.literal(7), z.literal(14), z.literal(30), z.enum(['7', '14', '30']).transform(Number)])
        .default(7)
        .describe('Look-back window in days: 7, 14 or 30.'),
      view: z.enum(['sectors', 'all']).optional().describe('sectors = curated sector set (default), all = every category.'),
      order: z.enum(['best', 'worst']).optional().describe('best = top performers first (default), worst = laggards first.'),
      limit: z.number().int().positive().max(100).optional().describe('Rows to return.'),
    },
    listFilters: true,
    build: ({ days, view, order, limit }) => ({
      route: 'category/performance',
      // The server's bare default is the raw `all` ranking; the description promises sectors.
      query: { days: String(days ?? 7), view: view ?? 'sectors', order, limit },
    }),
  },
  {
    name: 'get_rwa_screener',
    title: 'Real-world asset screener',
    description:
      'Screener of real-world assets (stocks, ETFs, commodities, indices, FX traded as perps) with trend and baseline rows. level=venue (default) gives one row per perp contract, level=underlying one row per asset. Sorted by open interest unless `sort` is set, across every row before `top` cuts it: for "which stocks moved most?" use sort=change24h, not the default, and quote `changePct.b24h` (percent), which is measured the same way on every venue; `priceChangePercentage24h` is each venue\'s own figure. `count` is the full total. Use list_rwa_assets for the plain catalogue and get_rwa_asset for one asset\'s detail.',
    inputSchema: {
      venue: z.string().optional().describe('Filter by venue / builder-DEX slug, e.g. "xyz".'),
      type: z.enum(['equity', 'etf', 'commodity', 'index', 'fx']).optional().describe('Filter by asset class.'),
      level: z.enum(['venue', 'underlying']).optional().describe('Row granularity: venue (one per contract) or underlying (one per asset).'),
      sort: z.enum(['openInterest', 'volume', 'change24h', 'funding']).optional().describe('Ranking (default openInterest). funding needs level=venue or a named venue.'),
      order: z.enum(['asc', 'desc']).optional().describe('desc = highest first (default), asc = lowest first, e.g. the biggest fallers with sort=change24h.'),
    },
    listFilters: true,
    narrow: 'filter by venue or type',
    // The server cuts too (100 rows by default), so it must know how many the caller wants.
    build: ({ venue, type, level, sort, order, top }) => ({
      route: 'rwa/screener',
      query: { venue, type, level, sort, order, limit: Math.min(top ?? DEFAULT_LIST_CAP, 1000) },
    }),
  },
  {
    name: 'get_recent_tweets',
    title: 'Recent tweets from an account',
    description:
      'Recent raw tweets from one X/Twitter account. Pricier than other tools (about $0.05 a call on paid tiers, because it reaches a metered Twitter source), so call it only when the user asks what a specific account said; for what people say about a coin use get_coin_sentiment or get_market_sentiment instead.',
    inputSchema: { handle: z.string().regex(/^@?[A-Za-z0-9_]{1,15}$/, 'an X handle: 1-15 letters, digits or underscores').describe('X handle, with or without the leading @.') },
    listFilters: true,
    build: ({ handle }) => ({ route: `tweets/${encodeURIComponent(handle.replace(/^@/, ''))}` }),
  },
  // NOT exposed: /api/cli/walkforward. The route exists and the CLI ships all three of its
  // actions, but two of them have nothing behind them — TrendPositions is empty and
  // TrendOutcomes holds a single row from 2026-05-28 — because Engine B is paused. Only
  // `signals` returns anything, and thinly (10 rows in the last 7 days). Add the tool when the
  // engine resumes; shipping it now would hand a paying caller an empty array with no reason.
  //
  // NOT exposed: /api/cli/watch/:stream. It is SSE, which does not fit MCP tool semantics.
];

/**
 * Per-tool shapes for the `data` field, so a client can see what a tool
 * returns without calling it — which is most of the point of declaring an
 * outputSchema at all. Tools absent from this map keep the untyped envelope.
 *
 * Every schema is permissive on purpose: all fields optional, objects `.loose()`.
 * That is not laziness, it is a correctness requirement. The SDK validates
 * structuredContent against outputSchema and throws a ProtocolError when it
 * fails, so a schema that is too strict does not mis-describe a payload — it
 * takes the whole tool down the first time upstream adds or nulls a field.
 * `fields` and `top` also let a caller ask for a SUBSET of the payload, so
 * required keys would break those callers by construction.
 *
 * Shapes were derived from a live sweep on a pro-tier account (2026-08-24);
 * each entry records the command whose real response it came from.
 */
const CURRENT_TREND = z.object({
  "trend": z.string().nullable().optional(),
  "since": z.string().nullable().optional(),
  "days": z.number().nullable().optional(),
  "asOf": z.string().nullable().optional(),
  "weeks": z.number().nullable().optional(),
  "incompleteDayExcluded": z.boolean().nullable().optional(),
}).loose();

// `levels` block of coin risk: support/resistance context plus plan_long / plan_short trade plans.
// A plan side may itself be { status: 'unavailable', reason }, so everything stays open.
const LEVELS_BLOCK = z.object({
  "status": z.string().nullable().optional(),
  "reason": z.string().nullable().optional(),
  "context": z.record(z.string(), z.unknown()).nullable().optional(),
  "plan_long": z.record(z.string(), z.unknown()).nullable().optional(),
  "plan_short": z.record(z.string(), z.unknown()).nullable().optional(),
  "thin_market": z.unknown().optional(),
}).loose();

export const DATA_SCHEMAS = {
  // verified against `shumi coin lookup BTC`
  lookup_coin: z.object({
    "coin": z.record(z.string(), z.unknown()).nullable().optional(),
    "trends": z.array(z.unknown()).nullable().optional(),
    "latestBands": z.record(z.string(), z.unknown()).nullable().optional(),
    "band_position": z.record(z.string(), z.unknown()).nullable().optional(),
    "average_streak": z.number().nullable().optional(),
    // Added by coinrotator-ai (epic movers-and-current-trend). Optional so an older backend
    // that does not send it still validates.
    "currentTrend": CURRENT_TREND.nullable().optional(),
    "currentTrendWeekly": CURRENT_TREND.nullable().optional(),
  }).loose(),
  // verified against `shumi resolve wif`
  resolve_coin: z.object({
    "query": z.string().nullable().optional(),
    "tried": z.array(z.unknown()).nullable().optional(),
    "matches": z.array(z.unknown()).nullable().optional(),
    "count": z.number().nullable().optional(),
  }).loose(),
  // verified against `shumi coin sentiment BTC`
  get_coin_sentiment: z.object({
    "success": z.boolean().nullable().optional(),
    "symbol": z.string().nullable().optional(),
    "data": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi coin historical BTC`
  get_coin_historical: z.object({
    "marketCap": z.unknown().optional(),
    "volume": z.unknown().optional(),
    // The backend sends decimals as strings and `fundingRate` as a number.
    "openInterest": z.union([z.string(), z.number()]).nullable().optional(),
    "fundingRate": z.union([z.string(), z.number()]).nullable().optional(),
    "futuresVolume24h": z.union([z.string(), z.number()]).nullable().optional(),
    "priceUSD": z.number().nullable().optional(),
  }).loose(),
  // verified against `shumi market health`
  get_market_health: z.object({
    "date": z.string().nullable().optional(),
    "trends": z.record(z.string(), z.unknown()).nullable().optional(),
    "hasExtremes": z.boolean().nullable().optional(),
    "extremes": z.array(z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi market global`
  get_global_market: z.object({
    "totalMarketCap": z.record(z.string(), z.unknown()).nullable().optional(),
    "totalMarketVolume": z.record(z.string(), z.unknown()).nullable().optional(),
    "marketCapPercentage": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi market crossing`
  get_market_crossing: z.object({
    "crossings": z.array(z.unknown()).nullable().optional(),
    "message": z.string().nullable().optional(),
  }).loose(),
  // verified against `shumi trends fresh`
  scan_trends: z.array(z.unknown()),
  // verified against `shumi scan`. coinrotator-ai#378 may wrap change-sort rows with a
  // coverage summary as { rows: [...] }; both shapes must validate or the tool goes down.
  scan_coins: z.union([
    z.array(z.unknown()),
    z.object({ "rows": z.array(z.unknown()).nullable().optional() }).loose(),
  ]),
  // verified against `shumi sentiment latest`
  get_market_sentiment: z.object({
    "success": z.boolean().nullable().optional(),
    "data": z.array(z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi narratives`
  list_narratives: z.object({
    "success": z.boolean().nullable().optional(),
    "interval": z.string().nullable().optional(),
    "periods_back": z.number().nullable().optional(),
    "total_count": z.number().nullable().optional(),
    "analysis_type": z.string().nullable().optional(),
    "cache_age_minutes": z.unknown().optional(),
    "freshness_config": z.record(z.string(), z.unknown()).nullable().optional(),
    "surfaces": z.record(z.string(), z.unknown()).nullable().optional(),
    "narratives": z.array(z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi category list`
  list_categories: z.array(z.unknown()),
  // verified against `shumi funding momentum`
  get_funding_momentum: z.object({
    "timestamp": z.string().nullable().optional(),
    "market": z.record(z.string(), z.unknown()).nullable().optional(),
    "distribution": z.record(z.string(), z.unknown()).nullable().optional(),
    "assets": z.array(z.unknown()).nullable().optional(),
    "meta": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi funding alerts`
  get_funding_alerts: z.object({
    "events": z.array(z.unknown()).nullable().optional(),
    "meta": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // market view: coinrotator-ai lib/marketRegime.js; log views verified against `shumi regime active`
  get_regime: z.object({
    "summary": z.string().nullable().optional(),
    "agree": z.boolean().nullable().optional(),
    "bitcoin": z.record(z.string(), z.unknown()).nullable().optional(),
    "breadth": z.record(z.string(), z.unknown()).nullable().optional(),
    "asOf": z.string().nullable().optional(),
    "stale": z.boolean().nullable().optional(),
    "positions": z.array(z.unknown()).nullable().optional(),
    "meta": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi signal BTC`
  get_signal: z.object({
    "symbol": z.string().nullable().optional(),
    "verdict": z.string().nullable().optional(),
    "score": z.number().nullable().optional(),
    "confidence": z.string().nullable().optional(),
    "as_of": z.string().nullable().optional(),
    "evidence": z.array(z.unknown()).nullable().optional(),
    "sources": z.record(z.string(), z.unknown()).nullable().optional(),
    "raw": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi pairs suggestions`
  get_pair_suggestions: z.object({
    "suggestions": z.array(z.unknown()).nullable().optional(),
    "timestamp": z.string().nullable().optional(),
    "totalPairsAnalyzed": z.number().nullable().optional(),
    "filters": z.record(z.string(), z.unknown()).nullable().optional(),
    "algorithm": z.string().nullable().optional(),
    "disclaimer": z.string().nullable().optional(),
    "gateStats": z.record(z.string(), z.unknown()).nullable().optional(),
    "concentrationWarnings": z.array(z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi holders watchlist`
  get_holders: z.object({
    "watchlist": z.array(z.unknown()).nullable().optional(),
    "meta": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi wallets watchlist`
  get_wallets: z.object({
    "watchlist": z.array(z.unknown()).nullable().optional(),
    "meta": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi futures state`
  get_futures_signals: z.object({
    "signals": z.array(z.unknown()).nullable().optional(),
    "meta": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi basket`
  get_basket: z.object({
    "snapshots": z.array(z.unknown()).nullable().optional(),
    "meta": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi transcripts sources`
  get_transcripts: z.object({
    "sources": z.array(z.unknown()).nullable().optional(),
    "meta": z.record(z.string(), z.unknown()).nullable().optional(),
  }).loose(),
  // verified against `shumi coin risk BTC`. One row for a single symbol,
  // an array when several were asked for — registerCoinRisk returns rows[0]
  // only when there is exactly one.
  get_coin_risk: z.union([
  z.object({
      "symbol": z.string().nullable().optional(),
      "coin_id": z.string().nullable().optional(),
      "price": z.number().nullable().optional(),
      "price_source": z.string().nullable().optional(),
      "price_as_of": z.string().nullable().optional(),
      "funding_rate": z.number().nullable().optional(),
      "funding_rate_unit": z.string().nullable().optional(),
      "funding_interval_hours": z.number().nullable().optional(),
      "funding_apr": z.number().nullable().optional(),
      "funding_apr_unit": z.string().nullable().optional(),
      "funding_scope": z.string().nullable().optional(),
      "funding_paying_side": z.string().nullable().optional(),
      "funding_receiving_side": z.string().nullable().optional(),
      "carry_if_long": z.string().nullable().optional(),
      "carry_if_short": z.string().nullable().optional(),
      "funding_interpretation": z.string().nullable().optional(),
      "trend_daily": z.string().nullable().optional(),
      "trend_daily_since": z.string().nullable().optional(),
      "trend_weekly": z.string().nullable().optional(),
      "trend_weekly_since": z.string().nullable().optional(),
      "sentiment_stance": z.string().nullable().optional(),
      "sentiment_summary": z.string().nullable().optional(),
      "btc_correlation": z.unknown().optional(),
      // Price levels and trade plans (coinrotator-ai lib/priceLevels.js, spec price-levels.md).
      "levels": LEVELS_BLOCK.nullable().optional(),
    }).loose(),
    z.array(
  z.object({
      "symbol": z.string().nullable().optional(),
      "coin_id": z.string().nullable().optional(),
      "price": z.number().nullable().optional(),
      "price_source": z.string().nullable().optional(),
      "price_as_of": z.string().nullable().optional(),
      "funding_rate": z.number().nullable().optional(),
      "funding_rate_unit": z.string().nullable().optional(),
      "funding_interval_hours": z.number().nullable().optional(),
      "funding_apr": z.number().nullable().optional(),
      "funding_apr_unit": z.string().nullable().optional(),
      "funding_scope": z.string().nullable().optional(),
      "funding_paying_side": z.string().nullable().optional(),
      "funding_receiving_side": z.string().nullable().optional(),
      "carry_if_long": z.string().nullable().optional(),
      "carry_if_short": z.string().nullable().optional(),
      "funding_interpretation": z.string().nullable().optional(),
      "trend_daily": z.string().nullable().optional(),
      "trend_daily_since": z.string().nullable().optional(),
      "trend_weekly": z.string().nullable().optional(),
      "trend_weekly_since": z.string().nullable().optional(),
      "sentiment_stance": z.string().nullable().optional(),
      "sentiment_summary": z.string().nullable().optional(),
      "btc_correlation": z.unknown().optional(),
      // Price levels and trade plans (coinrotator-ai lib/priceLevels.js, spec price-levels.md).
      "levels": LEVELS_BLOCK.nullable().optional(),
    }).loose(),
    ),
  ]),

};

const atMost = (n, max) => (n === undefined ? undefined : Math.min(n, max));

function badRequest(message) {
  return new ApiError(400, { error: { code: 'BAD_REQUEST', message } });
}

export const EMPTY_SCAN_NOTE =
  'No coins matched these filters. list_categories shows the valid category names.';

/**
 * scan_coins: exactly one backend call. The server resolves category spelling and answers an
 * unknown name or an `exchange` with a 400, which becomes the tool error; the few synonyms it
 * cannot resolve ("l2", "memecoin") are rewritten locally first. A comma-joined category is
 * refused here, since the server reads it as one name. An empty result with a category set
 * comes back as the empty result plus a note, never as an error.
 */
export async function runScan(args, get = apiGet) {
  const { category } = args;
  if (category && /[,;|]/.test(category)) {
    throw badRequest(`One category per call: "${category}" is matched as a single name and matches nothing. Call scan_coins once per category.`);
  }
  const notes = [];
  const cat = category ? canonicalCategory(category) : undefined;
  if (cat !== category) notes.push(`category "${category}" sent as "${cat}".`);

  const { route, query } = TYPED_TOOLS.find((t) => t.name === 'scan_coins').build({ ...args, category: cat });
  const env = await get(route, query);
  if (cat && rowsOf(unwrap(env)).length === 0) notes.push(EMPTY_SCAN_NOTE);
  return { env, summary: notes.length ? `[${notes.join(' ')}]` : undefined };
}

const DEFAULT_TREND_DATES = 16;

/**
 * scan_trends: the backend answers `historical` with every date it has, oldest first and three
 * rows per date (UP, HODL, DOWN). Cut from the front, that hid the latest weeks. Newest first
 * here, and `limit` counts dates so no date loses a row.
 */
export async function runTrends(args, get = apiGet) {
  const { route, query } = TYPED_TOOLS.find((t) => t.name === 'scan_trends').build(args);
  const env = await get(route, query);
  const rows = unwrap(env);
  if (args.state !== 'historical' || !Array.isArray(rows)) return { env };
  const dates = [...new Set(rows.map((r) => r.date))].sort((a, b) => new Date(b) - new Date(a));
  const wanted = args.limit ?? (args.top ? dates.length : DEFAULT_TREND_DATES);
  const kept = dates.slice(0, wanted);
  const data = kept.flatMap((date) => rows.filter((r) => r.date === date));
  return {
    env: { ...env, data },
    maxRows: data.length,
    summary: kept.length < dates.length ? `[Latest ${kept.length} of ${dates.length} dates, newest first. Set limit for more.]` : undefined,
  };
}

/** Register one typed tool. */
function registerTyped(server, def) {
  const inputSchema = { ...def.inputSchema };
  if (def.listFilters) {
    inputSchema.top = z.number().int().positive().optional().describe('Keep only the first N items (default 50, or `limit` when set). Raise for more, lower to save tokens; one answer holds about 40 KB.');
    inputSchema.fields = z.string().optional().describe('Token-saving: comma-separated top-level fields to keep.');
  }
  server.registerTool(
    def.name,
    {
      title: def.title,
      description: def.description,
      inputSchema,
      outputSchema: outputSchemaFor(def.name),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args = {}) => {
      try {
        let env;
        let summary;
        let ranRows;
        if (def.run) {
          ({ env, summary, maxRows: ranRows } = await def.run(args, apiGet));
        } else {
          const { route, query } = def.build(args);
          env = await apiGet(route, query || {});
        }
        let data = unwrap(env);
        if (def.listFilters) {
          // Only the caller's own `top` slices here. The default cap is applied by result(),
          // which reports what it dropped. Slicing first cut lists without a word.
          const note = fieldsNote(applyFilters(data, { top: args.top }), args.fields);
          if (note) summary = summary ? `${summary} ${note}` : note;
          data = applyFilters(data, args);
        }
        return conformResult(def.name, result(data, {
          summary,
          meta: env?.meta,
          // The server already applied `limit`; here it only lifts the default cap.
          maxRows: args.top ?? ranRows ?? Math.max(args.limit ?? 0, def.maxRows ?? DEFAULT_LIST_CAP),
          hint: { top: 'top' in inputSchema, fields: 'fields' in inputSchema, narrow: def.narrow },
        }));
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

export function buildRiskRows(envs) {
  return envs.map(({ s, env, err }) => {
    if (err) return { symbol: s.toUpperCase(), error: errorMessage(err) };
    // Server may nest as { data: {...} } inside the envelope's data. Return the
    // contract unchanged so external host models receive deterministic carry.
    const data = unwrap(env)?.data ?? unwrap(env);
    // An unknown ticker comes back as HTTP 200 with `{ _error: "Unknown symbol: X" }`
    // and no `symbol`. Treat it as a failed row, so the summary and the row name it.
    if (data && typeof data === 'object' && typeof data._error === 'string') {
      return { symbol: s.toUpperCase(), error: data._error };
    }
    return data ?? { symbol: s.toUpperCase(), error: 'no data' };
  });
}

/**
 * Summary line for `get_coin_risk`. A host model often reads only this line, so
 * a partial answer names the symbols that failed instead of a bare count. A
 * symbol can fail for any reason (unknown ticker, spent allowance, backend
 * error), so the line says "no answer" and points at each row's own error.
 */
export function riskSummary(rows) {
  const missing = rows.filter((r) => r.error).map((r) => r.symbol);
  const resolved = rows.length - missing.length;
  const summary = missing.length
    ? `Risk context for ${resolved} of ${rows.length} requested coin(s). No answer for: ${missing.join(', ')} (see each row's error). Do not describe those as covered.`
    : `Risk context for ${rows.length} coin(s).`;
  return { summary, missing };
}

// What a multi-coin answer keeps of `levels` when the full blocks do not fit, richest first. One
// coin's levels run to ~10 KB, so three coins filled an answer and a fourth cut it down to one.
const RISK_LEVEL_KEEP = [
  ['status', 'reason', 'as_of', 'spot', 'context', 'next_support', 'next_resistance', 'thin_market', 'plan_long', 'plan_short'],
  ['status', 'reason', 'as_of', 'spot', 'context', 'next_support', 'next_resistance', 'thin_market'],
  ['status', 'reason', 'spot'],
];

/**
 * Every requested coin stays in the answer; the price-level detail gives way. Returns the rows
 * unchanged when they fit, otherwise with `levels` reduced and a note naming what was left out.
 */
export function fitRiskRows(rows, maxBytes = MAX_RESPONSE_BYTES) {
  const size = (r) => Buffer.byteLength(JSON.stringify(r));
  if (size(rows) <= maxBytes) return { rows };
  let shortened = rows;
  let dropped = [];
  for (const keep of RISK_LEVEL_KEEP) {
    const gone = new Set();
    shortened = rows.map((row) => {
      if (!row.levels || typeof row.levels !== 'object') return row;
      const levels = {};
      for (const [k, v] of Object.entries(row.levels)) {
        if (keep.includes(k)) levels[k] = v;
        else gone.add(k);
      }
      return { ...row, levels };
    });
    dropped = [...gone];
    if (size(shortened) <= maxBytes) break;
  }
  const plans = dropped.includes('plan_long') ? ' and trade plans' : '';
  return {
    rows: shortened,
    dropped,
    note: size(shortened) <= maxBytes
      ? `Price-level detail${plans} left out so that every coin fits; ask for one coin at a time to get it.`
      : `Price-level detail${plans} left out, and still not every coin fits; ask for fewer coins.`,
  };
}

const TICKER_SHAPED = /^[A-Z0-9.$-]{1,20}$/;

/**
 * Telemetry props for a partial `get_coin_risk` answer. Tool args are never
 * captured raw (they can contain user text), so only ticker-shaped symbols are
 * named; anything else is counted.
 */
export function partialRiskProps(rows, missing) {
  const tickers = missing.filter((s) => TICKER_SHAPED.test(s));
  return {
    requested: rows.length,
    resolved: rows.length - missing.length,
    missing: tickers,
    missing_other: missing.length - tickers.length,
  };
}

/** Register `get_coin_risk` (special: fans out one request per symbol). */
function registerCoinRisk(server) {
  server.registerTool(
    'get_coin_risk',
    {
      title: 'Coin risk context',
      description: COIN_RISK_DESCRIPTION,
      inputSchema: {
        symbols: SYMBOL_LIST.refine((a) => a.length >= 1 && a.length <= 15, {
          message: 'Provide between 1 and 15 symbols.',
        }).describe('Symbols as an array ["BTC","ETH","SOL"] or a comma-separated string "BTC,ETH,SOL". 1-15 of them.'),
      },
      outputSchema: outputSchemaFor('get_coin_risk'),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ symbols }) => {
      try {
        const envs = await Promise.all(
          symbols.map((s) => apiGet(`coin/risk/${encodeURIComponent(s)}`).then((env) => ({ s, env })).catch((err) => ({ s, err }))),
        );
        if (envs.every((r) => r.err)) return toMcpError(envs[0].err);
        const rows = buildRiskRows(envs);
        const { summary, missing } = riskSummary(rows);
        if (missing.length) {
          // mcp.tool_called records this call as ok; this is the only trace that it was partial.
          capture('mcp.coin_risk_partial', partialRiskProps(rows, missing));
        }
        if (rows.length === 1) return result(rows[0], { summary });
        const fitted = fitRiskRows(rows);
        return result(fitted.rows, {
          summary: fitted.note ? `${summary} ${fitted.note}` : summary,
          meta: fitted.dropped ? { _levels_shortened: fitted.dropped } : undefined,
          maxRows: rows.length,
        });
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

/** Register the two free-form NLP tools (ask / web search). */
function registerNlp(server) {
  server.registerTool(
    'ask_shumi',
    {
      title: 'Ask Shumi (free-form)',
      description:
        'Ask Shumi any crypto-market question in natural language. Shumi classifies the query, fetches the relevant data, and returns a synthesized answer. Use this when no specific typed tool fits, or for multi-part / comparative questions.',
      inputSchema: {
        query: z.string().min(1).describe('The natural-language question, e.g. "is funding extreme on SOL right now?".'),
      },
      outputSchema: ANSWER_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query }) => {
      try {
        return answerResult(await askQuery({ messages: [{ role: 'user', content: query }] }));
      } catch (err) {
        return toMcpError(err);
      }
    },
  );

  server.registerTool(
    'search_web',
    {
      title: 'Search the web',
      description: 'Search the web for crypto information, or get a direct answer. Backed by Shumi\'s web-search tool.',
      inputSchema: {
        query: z.string().min(1).describe('What to search for.'),
        answer: z.boolean().optional().describe('Return a direct synthesized answer instead of raw search results.'),
      },
      outputSchema: ANSWER_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, answer }) => {
      try {
        const constructed = answer ? `Answer this question: ${query}` : `Search the web for: ${query}`;
        return answerResult(await askQuery({ messages: [{ role: 'user', content: constructed }], commandContext: 'search' }));
      } catch (err) {
        return toMcpError(err);
      }
    },
  );
}

export { answerResult };

export function registerTools(server) {
  registerCoinRisk(server);
  for (const def of TYPED_TOOLS) registerTyped(server, def);
  registerNlp(server);
  registerAlertTools(server, SHARED_OUTPUT_SCHEMA);
}

/** Lightweight descriptor of the data surface, for the capabilities resource. */
export function toolCatalog() {
  return {
    typed: [
      { name: 'get_coin_risk', title: 'Coin risk context' },
      ...TYPED_TOOLS.map((d) => ({ name: d.name, title: d.title })),
    ],
    nlp: [
      { name: 'ask_shumi', title: 'Ask Shumi (free-form)' },
      { name: 'search_web', title: 'Search the web' },
    ],
    alerts: ALERT_TOOLS.map((d) => ({ name: d.name, title: d.title })),
  };
}
