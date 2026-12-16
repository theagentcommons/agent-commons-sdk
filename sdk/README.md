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
