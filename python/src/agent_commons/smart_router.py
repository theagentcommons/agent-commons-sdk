"""Smart multi-lane router for Agent Commons.

Turns a ``/v1/find`` answer into one execution plan (fetch, site MCP, browser, or a human) and can
run the plain-HTTP plans without booting a browser.

No evasion, by construction:

* ``bot_blocked`` / ``needs_login`` / ``geo_locked`` pages are never fetched or opened. They go to
  an interface the site itself publishes (MCP server, public JSON endpoint) or to a human.
* ``execute()`` sends one honest User-Agent, no cookies, no credentials and no browser look-alike
  headers. A 401/403/429 or a challenge page ends the run; it is never retried, and a browser is
  never used to get around it.

``plan_route`` mirrors ``planRoute`` in the TypeScript SDK line for line; both are tested against
``sdk/test/fixtures/smart-router-cases.json``.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

from .client import AgentCommons, FindResult, OutcomeKind, __version__

# Plans: "fetch_json" | "fetch_html" | "call_mcp" | "open_headless" | "open_browser" | "hand_to_human"
RoutePlanKind = str

_GATED_LANES = frozenset(("bot_blocked", "needs_login", "geo_locked"))
_WEAK_MATCHES = frozenset(("home_fallback", "search_fallback", "unmapped"))
_HTTP_URL_RE = re.compile(r"(https?)://([^/?#]*)([^?#]*)(\?[^#]*)?", re.IGNORECASE)
_HOST_RE = re.compile(r"([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\.?(?::[0-9]{1,5})?")
_BAD_URL_CHARS_RE = re.compile(r"[\x00-\x20\x7f\\]")
_SLOT_RE = re.compile(r"[{}]|%7b|%7d", re.IGNORECASE)

#: Sent on every direct request unless you pass your own honest ``user_agent``.
ROUTER_USER_AGENT = f"agent-commons-sdk-python/{__version__} (+https://agent-commons.org)"
_ACCEPT_JSON = "application/json"
_ACCEPT_HTML = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1"
_BROWSER_UA_RE = re.compile(
    r"mozilla/|applewebkit|chrome/|safari/|firefox/|gecko/|edg/|opr/", re.IGNORECASE
)
_CHALLENGE_TITLE_RE = re.compile(
    r"just a moment|attention required|access denied|verify you are human|are you a robot"
    r"|pardon our interruption|bot verification",
    re.IGNORECASE,
)
_TITLE_RE = re.compile(r"<title[^>]*>([^<]{0,300})", re.IGNORECASE)


def _parse_http_url(raw: Any) -> Optional[Tuple[str, str, str]]:
    """(scheme, host, path) for a plain http(s) URL without credentials; else None."""
    if not isinstance(raw, str) or not raw or len(raw) > 2048 or _BAD_URL_CHARS_RE.search(raw):
        return None
    m = _HTTP_URL_RE.match(raw)
    if not m:
        return None
    authority = m.group(2).lower()
    if "@" in authority:
        return None
    host = _HOST_RE.fullmatch(authority)
    if not host:
        return None
    return m.group(1).lower(), host.group(1), m.group(3) or ""


def _site_domain(site: Any) -> str:
    if not isinstance(site, str):
        return ""
    bare = re.sub(r"^https?://", "", site.strip().lower())
    host = re.split(r"[/?#:]", bare)[0]
    return re.sub(r"\.+$", "", re.sub(r"^www\.", "", host))


def _host_on_site(host: str, site: str) -> bool:
    return bool(site) and (host == site or host.endswith("." + site))


def _usable_site_url(raw: Any, site: str) -> Optional[str]:
    parsed = _parse_http_url(raw)
    if not parsed or _SLOT_RE.search(raw) or not _host_on_site(parsed[1], site):
        return None
    return raw


@dataclass(frozen=True)
class RoutePlan:
    plan: RoutePlanKind
    #: What to act on: the page, the site's JSON endpoint, or its MCP server. None for hand_to_human.
    url: Optional[str]
    #: Only for an unverified ("unknown") lane: "open_headless", else None.
    fallback: Optional[str]
    #: Which row of the decision table produced the plan.
    rule: str
    #: True when the plan targets a page that matched the goal (exact or hub).
    confident: bool
    lane: str
    match_quality: Optional[str]
    reason: str
    #: What the site publishes for agents: {"mcp_url", "json_endpoints", "openapi_url"}.
    alternatives: Dict[str, Any] = field(default_factory=dict)


def plan_route(find: Union[FindResult, Dict[str, Any]], *, can_call_mcp: bool = True) -> RoutePlan:
    """The decision table (first matching row wins). Pure: no network, no clock.

    ====  ==================================================================  =================  ==============
    #     When                                                                Plan               Target
    ====  ==================================================================  =================  ==============
    1     lane bot_blocked / needs_login / geo_locked, site has an MCP URL     call_mcp           MCP URL
    2     same lanes, site has a same-site public JSON endpoint                fetch_json         that endpoint
    3     same lanes, nothing published                                        hand_to_human      none
    4     page URL unusable (not ready, unfilled {slot}, off-site), MCP URL    call_mcp           MCP URL
    5     page URL unusable, JSON endpoint                                     fetch_json         that endpoint
    6     page URL unusable, nothing published                                 hand_to_human      none
    7     weak match (home/search fallback, unmapped), lane browser            open_browser       page URL
    8     weak match, any other lane                                           open_headless      page URL
    9     lane plain_request, page URL is JSON                                 fetch_json         page URL
    10    lane plain_request                                                   fetch_html         page URL
    11    lane headless                                                        open_headless      page URL
    12    lane browser                                                         open_browser       page URL
    13    lane unknown (or missing), page URL is JSON                          fetch_json (*)     page URL
    14    lane unknown (or missing)                                            fetch_html (*)     page URL
    ====  ==================================================================  =================  ==============

    (*) with ``fallback="open_headless"``.

    ``requires_auth: true`` counts as lane needs_login. "Page URL is JSON" means its path ends in
    ``.json`` or it is one of the site's published JSON endpoints. A weak match is never fetched
    directly: the page is a home or search page that does not answer the goal. Rows 1-6 are
    site-level interfaces and therefore never ``confident``. Pass ``can_call_mcp=False`` when your
    agent cannot speak MCP.
    """
    if isinstance(find, dict):
        find = FindResult.from_dict(find)
    access: Dict[str, Any] = find.access if isinstance(find.access, dict) else {}
    site = _site_domain(find.site)
    raw_lane = access.get("lane")
    lane = raw_lane.strip().lower() if isinstance(raw_lane, str) else "unknown"
    lane = "needs_login" if access.get("requires_auth") is True else (lane or "unknown")
    match_quality = find.match_quality if isinstance(find.match_quality, str) else None

    mcp_candidate = access.get("mcp_url")
    mcp_url = (
        mcp_candidate
        if _parse_http_url(mcp_candidate) and not _SLOT_RE.search(mcp_candidate)
        else None
    )
    json_endpoints: List[str] = []
    raw_endpoints = access.get("data_endpoints")
    for ep in raw_endpoints if isinstance(raw_endpoints, list) else []:
        if not isinstance(ep, dict) or ep.get("kind") != "json":
            continue
        url = _usable_site_url(ep.get("url"), site)
        if url and url not in json_endpoints:
            json_endpoints.append(url)
    openapi_candidate = access.get("openapi_url")
    alternatives = {
        "mcp_url": mcp_url,
        "json_endpoints": json_endpoints,
        "openapi_url": openapi_candidate if _parse_http_url(openapi_candidate) else None,
    }
    use_mcp = can_call_mcp and mcp_url is not None
    json_endpoint = json_endpoints[0] if json_endpoints else None

    def make(
        rule: str,
        plan: str,
        url: Optional[str],
        reason: str,
        fallback: Optional[str] = None,
        confident: bool = False,
    ) -> RoutePlan:
        return RoutePlan(
            plan=plan,
            url=url,
            fallback=fallback,
            rule=rule,
            confident=confident,
            lane=lane,
            match_quality=match_quality,
            reason=reason,
            alternatives=alternatives,
        )

    def published_or_human(prefix: str, why: str) -> RoutePlan:
        if use_mcp:
            return make(
                f"{prefix}_mcp", "call_mcp", mcp_url, f"{why}; the site publishes an MCP server."
            )
        if json_endpoint:
            return make(
                f"{prefix}_json",
                "fetch_json",
                json_endpoint,
                f"{why}; the site publishes a public JSON endpoint.",
            )
        return make(
            f"{prefix}_human",
            "hand_to_human",
            None,
            f"{why}; the site publishes nothing for agents, so hand this to the user.",
        )

    if lane in _GATED_LANES:
        return published_or_human("gated", f"Lane is {lane}, so the page is not requested")

    page_url = _usable_site_url(find.url, site) if find.ready is True else None
    if not page_url:
        return published_or_human(
            "no_url", "No ready same-site URL (not ready, unfilled {slot}, or off-site)"
        )

    if find.mapped is False or (match_quality is not None and match_quality in _WEAK_MATCHES):
        why = (
            f"No page matched the goal ({match_quality or 'unmapped'}); "
            "navigate from this page instead of fetching it."
        )
        if lane == "browser":
            return make("weak_browser", "open_browser", page_url, why)
        return make("weak_headless", "open_headless", page_url, why)

    parsed_page = _parse_http_url(page_url)
    page_path = parsed_page[2].lower() if parsed_page else ""
    is_json = page_path.endswith(".json") or page_url.split("#", 1)[0] in json_endpoints
    if lane == "plain_request":
        if is_json:
            return make(
                "plain_json",
                "fetch_json",
                page_url,
                "Plain HTTP works and the URL returns JSON.",
                confident=True,
            )
        return make(
            "plain_html", "fetch_html", page_url, "Plain HTTP works for this page.", confident=True
        )
    if lane == "headless":
        return make(
            "lane_headless",
            "open_headless",
            page_url,
            "This page needs a headless browser.",
            confident=True,
        )
    if lane == "browser":
        return make(
            "lane_browser",
            "open_browser",
            page_url,
            "This page needs a real browser.",
            confident=True,
        )
    why = (
        "Lane is not verified yet: try one plain request, then a headless browser if it fails "
        "without being refused."
    )
    if is_json:
        return make(
            "unknown_json", "fetch_json", page_url, why, fallback="open_headless", confident=True
        )
    return make(
        "unknown_html", "fetch_html", page_url, why, fallback="open_headless", confident=True
    )


# ----------------------------------------------------------------------------------------------
# execute()

#: (url, headers, timeout_s, max_bytes) -> (status, response headers, body, truncated).
#: Must NOT follow redirects; the router follows same-site ones itself.
SiteTransport = Callable[[str, Dict[str, str], float, int], Tuple[int, Dict[str, str], bytes, bool]]
#: Your browser: called with {"url", "mode": "headless"|"browser", "plan": RoutePlan, "find": FindResult}.
BrowseFn = Callable[[Dict[str, Any]], Any]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:  # noqa: D401
        return None


def _default_site_transport(
    url: str, headers: Dict[str, str], timeout_s: float, max_bytes: int
) -> Tuple[int, Dict[str, str], bytes, bool]:
    # A fresh opener with no cookie jar and no auth handlers: nothing is remembered between calls.
    opener = urllib.request.build_opener(_NoRedirect)
    opener.addheaders = []
    req = urllib.request.Request(url=url, headers=headers, method="GET")

    def read(resp: Any) -> Tuple[int, Dict[str, str], bytes, bool]:
        body = resp.read(max_bytes + 1)
        resp_headers = {str(k).lower(): str(v) for k, v in resp.headers.items()}
        return int(resp.status), resp_headers, body[:max_bytes], len(body) > max_bytes

    try:
        with opener.open(req, timeout=timeout_s) as resp:
            return read(resp)
    except urllib.error.HTTPError as err:
        try:
            body = b"" if 300 <= err.code < 400 else err.read(max_bytes + 1)
        except Exception:
            body = b""
        finally:
            try:
                err.close()
            except Exception:
                pass
        resp_headers = {str(k).lower(): str(v) for k, v in (err.headers or {}).items()}
        return int(err.code), resp_headers, body[:max_bytes], len(body) > max_bytes


@dataclass
class RouteExecution:
    #: "fetched" | "browsed" | "not_run" | "blocked" | "needs_login" | "not_found" | "failed"
    status: str
    #: The step that produced this result (the fallback, when it was used).
    plan: RoutePlanKind
    url: Optional[str] = None
    final_url: Optional[str] = None
    http_status: Optional[int] = None
    content_type: Optional[str] = None
    #: Response text for "fetched"; None otherwise.
    body: Optional[str] = None
    #: Parsed body for a fetch_json that returned JSON.
    json: Any = None
    truncated: bool = False
    #: Whatever browse_fn returned (an awaitable, if yours is async and you called execute()).
    browse: Any = None
    reason: str = ""
    #: True when a 404 / blocked / needs_login was reported to Agent Commons.
    reported: bool = False
    _failure: Optional[str] = field(default=None, repr=False, compare=False)


_REPORTABLE: Dict[str, OutcomeKind] = {
    "blocked": "blocked",
    "needs_login": "needs_login",
    "not_found": "404",
}
_FALLBACK_FAILURES = frozenset(("network", "timeout", "server_error", "bad_content"))


def _direct_fetch(
    kind: str,
    start_url: str,
    site: str,
    *,
    transport: SiteTransport,
    user_agent: str,
    timeout_s: float,
    max_bytes: int,
    max_redirects: int,
) -> RouteExecution:
    """One GET with manual, same-site-only redirects. Never raises."""
    out = RouteExecution(status="not_run", plan=kind, url=start_url)

    def fail(failure: str, reason: str) -> RouteExecution:
        out.status, out.reason, out._failure = "failed", reason, failure
        return out

    def stop(status: str, reason: str) -> RouteExecution:
        out.status, out.reason = status, reason
        return out

    deadline = time.monotonic() + timeout_s
    start = _parse_http_url(start_url)
    url = start_url
    hop = 0
    try:
        while True:
            parsed = _parse_http_url(url)
            if not parsed or _SLOT_RE.search(url) or not _host_on_site(parsed[1], site):
                return fail("refused", "Refused: the URL (or a redirect) leaves the site.")
            if start and start[0] == "https" and parsed[0] != "https":
                return fail("refused", "Refused: redirect from https to http.")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return fail("timeout", "The request timed out.")
            status, headers, body, truncated = transport(
                url,
                {
                    "user-agent": user_agent,
                    "accept": _ACCEPT_JSON if kind == "fetch_json" else _ACCEPT_HTML,
                },
                remaining,
                max_bytes,
            )
            out.http_status, out.final_url = status, url
            if status < 300 or status >= 400 or status == 304:
                break
            location = headers.get("location")
            if not location:
                return fail("bad_content", "Redirect without a Location header.")
            if hop >= max_redirects:
                return fail("refused", "Refused: too many redirects.")
            hop += 1
            url = urllib.parse.urljoin(url, location)
        out.content_type = headers.get("content-type")
        if status == 401:
            return stop("needs_login", "The site answered 401; stopping.")
        if status in (403, 429):
            return stop("blocked", f"The site answered {status}; stopping without a retry.")
        if headers.get("cf-mitigated"):
            return stop("blocked", "The site answered with a challenge; stopping.")
        if status in (404, 410):
            return stop("not_found", f"The site answered {status}.")
        if status >= 500:
            return fail("server_error", f"The site answered {status}.")
        if status < 200 or status >= 300:
            return fail("bad_content", f"Unexpected HTTP {status}.")
        text = body.decode("utf-8", errors="replace")
        out.truncated = truncated
        title = _TITLE_RE.search(text[:4096])
        if title and _CHALLENGE_TITLE_RE.search(title.group(1)):
            return stop("blocked", "The site answered with a challenge page.")
        if kind == "fetch_json":
            if truncated:
                return fail("bad_content", "JSON response exceeded max_bytes.")
            try:
                out.json = json.loads(text)
            except Exception:
                return fail("bad_content", "The response was not JSON.")
        out.status, out.body, out.reason = "fetched", text, f"HTTP {status}."
        return out
    except TimeoutError:
        return fail("timeout", "The request timed out.")
    except Exception as err:
        if "timed out" in str(err).lower():
            return fail("timeout", "The request timed out.")
        return fail("network", "The request failed before a response arrived.")


class SmartRoute:
    """A :class:`RoutePlan` (its fields are readable directly: ``route.plan``, ``route.url`` ...)
    plus ``execute()`` and ``report()``."""

    def __init__(
        self,
        find: FindResult,
        route: RoutePlan,
        *,
        client: Optional[AgentCommons] = None,
        browse_fn: Optional[BrowseFn] = None,
        transport: Optional[SiteTransport] = None,
        timeout_s: float = 10.0,
        max_bytes: int = 2_000_000,
        max_redirects: int = 3,
        user_agent: Optional[str] = None,
        auto_report: bool = True,
    ) -> None:
        self.find = find
        self.route = route
        self._client = client
        self._defaults: Dict[str, Any] = {
            "browse_fn": browse_fn,
            "transport": transport,
            "timeout_s": timeout_s,
            "max_bytes": max_bytes,
            "max_redirects": max_redirects,
            "user_agent": user_agent,
            "auto_report": auto_report,
        }
        self._last_rig: Optional[str] = None
        self._last_final_url: Optional[str] = None

    def __getattr__(self, name: str) -> Any:
        # Only reached for names not set on the instance: expose the plan's fields.
        route = self.__dict__.get("route")
        if route is not None and name in RoutePlan.__dataclass_fields__:
            return getattr(route, name)
        raise AttributeError(name)

    def _get_client(self) -> AgentCommons:
        if self._client is None:
            self._client = AgentCommons()
        return self._client

    def _browse(self, mode: str, url: str, browse_fn: Optional[BrowseFn]) -> RouteExecution:
        kind = "open_headless" if mode == "headless" else "open_browser"
        if browse_fn is None:
            return RouteExecution(
                status="not_run",
                plan=kind,
                url=url,
                reason=f"This needs a {mode} browser and no browse_fn was given.",
            )
        try:
            result = browse_fn({"url": url, "mode": mode, "plan": self.route, "find": self.find})
        except Exception as err:
            return RouteExecution(
                status="failed", plan=kind, url=url, reason=f"browse_fn raised: {err}"
            )
        self._last_rig = mode
        return RouteExecution(
            status="browsed",
            plan=kind,
            url=url,
            browse=result,
            reason=f"Opened with browse_fn ({mode}).",
        )

    def execute(self, **overrides: Any) -> RouteExecution:
        """Run the plan.

        * ``fetch_json`` / ``fetch_html``: one GET, no browser.
        * ``open_headless`` / ``open_browser``: calls your ``browse_fn``; without one, ``not_run``.
        * ``call_mcp`` / ``hand_to_human``: ``not_run``; act on ``url`` yourself.

        Never raises for network or HTTP failures. Keyword overrides: ``browse_fn``, ``transport``,
        ``timeout_s``, ``max_bytes``, ``max_redirects``, ``user_agent``, ``auto_report``.
        """
        unknown = set(overrides) - set(self._defaults)
        if unknown:
            raise TypeError(f"unknown execute() option(s): {', '.join(sorted(unknown))}")
        o = {**self._defaults, **overrides}
        route = self.route
        url = route.url
        if route.plan == "call_mcp":
            return RouteExecution(
                status="not_run",
                plan="call_mcp",
                url=url,
                reason="Connect to the site's MCP server at `url` with your own MCP client.",
            )
        if route.plan == "hand_to_human" or not url:
            return RouteExecution(status="not_run", plan="hand_to_human", reason=route.reason)
        if route.plan == "open_headless":
            return self._browse("headless", url, o["browse_fn"])
        if route.plan == "open_browser":
            return self._browse("browser", url, o["browse_fn"])

        user_agent = (o["user_agent"] or ROUTER_USER_AGENT).strip()
        if not user_agent or _BROWSER_UA_RE.search(user_agent):
            raise TypeError(
                "user_agent must name your agent honestly; "
                "browser User-Agent strings are not accepted."
            )
        result = _direct_fetch(
            route.plan,
            url,
            _site_domain(self.find.site),
            transport=o["transport"] or _default_site_transport,
            user_agent=user_agent,
            timeout_s=float(o["timeout_s"]),
            max_bytes=int(o["max_bytes"]),
            max_redirects=int(o["max_redirects"]),
        )
        self._last_rig = "plain"
        self._last_final_url = result.final_url

        # Only the page the lookup pointed at is reported, never a site-level endpoint.
        outcome = _REPORTABLE.get(result.status)
        fetched_the_page = route.rule.startswith(("plain_", "unknown_"))
        if outcome and fetched_the_page and self.find.report_token and o["auto_report"]:
            try:
                reported = self._get_client().report_outcome(
                    self.find.report_token,
                    outcome,
                    rig="plain",
                    final_url=result.final_url or url,
                )
                result.reported = bool(reported.accepted and not reported.duplicate)
            except Exception:
                pass  # Fail open: reporting never breaks the caller.

        # A refusal (401/403/429/challenge) or a 404 ends here. The headless fallback is only for
        # an unverified lane whose plain request failed for a non-refusal reason.
        if (
            result.status == "failed"
            and result._failure in _FALLBACK_FAILURES
            and route.fallback == "open_headless"
            and o["browse_fn"] is not None
        ):
            browsed = self._browse("headless", url, o["browse_fn"])
            browsed.reason = f"{result.reason} {browsed.reason}"
            return browsed
        return result

    async def aexecute(self, **overrides: Any) -> RouteExecution:
        """``execute()`` off the event loop; an async ``browse_fn`` is awaited for you."""
        result = await asyncio.to_thread(lambda: self.execute(**overrides))
        if inspect.isawaitable(result.browse):
            try:
                result.browse = await result.browse
            except Exception as err:
                result.status, result.reason = "failed", f"browse_fn raised: {err}"
                result.browse = None
        return result

    def report(self, outcome: OutcomeKind, note: Optional[str] = None) -> bool:
        """Report whether the page answered the goal (``ok`` / ``wrong_page`` / ...)."""
        if not self.find.report_token:
            return False
        try:
            res = self._get_client().report_outcome(
                self.find.report_token,
                outcome,
                rig=self._last_rig,
                final_url=self._last_final_url,
                note=note,
            )
            return bool(res.accepted and not res.duplicate)
        except Exception:
            return False


def smart_fetch_or_browse(
    site: Optional[str] = None,
    goal: Optional[str] = None,
    *,
    find: Optional[Union[FindResult, Dict[str, Any]]] = None,
    client: Optional[AgentCommons] = None,
    can_call_mcp: bool = True,
    rig: Optional[str] = None,
    store_goal: Optional[bool] = None,
    browse_fn: Optional[BrowseFn] = None,
    transport: Optional[SiteTransport] = None,
    timeout_s: float = 10.0,
    max_bytes: int = 2_000_000,
    max_redirects: int = 3,
    user_agent: Optional[str] = None,
    auto_report: bool = True,
) -> SmartRoute:
    """Look up (or take) a ``/v1/find`` answer and return one execution plan for it.

    >>> route = smart_fetch_or_browse("amtrak.com", "check train status")   # doctest: +SKIP
    >>> run = route.execute(browse_fn=lambda req: my_browser.open(req["url"]))  # doctest: +SKIP

    Lookup errors are raised exactly as ``find_page_url`` raises them; pass ``find=`` to skip the
    lookup. ``transport`` is used for the target site only and never receives the Agent Commons
    API key.
    """
    if find is None:
        if not goal:
            raise TypeError("smart_fetch_or_browse needs either `find` or `goal`.")
        client = client or AgentCommons()
        find = client.find_page_url(site, goal, rig=rig, store_goal=store_goal)
    elif isinstance(find, dict):
        find = FindResult.from_dict(find)
    return SmartRoute(
        find,
        plan_route(find, can_call_mcp=can_call_mcp),
        client=client,
        browse_fn=browse_fn,
        transport=transport,
        timeout_s=timeout_s,
        max_bytes=max_bytes,
        max_redirects=max_redirects,
        user_agent=user_agent,
        auto_report=auto_report,
    )
