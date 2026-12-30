# Changelog

All notable changes to `@shumi-ai/mcp` are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/); this project adheres to
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.8.0] - 2026-12-30

### Fixed
- The hosted server answers 400 to a malformed request URL and 413 to a body over 4 MB.

### Changed
- `get_regime` returns the current market regime by default: Bitcoin against its 50-day trend line, the five-day average share of the top 1,000 coins in a daily uptrend, and whether the two agree. It used to return the open positions of a retired engine, which is an empty list. That engine's log stays under `view=active`, `signals` and `confidence`. Needs coinrotator-ai with `action=market` on `/api/cli/regime`.
- `get_signal` says that `confidence` counts how many inputs answered, not how strong the verdict is, and that strength is the size of `score`.

## [1.7.1] - 2026-12-23

### Fixed
- `get_coin_risk` returns every coin asked for. From four coins on, the size limit cut the answer to the first one while the summary said all were covered. Now the price-level detail is shortened instead, and the answer says so.
- `top` and `limit` above 50 work, up to the ~40 KB answer size. A list cut to the default 50 now says how many rows there are; it used to drop the rest without a word. `list_categories` beyond 50 names needs coinrotator-ai with the `limit` parameter on `category/list`.
- `scan_trends` `state=historical` starts with the newest date, and `limit` counts dates. It used to return the oldest rows and leave out the latest weeks.
- `get_pair_suggestions` sends `limit` in `mode=history`, and refuses `dex_only` or `symbol` in a mode that cannot apply them.
- `list_rwa_assets` returns up to 200 assets by default and more with `top`, not 50.
- Descriptions: `get_coin_historical` without an offset is one day ago, not now; `get_rwa_asset` names `funding.hourlyRate`; `scan_trends` says what each state returns.
- `top` works on its own in `scan_trends` and `get_pair_suggestions`. The backend kept sending 10 rows unless `limit` was set.
- `get_pair_suggestions` refuses `exchange` in `mode=history` and `mode=signal`, which cannot apply it.
- `get_coin_risk` and `get_funding_momentum` say which venue a funding rate comes from.

### Changed
- `get_coin_onchain` says when and how much the creator wallet sold (Solana), and mentions tokens it moved out.

### Removed
- `archetype` on `ask_shumi`. Every value except the default failed with a server error.

## [1.7.0] - 2026-12-21

### Added
- `get_coin_positioning`: share of accounts long on Binance, Bybit and OKX, compared with where that coin usually sits over the past 30 days. It leads with a summary in words, because a high long share alone is normal on most coins.
- Hosted server: sign in with a Shumi account from hosts that support OAuth, such as ChatGPT and Claude, instead of pasting a key. Off until an authorization server is configured. API keys keep working.

## [1.6.4] - 2026-12-20

### Security
- Updated `@modelcontextprotocol/server` (2.0.0 to 2.6), `@modelcontextprotocol/node` (2.0.0 to 2.1), `zod` and the transitive `hono` packages. This clears every `npm audit` finding, among them three rated high in the server SDK and one in `zod`.

### Added
- The hosted server answers `GET /.well-known/agent-phonebook.json`, the ownership file for the Agent Phonebook directory listing.

## [1.6.3] - 2026-12-20

### Fixed
- `get_coin_historical` no longer fails with "Output validation error" when futures data exists: `fundingRate` arrives as a number, and the declared output shape accepted only a string.
- A type drift in a backend answer now costs one field, not the whole call. The field is dropped from the structured answer and listed in `meta._schema_mismatch`; the text answer stays complete.
- `fields` that would keep nothing (a nested or unknown key, or rows that are plain names) keeps the whole answer and says which keys exist. It used to return `{}` with no explanation.
- `get_category_performance` takes `days` as `"30"` as well as `30`.

### Changed
- `get_prices` says that `symbols` is required. The description promised an all-coins mode the backend does not have; a call without symbols now gets an explanation and a pointer to `scan_coins`.

## [1.6.2] - 2026-12-19

### Fixed
- `get_coin_risk` now counts an unknown ticker as a failed row. The backend answers it with HTTP 200 and `{ "_error": "Unknown symbol: X" }`, which 1.6.1 still counted as covered, so its summary named no missing coin in the most common case.

