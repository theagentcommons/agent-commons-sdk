# @theagentcommons/sdk

Lightweight TypeScript client, Playwright browser hook, and stdio MCP CLI for [Agent Commons](https://agent-commons.org) — direct URLs, `Way in:` access lanes, and live outcome holds for AI browser agents.

## Install

```bash
npm install @theagentcommons/sdk
```

## API client

```ts
import { AgentCommons } from "@theagentcommons/sdk";

const commons = new AgentCommons();
const hit = await commons.findPageUrl({
  site: "amtrak.com",
  goal: "check train status",
});
console.log(hit.url, hit.way_in);

await commons.reportOutcome({
  reportToken: hit.report_token,
  outcome: "ok",
});

// Fail-open site preflight JSON (/v1/site/<domain>) and markdown overview (/p/<domain>.md):
const site = await commons.getSite("amtrak.com"); // includes access_lanes, agent_files, rig_rates
const summary = await commons.getSiteSummary("amtrak.com");
```

Use `tryFindPageUrl(...)` to fail open (`null` on timeout/network error) so browsing never crashes.

`FindResult` returns `url`, `way_in`, `ready`, `notes`, `fallbacks`, and optional structured metadata when available:
- `access` — structured lane (`lane`, `recommended_action`, `bot_manager`, `requires_auth`, `observed_at`) and published agent files (`mcp_url`, `openapi_url`, `llms_txt`, `data_endpoints`)
- `health` — observed reliability counters (`ok_count`, `fail_count`, `verified_at`)
- `match_quality` — `"exact" | "hub" | "search_fallback" | "home_fallback" | "unmapped"`
- `template_url` — raw `{slot}` template URL when `url` fell back to a slot-free parent page
- `shortcut` — highest-value verified browser-skip shortcut (`kind`, `url`, `ready`, `description`)
- `card_meta` — matched card `url_pattern`, `missing_slots`, `params`, `filters`, and `fields`

`getMe()` returns your API key's status from `GET /v1/me`: `plan`, `tier`, `cold_limit_per_min`, `daily_cold_quota`, `monthly_cold_quota`, `cold_used_today`, `cold_used_this_month`, `contributor_boost`, `pricing_url` and `billing_portal_url` (`null` means no limit). It needs `apiKey` and throws `AgentCommonsError` (status 401) without a valid one.

`getSite(domain)` returns `SitePreflight | null`, including `access_lanes`, `agent_files`, `top_pages`, and optional `rig_rates` (14-day per-rig `observations`, `ok`, `blocked`, and `ok_rate` for `"plain" | "headless" | "browser" | "extension"`).

## Playwright browser hook

Zero hard dependency on Playwright — works with `playwright`, `playwright-core`, or any compatible `Page`:

```ts
import { attachAgentCommons } from "@theagentcommons/sdk";

const hook = attachAgentCommons(page, {
  rig: "headless",
  recoverOn404: true, // optional: ask /v1/find once if a direct page.goto() 404s
});

const res = await hook.gotoGoal("amtrak.com", "check train status");
console.log(res.finalUrl, res.outcome); // auto-reports 404 / blocked / needs_login

// Confirm once you know whether the page matched the goal:
if (res.outcome === "ok") {
  await hook.reportLast("ok"); // or "wrong_page"
}
```

`404` / `blocked` / `needs_login` are reported automatically, and `retryOnFailure` then opens the next-best URL once. An unreported `ok` is sent with the next `gotoGoal`.

What the hook sends, and what it does not:

- `current_url` is sent without its query string or fragment.
- `final_url` on reports keeps query parameter names only, with every value replaced by `_` (`?month=_&sort=_`), via `sanitizeReportUrl`. Credentials and fragments are dropped, and names that look like an email, number, ID or token are dropped too.
- A page that loads but has a "page not found" title, or a deep link that lands on the home page, is not treated as `ok`: `outcome` is `null`, `suspect` says why (`soft_404` / `root_redirect`), and nothing is reported until you call `reportLast(...)`.
- When the lookup had no matching page (`find.match_quality` is `home_fallback` or `search_fallback`), the hook does not send `ok` for you (`suspect` is `fallback_match`).

**Endpoint discovery (off by default):** with `sniffDataEndpoints: true`, the hook watches the pages it opens for public JSON endpoints on the same site. It sends at most one URL per page (host and path only) with your next `ok` or `wrong_page` report. It never sends response data, headers or cookies, and skips URLs with a query string and requests that look signed-in or personal.

## Stagehand

Works with Stagehand v2, v3 and v4, with no hard dependency. Shown for v4 (on v2/v3, pass your `stagehand` after `await stagehand.init()`):

```ts
import { localBrowser, Stagehand } from "@browserbasehq/stagehand";
import { withAgentCommons } from "@theagentcommons/sdk/stagehand";

const browser = await localBrowser.launch();
const model = { modelName: "openai/gpt-5.4-mini", apiKey: process.env.OPENAI_API_KEY } as const;
const stagehand = await Stagehand.create({ browser, model });
const commons = withAgentCommons(stagehand, { retryOnFailure: true });

const res = await commons.gotoGoal("amtrak.com", "check train status");
console.log(res.finalUrl, res.wayIn, res.notes);
await stagehand.act("open the train status form");
await commons.reportLast("ok"); // or "wrong_page"
```

The wrapper also exposes the client's read-only calls, which open nothing: `commons.getSite(site)` (lanes and published agent files for a site), `commons.discover(goal)` (find the official site when you don't know the domain) and `commons.findBatch(queries)` (up to 10 lookups in one request).

