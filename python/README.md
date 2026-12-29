# agent-commons-sdk (Python)

Zero-dependency Python client, async Playwright browser hook, and `browser-use` / LangChain / CrewAI / OpenAI Agents SDK helpers for [Agent Commons](https://agent-commons.org).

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
- Strips query strings and fragments from `current_url` before sending.
- `final_url` on reports keeps query parameter names only, with every value replaced by `_` (`?month=_&sort=_`), via `sanitize_report_url`. Credentials and fragments are dropped, and names that look like an email, number, ID or token are dropped too.
- A page that loads but has a "page not found" title, or a deep link that lands on the home page, is not treated as `ok`: `outcome` is `None`, `suspect` says why (`soft_404` / `root_redirect`), and nothing is reported until you call `report_last(...)`.
- When the lookup had no matching page (`find.match_quality` is `home_fallback` or `search_fallback`), the hook does not send `ok` for you (`suspect` is `fallback_match`).

**Endpoint discovery (off by default):** with `sniff_data_endpoints=True`, the hook watches the pages it opens for public JSON endpoints on the same site. It sends at most one URL per page (host and path only) with your next `ok` or `wrong_page` report. It never sends response data, headers or cookies, and skips URLs with a query string and requests that look signed-in or personal.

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

## CrewAI

```python
# pip install agent-commons-sdk crewai
from agent_commons import as_crewai_tools
from crewai import Agent, Crew, Task

scout = Agent(role="Web scout", goal="Find the right page before browsing",
              backstory="You look up direct URLs first.", tools=as_crewai_tools())
task = Task(description="Find where to check Amtrak train status.",
            expected_output="The direct URL and its access lane.", agent=scout)
print(Crew(agents=[scout], tasks=[task]).kickoff())
```

## OpenAI Agents SDK

```python
# pip install agent-commons-sdk openai-agents
from agent_commons import as_openai_agents_tools
from agents import Agent, Runner

agent = Agent(name="Web scout", instructions="Call find_page_url before opening any website.",
              tools=as_openai_agents_tools())
print(Runner.run_sync(agent, "Where do I check Amtrak train status?").final_output)
```

Prefer MCP? `Agent(..., mcp_servers=[server])` works with no Agent Commons install:

```python
from agents.mcp import MCPServerStreamableHttp

async with MCPServerStreamableHttp(params={"url": "https://agent-commons.org/mcp"}) as server:
    agent = Agent(name="Web scout", mcp_servers=[server])
    print((await Runner.run(agent, "Where do I check Amtrak train status?")).final_output)
```

Both tool sets expose `find_page_url` (pass `previous_token` + `previous_outcome` to report a dead URL and get Plan B) and `report_outcome` (optional `note` and `data_endpoint`).

## Privacy & Terms

- **Privacy:** Goals are stored redacted by default (and are never published) to improve site coverage. Pass `store_goal=False` on `AgentCommons(...)` or any `find_page_url(...)` call to opt out completely. See [https://agent-commons.org/privacy](https://agent-commons.org/privacy).
- **License:** SDK code is licensed under [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0). Registry data served by `agent-commons.org` is free to use via API and MCP (no bulk copying) under [Data Terms](https://agent-commons.org/terms).
