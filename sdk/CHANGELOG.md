# Changelog

All notable changes to `@theagentcommons/sdk`.

## 0.3.0 (unreleased)

### Added

- **Stagehand:** `withAgentCommons(stagehand)` from `@theagentcommons/sdk/stagehand` adds `gotoGoal` and `reportLast`. Works with Stagehand v2, v3 and v4, with no hard dependency.
- **Plan B:** with `retryOnFailure: true`, the browser hook reports a `404`, `blocked` or `needs_login` page and opens the next-best URL once. Off by default.
- **Endpoint discovery:** with `sniffDataEndpoints: true`, the Playwright hook notices public same-site JSON endpoints and sends at most one URL per page (host and path only) with your next `ok` or `wrong_page` report. Off by default.
- `AgentCommonsError`, thrown by `findPageUrl`, `findBatch` and `discover` on HTTP errors, with `status`, `code`, `reason`, `retryable` and `retryAfter`. It extends `Error` and keeps the same message.
- `reportOutcome` accepts `dataEndpoint`, `previous` accepts `data_endpoint`, and the hook's `reportLast` accepts a note.
- MCP CLI: both tools accept `data_endpoint`, and `AGENT_COMMONS_TIMEOUT_MS` sets the request timeout.
- `sanitizeReportUrl`, used for every `final_url` the SDK sends. It keeps query parameter names with values replaced by `_` (`?month=_&sort=_`) and drops credentials, fragments, and names that look like an email, number, ID or token.
- `navigationSuspect`, and a `suspect` field on `gotoGoal` results (`soft_404`, `root_redirect`, `fallback_match` or `null`).
- `FindResult.match_quality` (optional): `exact`, `hub`, `search_fallback`, `home_fallback` or `unmapped`.

### Changed

- `final_url` on reports used to be sent with no query string. It now includes parameter names (never values), so the service can learn which parameters a page takes. `current_url` is unchanged: no query string.
- The browser hook no longer treats a page as `ok` when its title says "page not found" or when a deep link lands on the home page. `outcome` is `null` and nothing is reported for it automatically.
- The browser hook no longer sends `ok` for you when the lookup returned a home or search fallback (`match_quality` of `home_fallback` or `search_fallback`). Real failures (`404`, `blocked`, `needs_login`) are still reported.

- After an `ok` page you didn't report, the browser hook sends that `ok` with your next `gotoGoal`. Calling `reportLast` first still takes precedence.
- MCP CLI: failed calls return a structured error with a code and a hint, and the default timeout is 10 seconds (was 5).
- The package no longer includes source maps, which pointed to files that weren't in it.

## 0.2.2 (2026-12-18)

### Added

- `discover`, `findBatch` and `getSite`.
- `site` is optional in `findPageUrl`: omit it or pass `"auto"` to find the official site.
- Optional `note` on outcome reports.

## 0.2.1 (2026-12-15)

### Fixed

- The browser hook no longer reports `needs_login` for a login page when signing in was the goal.
- `reportLast` can no longer report on an earlier page after a new `gotoGoal`.

## 0.2.0 (2026-12-08)

First release: API client, Playwright browser hook and stdio MCP CLI.