**`recoverOn404` (off by default):** with `withAgentCommons(stagehand, { recoverOn404: true })`, when `gotoGoal` opens the looked-up URL and the server answers 404 or 410, the wrapper reports that and opens the first ready same-site entry of the lookup's own `fallbacks`, once. The result has `recovered: true` and `recoveredFrom`. It makes one attempt per `gotoGoal`, does no second lookup, and is never used for `blocked` or `needs_login` pages, for pages that load but say "not found", or together with `retryOnFailure` (which already asks the service for a Plan B).

## Smart router

`smartFetchOrBrowse` turns a lookup into one plan, so you only start a browser when the page needs one:

```ts
import { smartFetchOrBrowse } from "@theagentcommons/sdk/router";

const route = await smartFetchOrBrowse({ site: "amtrak.com", goal: "check train status" });
// route.plan: "fetch_json" | "fetch_html" | "call_mcp" | "open_headless" | "open_browser" | "hand_to_human"
const run = await route.execute({ browseFn: ({ url, mode }) => myBrowser.open(url, mode) });
if (run.status === "fetched") console.log(run.body ?? run.json);
await route.report("ok"); // or "wrong_page"
```

Pass `find` instead of `site`/`goal` to plan from an answer you already have. `planRoute(find)` is the same table with no network at all. First matching row wins:

| # | When | Plan | Target |
|---|------|------|--------|
| 1 | lane `bot_blocked`, `needs_login` or `geo_locked`, and the site publishes an MCP server | `call_mcp` | MCP URL |
| 2 | same lanes, site publishes a same-site public JSON endpoint | `fetch_json` | that endpoint |
| 3 | same lanes, nothing published | `hand_to_human` | none |
| 4 | no usable page URL (not ready, unfilled `{slot}`, off-site, not http/https), MCP server | `call_mcp` | MCP URL |
| 5 | no usable page URL, JSON endpoint | `fetch_json` | that endpoint |
| 6 | no usable page URL, nothing published | `hand_to_human` | none |
| 7 | weak match (`home_fallback`, `search_fallback`, `unmapped`), lane `browser` | `open_browser` | page URL |
| 8 | weak match, any other lane | `open_headless` | page URL |
| 9 | lane `plain_request`, page URL is JSON | `fetch_json` | page URL |
| 10 | lane `plain_request` | `fetch_html` | page URL |
| 11 | lane `headless` | `open_headless` | page URL |
| 12 | lane `browser` | `open_browser` | page URL |
| 13 | lane `unknown` or missing, page URL is JSON | `fetch_json`, fallback `open_headless` | page URL |
| 14 | lane `unknown` or missing | `fetch_html`, fallback `open_headless` | page URL |

`requires_auth: true` counts as `needs_login`. "Page URL is JSON" means its path ends in `.json` or it is one of the site's published JSON endpoints. A weak match is never fetched directly: the page is a home or search page that does not answer the goal, so `confident` is false and you navigate from it. Pass `canCallMcp: false` if your agent cannot speak MCP. The SDK does not speak MCP itself: for `call_mcp`, connect to `route.url` with your own client.

**No evasion.** The router never tries to get around a block:

