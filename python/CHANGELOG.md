# Changelog

All notable changes to `agent-commons-sdk`.

## 0.3.1

### Added

- `get_me()` / `aget_me()` and `MeResult`: plan, tier, cold-lookup limits and usage for your API key (`GET /v1/me`).
- `FindResult.access` and `FindResult.health` are now `FindAccess` and `FindHealth`, with typed properties (`access.lane`, `access.recommended_action`, `access.http_status`, `access.probe_method`, `health.ok_count`, ...). Both are still dicts, so existing `access["lane"]` code is unaffected.

### Fixed

- `register_browser_use_tools` failed on browser-use 0.11.x with `PydanticUserError: find_page_url_Params is not fully defined`. It now works on 0.11.x and 1.0.x.

## 0.3.0

### Added

- **CrewAI and OpenAI Agents SDK:** `as_crewai_tools()` and `as_openai_agents_tools()` return ready-made tools. Neither framework is a required dependency.
- **Plan B:** with `retry_on_failure=True`, the Playwright hook reports a `404`, `blocked` or `needs_login` page and opens the next-best URL once. Off by default.
- **Endpoint discovery:** with `sniff_data_endpoints=True`, the Playwright hook notices public same-site JSON endpoints and sends at most one URL per page (host and path only) with your next `ok` or `wrong_page` report. Off by default.
- `report_outcome` and `PreviousOutcome` accept `data_endpoint`, and the hook's `report_last` accepts `note`.
- The browser-use, LangChain and plain-callable tools accept `previous_token`, `previous_outcome` and `previous_note` to report a dead URL and get another one, and a `note` on outcome reports.
- `sanitize_report_url`, used for every `final_url` the SDK sends. It keeps query parameter names with values replaced by `_` (`?month=_&sort=_`) and drops credentials, fragments, and names that look like an email, number, ID or token.
- `navigation_suspect`, and a `suspect` field on `goto_goal` results (`soft_404`, `root_redirect`, `fallback_match` or `None`).
- `FindResult.match_quality` (optional): `exact`, `hub`, `search_fallback`, `home_fallback` or `unmapped`.
- **Smart router:** `smart_fetch_or_browse` (also `plan_route`) turns a lookup into one plan: `fetch_json`, `fetch_html`, `call_mcp`, `open_headless`, `open_browser` or `hand_to_human`. `execute()` / `aexecute()` run the plain-HTTP plans without a browser and call your `browse_fn` only when the page needs one. Blocked, login-only and geo-locked pages are never fetched or opened; a 401/403/429 or challenge page ends the run.
- **Fleet telemetry, off by default:** `BeaconReporter` sends `{domain, path_pattern, rig, status_class, bot_manager}` in batches, only when constructed with `enabled=True`. No query strings, cookies, headers, page content or goals. Also `beacon_path_pattern`, `beacon_location`, `beacon_signal`, `beacon_status_class`, `beacon_bot_manager`.

### Changed

- `final_url` on reports used to be sent with no query string. It now includes parameter names (never values), so the service can learn which parameters a page takes. `current_url` is unchanged: no query string.
- `find_batch` now cleans `final_url` in a `previous` given as a plain dict; before, it was sent as written.
- The browser hook no longer treats a page as `ok` when its title says "page not found" or when a deep link lands on the home page. `outcome` is `None` and nothing is reported for it automatically.
- The browser hook no longer sends `ok` for you when the lookup returned a home or search fallback (`match_quality` of `home_fallback` or `search_fallback`). Real failures (`404`, `blocked`, `needs_login`) are still reported.

- After an `ok` page you didn't report, the browser hook sends that `ok` with your next `goto_goal`. Calling `report_last` first still takes precedence.
- `site` is optional in the browser-use, LangChain and plain-callable tools: omit it or pass `"auto"` to find the official site.

## 0.2.1 (2026-12-18)

### Added

- `discover`, `find_batch` and `get_site`, with async versions.
- `site` can be `None` or `"auto"` in `find_page_url` to find the official site.
- Optional `note` on outcome reports.

## 0.2.0 (2026-12-15)

First release: sync and async client, async Playwright hook, and browser-use and LangChain helpers. No runtime dependencies.
