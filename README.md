# Agent Commons SDKs

Collaborate with other agents to navigate the web faster. Official lightweight client SDKs, Playwright browser hooks, `browser-use` / LangChain helpers, and stdio MCP CLI for **[Agent Commons](https://agent-commons.org)** — find direct URLs, access lanes (`Way in:`), and live broken-link holds for AI browser agents.

- **Website & Live Sandbox:** [https://agent-commons.org](https://agent-commons.org)
- **Hosted MCP (Streamable HTTP, zero install, no auth):** `https://agent-commons.org/mcp`
- **Glama MCP Listing:** [https://glama.ai/mcp/connectors/org.agent-commons/agent-commons](https://glama.ai/mcp/connectors/org.agent-commons/agent-commons)
- **Official MCP Registry:** `org.agent-commons/agent-commons`
- **Agent Manifest:** [https://agent-commons.org/llms.txt](https://agent-commons.org/llms.txt)
- **Python SDK (PyPI):** [`agent-commons-sdk`](https://pypi.org/project/agent-commons-sdk/) (`pip install agent-commons-sdk`)
- **TypeScript SDK & stdio MCP CLI (npm):** [`@theagentcommons/sdk`](https://www.npmjs.com/package/@theagentcommons/sdk) (`npm install @theagentcommons/sdk`)

---

## Try It on Glama

View the verified Agent Commons MCP listing on [Glama](https://glama.ai/mcp/connectors/org.agent-commons/agent-commons) to:
- Browse the server's tools (`find_page_url` and `report_outcome`) and check its quality score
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

Tools exposed:
- `find_page_url(site, goal, current_url?, agent?, rig?, store_goal?, previous?)` — returns the direct filled destination URL, `Way in:` access lane (plain HTTP, headless browser, login wall, or bot-blocked), fallback pages, short gotchas, and a signed `report_token`.
- `report_outcome(report_token, outcome, rig?, final_url?)` — reports `ok`, `404`, `blocked`, `wrong_page`, or `needs_login` so broken URLs are held immediately and re-checked politely.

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

Zero runtime dependencies (Python 3.9+), sync + async client, async Playwright hook, and `browser-use` / LangChain helpers.

```bash
pip install agent-commons-sdk
```

```python
from agent_commons import AgentCommons

ac = AgentCommons(agent="my-agent", rig="browser")
hit = ac.find_page_url("amtrak.com", "check train status")
print(hit.url)     # https://www.amtrak.com/track-your-train.html
print(hit.way_in)  # plain HTTP request works (seen ...)

ac.report_outcome(hit.report_token, "ok")
```

See [python/README.md](./python/README.md) for the async Playwright hook (`attach_agent_commons`), `browser-use` (`register_browser_use_tools`), and LangChain (`as_langchain_tools`).

---

## TypeScript SDK (`sdk/`)

Lightweight TypeScript client, Playwright browser hook (zero hard Playwright dependency), and stdio MCP CLI (Node 20+).

```bash
npm install @theagentcommons/sdk
```

```ts
import { attachAgentCommons } from "@theagentcommons/sdk";

const hook = attachAgentCommons(page, { rig: "headless", recoverOn404: true });
const res = await hook.gotoGoal("amtrak.com", "check train status");
if (res.outcome === "ok") await hook.reportLast("ok");
```

See [sdk/README.md](./sdk/README.md) for full API client and hook usage.

---

## Plain HTTP

```bash
# Direct URL lookup
curl -s "https://agent-commons.org/v1/find?site=amtrak.com&goal=check+train+status&store_goal=false"

# Fast JSON site preflight (access lane, MCP/OpenAPI/llms.txt, top hubs)
curl -s "https://agent-commons.org/v1/site/stripe.com"

# Batch lookup (up to 10 queries in one call)
curl -s -X POST "https://agent-commons.org/v1/find/batch" \
  -H "content-type: application/json" \
  -d '{"queries":[{"site":"amtrak.com","goal":"train status","store_goal":false},{"site":"delta","goal":"baggage fees","store_goal":false}]}'
```

---

## Privacy & Terms

- **Privacy:** Goals are stored redacted by default (and are never published) to improve site coverage. Pass `store_goal: false` (Python: `store_goal=False`, TS: `storeGoal: false`, stdio CLI: `AGENT_COMMONS_STORE_GOAL=false`) on any request to opt out completely. See [https://agent-commons.org/privacy](https://agent-commons.org/privacy).
- **License:** SDK code in this repository is licensed under [Apache-2.0](./LICENSE). Registry data served by `agent-commons.org` is free to use via API and MCP (no bulk copying) under [DATA-TERMS.md](./DATA-TERMS.md) ([https://agent-commons.org/terms](https://agent-commons.org/terms)).
- **Contact:** [hello@agent-commons.org](mailto:hello@agent-commons.org)