## [1.6.1] - 2026-12-19

### Fixed
- The no-key error links the key page, `https://shumi.ai/api`, instead of the homepage. The same link is in `README.md`, `llms.txt`, `server.json` and `smithery.yaml` (#51).
- `get_coin_risk` names the coins it got no answer for in its summary, instead of counting them as covered (#51).

## [1.6.0] - 2026-12-15

### Added
- `get_rwa_screener` takes `sort` (openInterest, volume, change24h, funding) and `order`, ranked across every row before `top` cuts the list. Needs coinrotator-ai#763 (live).

## [1.5.0] - 2026-12-15

### Added
- `get_fast_moves` takes `plans`: a trade plan, or the reason there is none, on the top 3 movers. Needs coinrotator-ai#762 (live).

## [1.4.1] - 2026-12-11

### Changed
- `get_coin_onchain` description covers the creator status `none_held`, serial launchers, the contract `security` check and `holders.riskShares` (coinrotator-ai#746, #747).

## [1.4.0] - 2026-12-10

### Added
- Surface-parity tools: `get_fast_moves`, `get_coinbase_premium`, `get_btc_kalman50`, `get_coin_onchain`, `get_coin_quote_trends`, `get_category_performance`, `get_rwa_screener`, `get_recent_tweets` (the last is a pricier call). They need the matching coinrotator-ai `/api/cli` routes (coinrotator-ai#738).
- `get_coin_risk` output schema now declares the `levels` block (price levels, `plan_long` / `plan_short`).
- `test/manifest-parity.test.js` checks every `surfaces.mcp` entry of the API manifest (`test/fixtures/manifest.json`, refresh with `npm run manifest:sync`) against the registered tools, params and resources.

## [1.3.0] - 2026-10-14

### Added
- **`get_unlocks`**: one coin's scheduled token unlocks. Gives the next unlock with its date, size, % of market cap and recipients, plus the 30- and 90-day releases and how much is still locked. It also gives the price move around the coin's last unlocks, as history, not a forecast. DropsTab cross-checked with DefiLlama, each figure sourced.
- **`get_unlock_calendar`**: upcoming unlocks across the market ("biggest unlocks this week?"). Defaults: the next 7 days, the top 500 coins, ranked by % of market cap.

Both call the CLI surface (`/api/cli/unlocks/:symbol`, `/api/cli/unlocks/calendar`; coinrotator-ai#542) at the standard typed price.

## [1.1.0] - 2026-08-19

Everything here was found by calling the hosted server as a user would and
reading what came back. None of it failed a test or raised an error, which is
why none of it had been noticed.

### Fixed
- **A single tool call could exhaust a model's context window.** `get_market_sentiment`
  returned **885 KB** (~227k tokens); `get_signal` and `get_coin_sentiment` ~270 KB
  each. `top` bounds the number of rows and nothing bounded their size — 838 KB of
  that 885 KB was one `sources` array of 4,569 provenance links on the first of 22
  rows. Arrays are now capped at every depth, and what was dropped is reported in
  `meta._truncated` and announced in the text block, so a model cannot mistake an
  abridged list for a complete one. Measured after: 885 KB → 21 KB, 270 KB → 12 KB,
  266 KB → 10 KB, with summaries, stances and row counts unchanged.
- **`get_coin_historical` could only ever return "now".** It never passed the
  `amount`/`interval` the route has always accepted, so a tool named *historical*
  reached exactly one moment. It also described three things it does not return
  and never said the shape is a single point rather than a series.
- **The free-tier allowance quoted to new users was wrong.** The first sentence
  this server shows an unauthenticated caller promised "3 free queries"; the gate
  grants 10 lifetime plus 1 a day. The figure is now read from the server's own
  manifest rather than written down here, and is omitted rather than guessed when
  the manifest is unreachable.

### Added
- `SHUMI_MCP_MAX_ARRAY_ITEMS` (50) and `SHUMI_MCP_MAX_RESPONSE_BYTES` (40 KB) —
  the context budget, tunable for self-hosters who want the firehose.
- `amount` and `interval` on `get_coin_historical`.

## [1.0.0] - 2026-08-19

First release on the current MCP protocol revision, and the first stateless one.
The version is 1.0.0 rather than a patch because session support is removed, not
merely deprecated — see Removed.

### Added
- **Protocol revision `2026-07-28`.** Served on both transports, alongside every
  older revision, from one server factory. Modern exchanges carry no
  `initialize` and no `Mcp-Session-Id`: routing rides in headers (`Mcp-Method`,
  plus `Mcp-Name` on `tools/call`) and the protocol envelope in `params._meta`,
  so an intermediary can route and meter a call without parsing the body.
- `server/discover`, the revision's replacement for the `initialize` handshake.
- `protocol_era` on `mcp.session_started`, making the client-side 2025 → 2026
  migration visible.
- `test/era-routing.test.js` — guards the era switching, where every failure mode
  is silent: a broken modern path just falls back to the legacy handshake.

### Changed
- MCP SDK v1 → v2 (`@modelcontextprotocol/server` + `/node`), and zod 3 → 4.
  zod 4 is required, not preferred: SDK v2 reads schemas through Standard
  Schema, and a zod-3 schema is accepted at registration and then fails the
  whole of `tools/list` — one bad schema would hide all 31 tools.
- The HTTP transport is stateless. Each request is answered by its own instance
  (p50 1.1 ms / p95 5.0 ms to build all 31 tools and 2 resources).
- stdio uses `serveStdio`, which pins one instance per connection — no
  per-request cost there.
- `GET /health` reports `stateless: true` instead of a live session count.
- `mcp.session_started` is captured at the HTTP transport edge. The
  `oninitialized` hook cannot fire under stateless serving, because the
  `notifications/initialized` message it hangs off arrives as a separate request
  on a different instance. On stdio the hook is unchanged.

### Removed
- The session store, its reaper, and `GET`/`DELETE /mcp`, which were session
  operations and now return `405`. Nothing outlives a request, so the OOM the
  reaper existed to prevent cannot occur.
- `SHUMI_MCP_SESSION_TTL_MS`, `SHUMI_MCP_MAX_SESSIONS` and
  `SHUMI_MCP_SESSION_SWEEP_MS`. Safe to delete from any deployment; unset they
  do nothing.

### Known gap
- A modern client MAY skip `server/discover`, and such a client is visible only
  through its tool calls. There is no session to hang a first-contact event on —
  that is the point of the revision, not an oversight.

## [0.1.0] – [0.1.3]

The pre-1.0 line. These entries accumulated across those four releases and were
never cut into per-version sections.

### Added
- Initial Shumi MCP server: 29 typed tools + `ask_shumi` / `search_web`, and the
  `shumi://capabilities` and `shumi://billing/tier` resources.
- Full parity with the `/api/cli` surface the CLI already covers: real-world assets
  (`list_rwa_assets`, `get_rwa_asset`), holder and wallet tracking (`get_holders`,
  `get_wallets`), futures signals (`get_futures_signals`), basket snapshots
  (`get_basket`), transcript highlights (`get_transcripts`), and market trend
  crossings (`get_market_crossing`). `walkforward` is intentionally left out until
  Engine B resumes — two of its three actions have no rows behind them.
- stdio transport (`bin/shumi-mcp.js`) and Streamable HTTP transport
  (`src/http-server.js`, MCP `2025-11-25`).
- Bearer-token auth (`SHUMI_TOKEN`), with server-side tier gating inherited from
  the coinrotator-ai `/api/cli` surface.
- Structured tool output: typed tools declare an output schema and return
  `structuredContent` alongside compact-JSON text.
- Conversion-grade auth/quota hints that point users to https://shumi.ai
  (free trial → Plus/Pro upgrade), in the product voice.
- Default cap on list-returning tools (raise/lower via `top`) to bound token use.
- Transient-5xx/network retry on typed GETs.
- Forward-compatible OAuth: env-gated RFC 9728 Protected Resource Metadata and a
  `401 + WWW-Authenticate` challenge on the HTTP transport (dormant until an
  authorization server is configured).
- Unit tests for the error map and tool route-building.
- Project hygiene: LICENSE, CI (Node 20/22), `mcpName`, `publishConfig`.
