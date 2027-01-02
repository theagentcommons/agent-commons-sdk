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

`hit.access` and `hit.health` are typed: `hit.access.lane`, `hit.access.recommended_action`, `hit.access.requires_auth`, `hit.access.mcp_url`, `hit.access.data_endpoints`, `hit.health.ok_count`, `hit.health.fail_count`, `hit.health.verified_at`. Both are still plain dicts, so `hit.access["lane"]` keeps working. `hit.template_url` is the raw `{slot}` template when `hit.url` is its slot-free parent page.

`ac.get_me()` (async: `aget_me`) returns your API key's status from `GET /v1/me`: `plan`, `tier`, `cold_limit_per_min`, `daily_cold_quota`, `monthly_cold_quota`, `cold_used_today`, `cold_used_this_month`, `contributor_boost`, `pricing_url` and `billing_portal_url` (`None` means no limit, or a server that does not report the field). It needs `api_key` and raises `RuntimeError` without a valid one.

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

## Smart router

`smart_fetch_or_browse` turns a lookup into one plan, so you only start a browser when the page needs one:

```python
from agent_commons import smart_fetch_or_browse

route = smart_fetch_or_browse("amtrak.com", "check train status")
# route.plan: "fetch_json" | "fetch_html" | "call_mcp" | "open_headless" | "open_browser" | "hand_to_human"
run = route.execute(browse_fn=lambda req: my_browser.open(req["url"], req["mode"]))
if run.status == "fetched":
    print(run.body)
route.report("ok")  # or "wrong_page"
```

Pass `find=` instead of a site and goal to plan from an answer you already have. `plan_route(find)` is the same table with no network at all. In async code use `await route.aexecute(...)`, which also awaits an async `browse_fn`. First matching row wins (the TypeScript SDK uses the same table and the same test cases):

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

`requires_auth: true` counts as `needs_login`. "Page URL is JSON" means its path ends in `.json` or it is one of the site's published JSON endpoints. A weak match is never fetched directly: the page is a home or search page that does not answer the goal, so `confident` is false and you navigate from it. Pass `can_call_mcp=False` if your agent cannot speak MCP. The SDK does not speak MCP itself: for `call_mcp`, connect to `route.url` with your own client.

**No evasion.** The router never tries to get around a block:

- A `bot_blocked`, `needs_login` or `geo_locked` page is never fetched and never passed to `browse_fn`. It goes to something the site itself publishes for agents, or to a human.
- `execute()` sends one `GET` with two headers of its own: `User-Agent: agent-commons-sdk-python/<version> (+https://agent-commons.org)` and `Accept` (`application/json`, or `text/html,application/xhtml+xml;q=0.9,*/*;q=0.1`). `urllib` adds `Host`, `Accept-Encoding: identity` and `Connection: close`. No cookies, no `Authorization`, and never your Agent Commons API key. You can pass your own `user_agent` to name your agent; a browser-looking one (`Mozilla/...`) is rejected.
- A `401`, `403`, `429` or challenge page ends the run with `status` `"blocked"` or `"needs_login"`. It is not retried, and `browse_fn` is not called. The `open_headless` fallback is used only for an unverified (`unknown`) lane whose plain request failed for another reason (network error, timeout, 5xx, unusable content).
- It only requests URLs from the lookup, on the lookup's own site. Redirects are followed by hand (3 at most), each hop must stay on that site and may not drop from https to http, and a URL with an unfilled `{slot}` is never requested.
- Limits: 10 s for the whole request and 2 MB of response by default (`timeout_s`, `max_bytes`).

`execute()` reports a `404`, `blocked` or `needs_login` on the looked-up page for you (`auto_report=False` turns that off). It never reports `ok`; call `route.report()` once you know whether the page answered the goal. URLs come from `/v1/find`, which already applies the site's `robots.txt` for the `agent` name you pass.

## Fleet telemetry (opt-in, off by default)

`BeaconReporter` lets a fleet share which sites are turning agents away. It does nothing unless you construct it with `enabled=True`: no request, no thread or timer, nothing kept in memory. No environment variable turns it on.

```python
from agent_commons import BeaconReporter

beacon = BeaconReporter(enabled=True, rig="browser")
response = await page.goto(url)
beacon.record(page.url, status=response.status if response else None)
beacon.close()  # sends what is queued
```

Each signal is exactly five fields: `{domain, path_pattern, rig, status_class, bot_manager}`. Never sent: query strings, fragments, cookies, request or response headers, page content, titles or goals. The path is reduced before it leaves your process (`beacon_path_pattern`), and the server reduces it again:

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

`status_class` is one of `2xx`, `3xx`, `401`, `403`, `404`, `429`, `4xx`, `5xx`, `challenge`, `network_error`. `bot_manager` is a vendor name from a fixed list (or `None`); `beacon_bot_manager(headers)` derives it from response header names only.

Signals wait in a bounded queue (500 by default; the oldest are dropped) and are posted to `POST /v1/telemetry/beacon` in batches of 50, every 30 seconds on a daemon timer, on `flush()` and on `close()`. `flush()` and `close()` make a blocking request, so call them off the event loop in async code. A failed or rate-limited send is dropped, never retried, and nothing here raises into your code. The service keeps signals only for sites it already maps, and they never hold a page, change a lane or count as outcome reports.

## Privacy & Terms

- **Privacy:** Goals are stored redacted by default (and are never published) to improve site coverage. Pass `store_goal=False` on `AgentCommons(...)` or any `find_page_url(...)` call to opt out completely. See [https://agent-commons.org/privacy](https://agent-commons.org/privacy).
- **Telemetry:** Off by default. `BeaconReporter` sends anything only when you construct it with `enabled=True`; see "Fleet telemetry" above for exactly what is sent.
- **License:** SDK code is licensed under [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0). Registry data served by `agent-commons.org` is free to use via API and MCP (no bulk copying) under [Data Terms](https://agent-commons.org/terms).
