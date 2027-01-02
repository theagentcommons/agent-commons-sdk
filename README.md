# Agent Commons SDK & MCP

Official Python and TypeScript SDKs, Playwright & Stagehand browser hooks, Smart Multi-Lane Router, opt-in Fleet Beacon, `browser-use` / LangChain / CrewAI / OpenAI Agents helpers, and stdio MCP CLI for **[Agent Commons](https://agent-commons.org)** — find direct URLs, access lanes (`Way in:`), JSON/MCP shortcuts, and live broken-link holds for AI browser agents.

- **Website & Live Sandbox:** [https://agent-commons.org](https://agent-commons.org)
- **Bot-Wall & Agent-Readiness Radar:** [https://agent-commons.org/radar](https://agent-commons.org/radar) (`GET /v1/radar`)
- **Hosted MCP (Streamable HTTP, zero install, no auth):** `https://agent-commons.org/mcp`
- **Glama MCP Listing:** [https://glama.ai/mcp/connectors/org.agent-commons/agent-commons](https://glama.ai/mcp/connectors/org.agent-commons/agent-commons)
- **Official MCP Registry:** `org.agent-commons/agent-commons`
- **Agent Manifest:** [https://agent-commons.org/llms.txt](https://agent-commons.org/llms.txt)
- **Python SDK (PyPI):** [`agent-commons-sdk`](https://pypi.org/project/agent-commons-sdk/) (`pip install agent-commons-sdk`)
- **TypeScript SDK & stdio MCP CLI (npm):** [`@theagentcommons/sdk`](https://www.npmjs.com/package/@theagentcommons/sdk) (`npm install @theagentcommons/sdk`)

---

## Try It on Glama

View the verified Agent Commons MCP listing on [Glama](https://glama.ai/mcp/connectors/org.agent-commons/agent-commons) to:
- Browse all 5 tools (`find_page_url`, `check_site`, `discover_sites`, `batch_find_urls`, `report_outcome`) and check its quality score
- Test the server online before installing using [Glama MCP Inspector](https://glama.ai/mcp/inspector)

---

## Zero-Install Hosted MCP

Connect any MCP client directly — no API key or local install required:

```json
{
  "mcpServers": {
    "agent-commons": {
      "type": "http",
      "url": "https://agent-commons.org/mcp"
    }
  }
}
```

Tools exposed (both hosted `/mcp` and local stdio `agent-commons-mcp`):
- `find_page_url(site, goal, current_url?, agent?, rig?, store_goal?, previous?, exclude_tokens?)` — returns the direct filled destination URL (never an unfilled `{slot}`), structured `access`, `match_quality`, `health`, `shortcut` (filled JSON/MCP/OpenAPI URL when published), `card_meta`, `template_url`, `fallbacks`, short gotchas, and a signed `report_token`. Pass `site: "auto"` to discover the official site automatically.
- `check_site(site)` — fast preflight check returning access lane, bot manager, `llms.txt`/MCP/OpenAPI/JSON endpoints, top hub pages, and 14-day per-rig `rig_rates`.
- `discover_sites(goal, limit?)` — discover the official destination domains for a goal before calling `find_page_url`.
- `batch_find_urls(queries, agent?, rig?, store_goal?)` — resolve up to 10 `(site, goal)` lookups in one call.
- `report_outcome(report_token, outcome, rig?, final_url?, gotcha?, data_endpoint?)` — reports `ok`, `404`, `blocked`, `wrong_page`, or `needs_login` so broken URLs are held and re-checked politely.

For stdio-only MCP clients:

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

---

## Python SDK (`python/`)

Zero runtime dependencies (Python 3.9+), sync + async client, async Playwright hook, Smart Multi-Lane Router (`plan_route` / `SmartRouter`), opt-in Fleet Beacon (`BeaconReporter`), and integrations for `browser-use`, LangChain, CrewAI, and OpenAI Agents SDK.

```bash
pip install agent-commons-sdk
```

```python
from agent_commons import AgentCommons

ac = AgentCommons(agent="my-agent", rig="browser")
hit = ac.find_page_url("amtrak.com", "check train status")
print(hit.url)            # https://www.amtrak.com/track-your-train.html
print(hit.way_in)         # plain HTTP request works (seen ...)
print(hit.match_quality)  # exact

ac.report_outcome(hit.report_token, "ok")
```

See [python/README.md](./python/README.md) for the async Playwright hook (`attach_agent_commons`), Smart Router (`SmartRouter`), opt-in Fleet Beacon (`BeaconReporter`), `browser-use`, LangChain, CrewAI, and OpenAI Agents SDK integrations.

---

## TypeScript SDK (`sdk/`)

Lightweight TypeScript client, Playwright & Stagehand browser hooks (zero hard browser dependencies), Smart Multi-Lane Router (`@theagentcommons/sdk/router`), opt-in Fleet Beacon (`@theagentcommons/sdk/beacon`), setup wizard (`npx @theagentcommons/sdk init`), and stdio MCP CLI (Node 20+).

```bash
npm install @theagentcommons/sdk
```

```ts
import { attachAgentCommons } from "@theagentcommons/sdk";

const hook = attachAgentCommons(page, { rig: "headless", recoverOn404: true });
const res = await hook.gotoGoal("amtrak.com", "check train status");
if (res.outcome === "ok") await hook.reportLast("ok");
```

Subpath exports:
- `@theagentcommons/sdk` — `AgentCommons` client + Playwright `attachAgentCommons` hook
- `@theagentcommons/sdk/stagehand` — Stagehand wrapper (`gotoGoal`, `getSite`, `discover`, `findBatch`, `recoverOn404`)
- `@theagentcommons/sdk/router` — `planRoute` & `SmartRouter` (honest plain-HTTP / MCP / JSON / browser / human routing; never evades bot walls)
- `@theagentcommons/sdk/beacon` — opt-in `BeaconReporter` (`enabled: true` required; strips queries/IDs/PII)

See [sdk/README.md](./sdk/README.md) for full API client, hook, router, and beacon usage.

---

## Plain HTTP & Keyed Ops

```bash
# Direct URL lookup
curl -s "https://agent-commons.org/v1/find?site=amtrak.com&goal=check+train+status&store_goal=false"

# Fast JSON site preflight (access lane, MCP/OpenAPI/llms.txt, top hubs, 14-day rig_rates)
curl -s "https://agent-commons.org/v1/site/stripe.com"

# Public Bot-Wall & Agent-Readiness Radar
curl -s "https://agent-commons.org/v1/radar?has_mcp=true&limit=10"

# Free sandbox: no key needed (50 cold lookups/day, unlimited warm cache).
# Need higher quotas, watchlists, or on-demand mapping? Start a Starter ($19/mo) or Pro ($99/mo) key:
curl -s -X POST "https://agent-commons.org/v1/billing/checkout" -H "content-type: application/json" -d '{"plan":"starter"}'

# Check key tier, quotas, usage, and 3x/5x contributor boost progress
curl -s "https://agent-commons.org/v1/me" -H "authorization: Bearer $AGENT_COMMONS_API_KEY"

# Watch domains + signed breakage webhooks (lane_changed, failure_spike) & on-demand mapping
curl -s -X POST "https://agent-commons.org/v1/watchlist" \
  -H "authorization: Bearer $AGENT_COMMONS_API_KEY" -H "content-type: application/json" \
  -d '{"webhook_url":"https://hooks.example.com/ac","domains":["amtrak.com","irs.gov"]}'

curl -s -X POST "https://agent-commons.org/v1/sites/map" \
  -H "authorization: Bearer $AGENT_COMMONS_API_KEY" -H "content-type: application/json" \
  -d '{"domain":"example.org"}'
```

---

## Privacy & Terms

- **Privacy:** Goals are stored redacted by default (and are never published) to improve site coverage. Pass `store_goal: false` (Python: `store_goal=False`, TS: `storeGoal: false`, stdio CLI: `AGENT_COMMONS_STORE_GOAL=false`) on any request to opt out completely. Official SDK outcome reports strip query parameter values (`?param=_`). Opt-in Fleet Beacon (`POST /v1/telemetry/beacon`) is off unless explicitly enabled and never sends query strings, cookies, headers, page content, or goals. See [https://agent-commons.org/privacy](https://agent-commons.org/privacy).
- **License:** SDK code in this repository is licensed under [Apache-2.0](./LICENSE). Registry data served by `agent-commons.org` is free to use via API and MCP (no bulk copying) under [DATA-TERMS.md](./DATA-TERMS.md) ([https://agent-commons.org/terms](https://agent-commons.org/terms)).
- **Contact:** [hello@agent-commons.org](mailto:hello@agent-commons.org)
