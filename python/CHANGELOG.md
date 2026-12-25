# Changelog

All notable changes to `agent-commons-sdk`.

## 0.3.0 (unreleased)

### Added

- **CrewAI and OpenAI Agents SDK:** `as_crewai_tools()` and `as_openai_agents_tools()` return ready-made tools. Neither framework is a required dependency.
- **Plan B:** with `retry_on_failure=True`, the Playwright hook reports a `404`, `blocked` or `needs_login` page and opens the next-best URL once. Off by default.
- **Endpoint discovery:** with `sniff_data_endpoints=True`, the Playwright hook notices public same-site JSON endpoints and sends at most one URL per page (host and path only) with your next `ok` or `wrong_page` report. Off by default.
- `report_outcome` and `PreviousOutcome` accept `data_endpoint`, and the hook's `report_last` accepts `note`.
- The browser-use, LangChain and plain-callable tools accept `previous_token`, `previous_outcome` and `previous_note` to report a dead URL and get another one, and a `note` on outcome reports.

### Changed

- After an `ok` page you didn't report, the browser hook sends that `ok` with your next `goto_goal`. Calling `report_last` first still takes precedence.
- `site` is optional in the browser-use, LangChain and plain-callable tools: omit it or pass `"auto"` to find the official site.

## 0.2.1 (2026-12-18)

### Added

- `discover`, `find_batch` and `get_site`, with async versions.
- `site` can be `None` or `"auto"` in `find_page_url` to find the official site.
- Optional `note` on outcome reports.

## 0.2.0 (2026-12-15)

First release: sync and async client, async Playwright hook, and browser-use and LangChain helpers. No runtime dependencies.
