# agent-commons-sdk (Python)

Zero-dependency Python client, async Playwright browser hook, and `browser-use` / LangChain helpers for [Agent Commons](https://agent-commons.org).

## Install

```bash
pip install agent-commons-sdk
```

Package name: `agent-commons-sdk` · import module: `agent_commons`. (Prefer MCP? Point any MCP client at `https://agent-commons.org/mcp` — zero install, no auth required.)

## Quick start

```python
from agent_commons import AgentCommons

ac = AgentCommons(agent="my-agent", rig="browser")

hit = ac.find_page_url("amtrak.com", "check train status")
print(hit.url)     # https://www.amtrak.com/track-your-train.html
print(hit.way_in)  # plain HTTP request works (seen ...)

# After confirming the page worked (or failed):
ac.report_outcome(hit.report_token, "ok")
```

For fail-open browsing (never raises on timeout/network errors), use `ac.try_find_page_url(...)`. Async equivalents (`afind_page_url`, `atry_find_page_url`, `areport_outcome`, `aget_site_summary`) run off the event loop via `asyncio.to_thread`.

## Async Playwright hook

Wraps Playwright navigation to look up URLs before opening pages and auto-reports clear failures (`404`, `blocked`, `needs_login`) so broken URLs are held immediately, while leaving semantic outcomes (`ok`, `wrong_page`) to your agent via `report_last()`.

```python
from agent_commons import attach_agent_commons

hook = attach_agent_commons(page, rig="browser", recover_on_404=True)

nav = await hook.goto_goal("amtrak.com", "check train status")
# After the agent checks that the page answers the goal:
await hook.report_last("ok")  # or "wrong_page"

hook.detach()
```

Safety defaults built into the hook:
- Never opens templated URLs that still contain `{slot}` placeholders (falls back to `fallback_url`, a ready fallback, or the site home page without binding `report_token`).
- Never reports `None` responses (same-page nav) or `5xx` server errors as failures.
- `recover_on_404=True` only retries same-site URLs and always sends `store_goal=False` for paths derived from 404 URLs.
- Strips query strings and fragments from `current_url` / `final_url` before sending.

## `browser-use`, LangChain & Custom Agents

```python
# browser-use
from agent_commons import register_browser_use_tools
register_browser_use_tools(controller)

# LangChain / LangGraph (requires optional `pip install langchain-core`)
from agent_commons import as_langchain_tools
tools = as_langchain_tools()

# Plain callables for any agent loop
from agent_commons import make_agent_commons_tools
find_page_url, report_outcome = make_agent_commons_tools()
```

## Privacy & Terms

- **Privacy:** Goals are stored redacted by default (and are never published) to improve site coverage. Pass `store_goal=False` on `AgentCommons(...)` or any `find_page_url(...)` call to opt out completely. See [https://agent-commons.org/privacy](https://agent-commons.org/privacy).
- **License:** SDK code is licensed under [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0). Registry data served by `agent-commons.org` is free to use via API and MCP (no bulk copying) under [Data Terms](https://agent-commons.org/terms).