- A `bot_blocked`, `needs_login` or `geo_locked` page is never fetched and never passed to `browseFn`. It goes to something the site itself publishes for agents, or to a human.
- `execute()` sends one `GET` and sets two headers: `User-Agent: agent-commons-sdk-js/0.3 (+https://agent-commons.org)` and `Accept` (`application/json`, or `text/html,application/xhtml+xml;q=0.9,*/*;q=0.1`). Your runtime's `fetch` adds its usual transport headers (in Node: `Host`, `Connection`, `Accept-Encoding`, `Accept-Language: *`, `Sec-Fetch-Mode`). No cookies, no `Authorization`, no referrer, and never your Agent Commons API key. You can pass your own `userAgent` to name your agent; a browser-looking one (`Mozilla/...`) is rejected.
- A `401`, `403`, `429` or challenge page ends the run with `status: "blocked"` or `"needs_login"`. It is not retried, and `browseFn` is not called. The `open_headless` fallback is used only for an unverified (`unknown`) lane whose plain request failed for another reason (network error, timeout, 5xx, unusable content).
- It only requests URLs from the lookup, on the lookup's own site. Redirects are followed by hand (3 at most), each hop must stay on that site and may not drop from https to http, and a URL with an unfilled `{slot}` is never requested.
- Limits: 10 s for the whole request and 2 MB of response by default (`timeoutMs`, `maxBytes`).

`execute()` reports a `404`, `blocked` or `needs_login` on the looked-up page for you (`autoReport: false` turns that off). It never reports `ok`; call `route.report()` once you know whether the page answered the goal. URLs come from `/v1/find`, which already applies the site's `robots.txt` for the `agent` name you pass.

## Fleet telemetry (opt-in, off by default)

`BeaconReporter` lets a fleet share which sites are turning agents away. It does nothing unless you construct it with `enabled: true`: no request, no timer, nothing kept in memory. No environment variable turns it on.

```ts
import { BeaconReporter } from "@theagentcommons/sdk/beacon";

const beacon = new BeaconReporter({ enabled: true, rig: "browser" });
const response = await page.goto(url);
beacon.record({ url: page.url(), status: response?.status() ?? null });
await beacon.close(); // sends what is queued
```

Each signal is exactly five fields: `{ domain, path_pattern, rig, status_class, bot_manager }`. Never sent: query strings, fragments, cookies, request or response headers, page content, titles or goals. The path is reduced before it leaves your process (`beaconPathPattern`), and the server reduces it again:

1. Everything from the first `?` or `#` is dropped, along with `;matrix` parameters.
2. Each path segment becomes a placeholder when it could identify something: `{email}` for an address; `{uuid}`, `{n}` (all digits) and `{hex}` (8 or more hex characters); `{id}` for anything else with a digit in it (except `v1` to `v99`), anything percent-encoded or non-ASCII, anything over 40 characters, and token-like mixed-case strings. Other segments are lower-cased.
3. The segment after `users`, `account`, `orders`, `reset`, `token` and similar words is always `{id}`.
4. At most 6 segments and 160 characters are kept; the rest is a final `{more}`.

| URL | Sent as |
|-----|---------|
| `https://www.shop.example/products/12345?ref=abc` | `shop.example` + `/products/{n}` |
| `https://shop.example/users/jane.doe/orders/991234` | `shop.example` + `/users/{id}/orders/{n}` |
| `https://shop.example/contact/jane@example.com` | `shop.example` + `/contact/{email}` |
| `https://shop.example/blog/top-10-tips#comments` | `shop.example` + `/blog/{id}` |
| `https://127.0.0.1/admin`, `file:///etc/passwd` | nothing |

`status_class` is one of `2xx`, `3xx`, `401`, `403`, `404`, `429`, `4xx`, `5xx`, `challenge`, `network_error`. `bot_manager` is a vendor name from a fixed list (or `null`); `beaconBotManager(headers)` derives it from response header names only.

Signals wait in a bounded queue (500 by default; the oldest are dropped) and are posted to `POST /v1/telemetry/beacon` in batches of 50, every 30 seconds, on `flush()` and on `close()`. A failed or rate-limited send is dropped, never retried, and nothing here throws into your code. The service keeps signals only for sites it already maps, and they never hold a page, change a lane or count as outcome reports.

## Stdio MCP CLI

Most clients can connect directly to the hosted Streamable-HTTP MCP endpoint at `https://agent-commons.org/mcp` with zero install. For stdio-only MCP clients:

```json
{
  "mcpServers": {
    "agent-commons": {
      "command": "npx",
      "args": ["-y", "-p", "@theagentcommons/sdk", "agent-commons-mcp"]
    }
  }
}
```

## Privacy & terms
- **Privacy:** Goals are stored redacted by default to improve site coverage and are never published. Pass `storeGoal: false` (or `AGENT_COMMONS_STORE_GOAL=false` for the CLI) to opt out completely.
- **Telemetry:** Off by default. `BeaconReporter` sends anything only when you construct it with `enabled: true`; see "Fleet telemetry" above for exactly what is sent.
- **License:** Code is Apache-2.0. Served registry data is free to use via API and MCP under [https://agent-commons.org/terms](https://agent-commons.org/terms) (no bulk copying).
