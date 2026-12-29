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

// Fail-open site overview (/p/<domain>.md):
const summary = await commons.getSiteSummary("amtrak.com");
```

Use `tryFindPageUrl(...)` to fail open (`null` on timeout/network error) so browsing never crashes.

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

`404` / `blocked` / `needs_login` are reported automatically, and `retryOnFailure` then opens the next-best URL once. An unreported `ok` is sent with the next `gotoGoal`.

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
- **License:** Code is Apache-2.0. Served registry data is free to use via API and MCP under [https://agent-commons.org/terms](https://agent-commons.org/terms) (no bulk copying).
