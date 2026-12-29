"""Thin async Playwright browser hook for Agent Commons.

Structural typing keeps ``agent-commons-sdk`` free of a hard Playwright dependency.
Auto-reports only clear objective failures (``404``, ``blocked``, ``needs_login``) so
broken URLs are held immediately, while leaving semantic outcomes (``ok``, ``wrong_page``)
to the caller via ``await hook.report_last(...)``.

Pages that load but look wrong (a "not found" title, a deep link that lands on the home page)
and weak matches (home/search fallbacks) are never reported automatically, as ``ok`` or otherwise.
"""

from __future__ import annotations

import re
import urllib.parse
import weakref
from dataclasses import dataclass, replace
from typing import Any, Awaitable, Callable, Optional, Protocol, Tuple

from .client import AgentCommons, FindResult, OutcomeKind, PreviousOutcome
from .endpoint_sniffer import EndpointSniffer

_CHALLENGE_TITLE = re.compile(
    r"just a moment|attention required|access denied|verify you are human|"
    r"are you a robot|pardon our interruption|bot verification",
    re.IGNORECASE,
)
_LOGIN_PATH = re.compile(
    r"/(login|log-in|signin|sign-in|auth/login|account/login)\b",
    re.IGNORECASE,
)
_GOAL_WANTS_LOGIN = re.compile(r"\b(log\s*in|sign\s*in|login|signin)\b", re.IGNORECASE)
_UNFILLED_SLOT = re.compile(r"\{[^}]+\}")
# Matched against the lower-cased title. Each alternative is a whole "page not found" phrase;
# a bare "404" only counts when it is the title's first word and is followed by a separator.
# Kept identical to SOFT_404_TITLE in the TypeScript SDK (ASCII-only \s and \b on purpose).
_SOFT_404_TITLE = re.compile(
    r"^\s*(?:error\s+)?404\s*(?:$|[-:|]|\u2013|\u2014|\u00b7|not\s+found|error|page)"
    r"|^\s*(?:page\s+)?not\s+found\s*(?:$|[-:|!.]|\u2013|\u2014|\u00b7)"
    r"|\bpage\s+(?:not\s+found|cannot\s+be\s+found|can(?:'|\u2019)?t\s+be\s+found"
    r"|could\s+not\s+be\s+found|couldn(?:'|\u2019)?t\s+be\s+found|does\s+not\s+exist"
    r"|doesn(?:'|\u2019)?t\s+exist|no\s+longer\s+exists)\b"
    r"|seite\s+(?:wurde\s+)?nicht\s+gefunden|page\s+non\s+trouv|page\s+introuvable"
    r"|p[a\u00e1]gina\s+no\s+encontrada|p[a\u00e1]gina\s+n[a\u00e3]o\s+encontrada"
    r"|pagina\s+non\s+trovata|pagina\s+niet\s+gevonden",
    re.ASCII,
)
# A goal that is itself about error pages (e.g. docs for HTTP 404) makes such a title expected.
_GOAL_ABOUT_NOT_FOUND = re.compile(
    r"\b404\b|not\s+found|error\s+(?:page|code)|status\s+code", re.IGNORECASE | re.ASCII
)
_URL_PATH_AND_HASH = re.compile(r"https?://[^/?#]*([^?#]*)(?:\?[^#]*)?(#.*)?", re.IGNORECASE)
_LOCALE_PREFIX = re.compile(r"^/[a-z]{2}(?:[-_][a-z]{2})?(?=/|$)", re.IGNORECASE)
_NO_AUTO_OK_MATCH_QUALITY = frozenset({"home_fallback", "search_fallback"})
_AUTO_REPORT_OUTCOMES = frozenset({"404", "blocked", "needs_login"})
_TWO_PART_TLDS = frozenset(
    {
        "co.uk",
        "org.uk",
        "gov.uk",
        "ac.uk",
        "com.au",
        "org.au",
        "gov.au",
        "co.jp",
        "or.jp",
        "co.nz",
        "com.br",
        "co.in",
        "com.mx",
    }
)

_ATTACHED_PAGES: "weakref.WeakSet[Any]" = weakref.WeakSet()


class PlaywrightResponseLike(Protocol):
    @property
    def status(self) -> int: ...

    @property
    def url(self) -> str: ...


class PlaywrightPageLike(Protocol):
    @property
    def url(self) -> str: ...

    def title(self) -> Awaitable[str]: ...

    def goto(self, url: str, **kwargs: Any) -> Awaitable[Optional[PlaywrightResponseLike]]: ...


def _read_attr_or_call(obj: Any, name: str, default: Any = None) -> Any:
    """Handle both Python Playwright properties (.status, .url) and callable mocks."""
    if obj is None:
        return default
    val = getattr(obj, name, default)
    return val() if callable(val) else val


def _path_below_root(url: str) -> Optional[Tuple[str, bool]]:
    """Path with any leading locale segment (``/en``, ``/pt-br``) and trailing slashes removed."""
    m = _URL_PATH_AND_HASH.fullmatch(url or "")
    if not m:
        return None
    path = _LOCALE_PREFIX.sub("", m.group(1) or "", count=1).rstrip("/")
    return path, bool(re.match(r"#[/!]", m.group(2) or ""))


def _fold(text: Optional[str]) -> str:
    """Lower-case and collapse all whitespace (including non-breaking spaces) to single spaces."""
    return re.sub(r"\s+", " ", (text or "").lower()).strip()


def navigation_suspect(
    *,
    final_url: str,
    requested_url: Optional[str] = None,
    title: str = "",
    heading: str = "",
    goal: str = "",
) -> Optional[str]:
    """Spot a page that loaded (2xx/3xx) but should not be trusted as ``ok``.

    - ``"soft_404"``: the title (or heading, if you pass one) says the page was not found.
    - ``"root_redirect"``: ``requested_url`` was a deep link and ``final_url`` is the site's home
      page (optionally under a locale prefix). Hash-routed home URLs (``/#/route``) are not flagged.

    Returns ``None`` when neither applies.
    """
    if not _GOAL_ABOUT_NOT_FOUND.search(goal or "") and (
        _SOFT_404_TITLE.search(_fold(title)) or _SOFT_404_TITLE.search(_fold(heading))
    ):
        return "soft_404"
    if requested_url:
        requested = _path_below_root(requested_url)
        landed = _path_below_root(final_url or "")
        if requested and requested[0] and landed and not landed[0] and not landed[1]:
            return "root_redirect"
    return None


def _is_fallback_match(find: Optional[FindResult]) -> bool:
    """True when /v1/find said it had no matching page (older servers omit the field: False)."""
    return bool(find is not None and find.match_quality in _NO_AUTO_OK_MATCH_QUALITY)


def _loaded(response: Any) -> bool:
    status = _read_attr_or_call(response, "status", None)
    return isinstance(status, int) and 200 <= status < 400


def classify_navigation_outcome(
    *,
    status: Optional[int],
    final_url: str,
    title: str = "",
    goal: str = "",
    requested_url: Optional[str] = None,
    heading: str = "",
) -> Optional[OutcomeKind]:
    """Classify a Playwright navigation result into an Agent Commons outcome.

    Returns ``None`` for inconclusive results (``None`` same-page response, ``5xx``, or a page
    that loaded but looks like a soft 404 or a deep-link-to-home redirect; see
    ``navigation_suspect``) so good URLs are never penalized and bad ones are never confirmed.
    Pass ``requested_url`` (the URL given to ``goto``) to enable the redirect check.
    """
    if status in (404, 410):
        return "404"
    if status in (403, 429) or _CHALLENGE_TITLE.search(title or ""):
        return "blocked"
    if status == 401:
        return "needs_login"
    if _LOGIN_PATH.search(final_url or "") and not _GOAL_WANTS_LOGIN.search(goal or ""):
        return "needs_login"
    if status is None or status >= 500:
        return None
    if 200 <= status < 400:
        suspect = navigation_suspect(
            final_url=final_url,
            requested_url=requested_url,
            title=title,
            heading=heading,
            goal=goal,
        )
        return None if suspect else "ok"
    return None


def _domain_from_url(url: str) -> Optional[str]:
    try:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return None
        host = parsed.hostname.lower()
        return host[4:] if host.startswith("www.") else host
    except Exception:
        return None


def _registrable_site(host: str) -> str:
    clean = host.lower()
    if clean.startswith("www."):
        clean = clean[4:]
    parts = [p for p in clean.split(".") if p]
    if len(parts) <= 2:
        return ".".join(parts)
    last_two = ".".join(parts[-2:])
    if last_two in _TWO_PART_TLDS and len(parts) >= 3:
        return ".".join(parts[-3:])
    return last_two


def _same_site(url_a: str, url_b: str) -> bool:
    host_a = _domain_from_url(url_a)
    host_b = _domain_from_url(url_b)
    if not host_a or not host_b:
        return False
    return host_a == host_b or _registrable_site(host_a) == _registrable_site(host_b)


def _is_ready_url(url: Optional[str]) -> bool:
    return bool(url and re.match(r"^https?://", url, re.IGNORECASE) and not _UNFILLED_SLOT.search(url))


@dataclass(frozen=True)
class NavigateGoalResult:
    find: Optional[FindResult]
    response: Optional[Any]
    final_url: str
    outcome: Optional[OutcomeKind]
    reported: bool
    # Set when the page loaded but nothing is reported for it automatically:
    # "soft_404" (title says not found), "root_redirect" (deep link landed on the home page) or
    # "fallback_match" (the lookup returned a home/search fallback). Call report_last() yourself.
    suspect: Optional[str] = None


class AgentCommonsBrowserHook:
    """Attached hook for a single async Playwright Page."""

    def __init__(
        self,
        page: Any,
        client: AgentCommons,
        *,
        rig: str = "browser",
        store_goal: Optional[bool] = None,
        auto_report: bool = True,
        retry_on_failure: bool = False,
        recover_on_404: bool = False,
        sniff_data_endpoints: bool = False,
    ) -> None:
        self._page = page
        self.client = client
        self._rig = rig
        self._store_goal = store_goal
        self._auto_report = auto_report
        self._retry_on_failure = retry_on_failure
        self._original_goto: Callable[..., Awaitable[Any]] = page.goto
        self._patched_goto: bool = False
        self._had_instance_goto: bool = False
        self._detached: bool = False
        self._last_token: Optional[str] = None
        self._last_final_url: Optional[str] = None
        self._pending_previous: Optional[PreviousOutcome] = None
        self._sniffer: Optional[EndpointSniffer] = (
            EndpointSniffer(page) if sniff_data_endpoints is True else None
        )

        if recover_on_404:
            self._install_404_recovery()

    def _endpoint_for(self, token: str, outcome: OutcomeKind) -> Optional[str]:
        """Sniffed endpoint for this token's navigation, only when the page itself loaded normally."""
        if self._sniffer is None or outcome not in ("ok", "wrong_page"):
            return None
        return self._sniffer.candidate_for(token)

    def _begin_sniffing(self, find: FindResult) -> None:
        if self._sniffer is not None and find.report_token:
            self._sniffer.begin(find.report_token, find.site)

    def _settle_sniffer(
        self, token: str, response: Any, outcome: Optional[OutcomeKind]
    ) -> None:
        """Keep sniffing only when a new page really opened and looks fine."""
        if self._sniffer is None:
            return
        if token and response is not None and outcome == "ok":
            self._sniffer.confirm(token, str(_read_attr_or_call(response, "url", "") or ""))
        else:
            self._sniffer.stop()

    def _stop_sniffing(self) -> None:
        if self._sniffer is not None:
            self._sniffer.stop()

    async def _report(
        self,
        token: str,
        outcome: OutcomeKind,
        final_url: str,
        note: Optional[str] = None,
    ) -> bool:
        try:
            res = await self.client.areport_outcome(
                token,
                outcome,
                rig=self._rig,
                final_url=final_url,
                note=note,
                data_endpoint=self._endpoint_for(token, outcome),
            )
            return bool(res.accepted and not res.duplicate)
        except Exception:
            return False

    def _install_404_recovery(self) -> None:
        original_goto = self._original_goto

        async def wrapped_goto(url: str, *args: Any, **kwargs: Any) -> Any:
            resp = await original_goto(url, *args, **kwargs)
            status = _read_attr_or_call(resp, "status", None)
            if status == 404:
                domain = _domain_from_url(url)
                if domain:
                    path_goal = re.sub(
                        r"[-_/]+",
                        " ",
                        urllib.parse.urlsplit(url).path,
                    ).strip() or "home"
                    hit = await self.client.atry_find_page_url(
                        domain,
                        path_goal,
                        current_url=url,
                        rig=self._rig,
                        # Arbitrary 404 paths can carry names or IDs; never store them.
                        store_goal=False,
                    )
                    if (
                        hit
                        and hit.ready
                        and _is_ready_url(hit.url)
                        and hit.url != url
                        and _same_site(hit.url, url)
                    ):
                        self._begin_sniffing(hit)
                        retry_resp = await original_goto(hit.url, *args, **kwargs)
                        final_url = (
                            _read_attr_or_call(retry_resp, "url", None)
                            or _read_attr_or_call(self._page, "url", None)
                            or hit.url
                        )
                        try:
                            title = await self._page.title()
                        except Exception:
                            title = ""
                        outcome = classify_navigation_outcome(
                            status=_read_attr_or_call(retry_resp, "status", None),
                            final_url=final_url,
                            title=title,
                            requested_url=hit.url,
                        )
                        self._settle_sniffer(hit.report_token, retry_resp, outcome)
                        self._last_token = hit.report_token or None
                        self._last_final_url = final_url
                        if (
                            self._auto_report
                            and hit.report_token
                            and outcome in _AUTO_REPORT_OUTCOMES
                        ):
                            ok = await self._report(hit.report_token, outcome, final_url)
                            if ok:
                                self._last_token = None
                        return retry_resp
            return resp

        self._had_instance_goto = "goto" in getattr(self._page, "__dict__", {})
        self._page.goto = wrapped_goto
        self._patched_goto = True

    async def goto_goal(
        self,
        site: str,
        goal: str,
        *,
        fallback_url: Optional[str] = None,
        wait_until: str = "domcontentloaded",
        timeout: Optional[float] = None,
        store_goal: Optional[bool] = None,
    ) -> NavigateGoalResult:
        """Look up the best URL via /v1/find, open it, and auto-report clear failures.

        ``timeout`` is forwarded directly to Playwright ``page.goto`` (in milliseconds),
        unlike ``AgentCommons(timeout_s=...)`` which is in seconds.
        """
        current_url = str(_read_attr_or_call(self._page, "url", "") or "")
        previous = self._pending_previous
        if previous is not None:
            endpoint = self._endpoint_for(previous.report_token, previous.outcome)
            if endpoint:
                previous = replace(previous, data_endpoint=endpoint)
        find = await self.client.atry_find_page_url(
            site,
            goal,
            current_url=current_url if re.match(r"^https?://", current_url) else None,
            rig=self._rig,
            store_goal=self._store_goal if store_goal is None else store_goal,
            previous=previous,
        )
        self._pending_previous = None
        self._stop_sniffing()

        opened_find_url = bool(find and find.ready and _is_ready_url(find.url))
        ready_fallback = (
            next((fb.url for fb in find.fallbacks if _is_ready_url(fb.url)), None)
            if find
            else None
        )
        raw_host_source = (find.site if find and find.site else site).strip()
        parsed_site = urllib.parse.urlsplit(
            raw_host_source if "://" in raw_host_source else f"https://{raw_host_source}"
        )
        bare_site = parsed_site.hostname or re.sub(
            r"^https?://", "", raw_host_source, flags=re.IGNORECASE
        ).split("/", 1)[0]
        home_url = f"https://{bare_site}"
        target_url = (
            find.url
            if opened_find_url and find is not None
            else (fallback_url or ready_fallback or home_url)
        )

        # Clear prior navigation state before navigating so a raised goto() never
        # leaves an earlier page's report_token bound to report_last().
        self._last_token = None
        self._last_final_url = None

        goto_kwargs: dict[str, Any] = {"wait_until": wait_until}
        if timeout is not None:
            goto_kwargs["timeout"] = timeout
        if opened_find_url and find is not None:
            self._begin_sniffing(find)
        response = await self._original_goto(target_url, **goto_kwargs)
        final_url = (
            _read_attr_or_call(response, "url", None)
            or _read_attr_or_call(self._page, "url", None)
            or target_url
        )
        try:
            title = await self._page.title()
        except Exception:
            title = ""
        outcome = classify_navigation_outcome(
            status=_read_attr_or_call(response, "status", None),
            final_url=final_url,
            title=title,
            goal=goal,
            requested_url=target_url,
        )
        suspect: Optional[str] = (
            navigation_suspect(
                final_url=final_url, requested_url=target_url, title=title, goal=goal
            )
            if _loaded(response)
            else None
        )
        if not suspect and outcome == "ok" and opened_find_url and _is_fallback_match(find):
            suspect = "fallback_match"

        if find is not None:
            self._settle_sniffer(find.report_token, response, outcome)

        active_find = find
        active_response = response
        active_final_url = final_url
        active_outcome = outcome

        # Only bind a report_token when we actually opened find.url.
        self._last_token = find.report_token if (opened_find_url and find and find.report_token) else None
        self._last_final_url = final_url

        reported = False
        if (
            opened_find_url
            and find is not None
            and find.report_token
            and outcome in _AUTO_REPORT_OUTCOMES
        ):
            if self._retry_on_failure:
                # Plan-B recovery: report the failure via previous AND fetch the next-best URL in one call.
                plan_b = await self.client.atry_find_page_url(
                    find.site or site,
                    goal,
                    current_url=final_url,
                    rig=self._rig,
                    store_goal=self._store_goal if store_goal is None else store_goal,
                    previous=PreviousOutcome(
                        report_token=find.report_token,
                        outcome=outcome,
                        final_url=final_url,
                    ),
                )
                reported = plan_b is not None
                self._last_token = None
                if (
                    plan_b is not None
                    and plan_b.ready
                    and _is_ready_url(plan_b.url)
                    and plan_b.url != target_url
                    and _same_site(plan_b.url, target_url)
                ):
                    active_find = plan_b
                    self._begin_sniffing(plan_b)
                    active_response = await self._original_goto(plan_b.url, **goto_kwargs)
                    active_final_url = (
                        _read_attr_or_call(active_response, "url", None)
                        or _read_attr_or_call(self._page, "url", None)
                        or plan_b.url
                    )
                    try:
                        retry_title = await self._page.title()
                    except Exception:
                        retry_title = ""
                    active_outcome = classify_navigation_outcome(
                        status=_read_attr_or_call(active_response, "status", None),
                        final_url=active_final_url,
                        title=retry_title,
                        goal=goal,
                        requested_url=plan_b.url,
                    )
                    suspect = (
                        navigation_suspect(
                            final_url=active_final_url,
                            requested_url=plan_b.url,
                            title=retry_title,
                            goal=goal,
                        )
                        if _loaded(active_response)
                        else None
                    )
                    if not suspect and active_outcome == "ok" and _is_fallback_match(plan_b):
                        suspect = "fallback_match"
                    self._settle_sniffer(plan_b.report_token, active_response, active_outcome)
                    self._last_token = plan_b.report_token or None
                    self._last_final_url = active_final_url
                    if (
                        active_outcome == "ok"
                        and plan_b.report_token
                        and not _is_fallback_match(plan_b)
                    ):
                        self._pending_previous = PreviousOutcome(
                            report_token=plan_b.report_token,
                            outcome="ok",
                            final_url=active_final_url,
                        )
                    elif (
                        self._auto_report
                        and plan_b.report_token
                        and active_outcome in _AUTO_REPORT_OUTCOMES
                    ):
                        ok2 = await self._report(
                            plan_b.report_token, active_outcome, active_final_url
                        )
                        if ok2:
                            self._last_token = None
            elif self._auto_report:
                reported = await self._report(find.report_token, outcome, final_url)
                if reported:
                    self._last_token = None
            else:
                self._pending_previous = PreviousOutcome(
                    report_token=find.report_token,
                    outcome=outcome,
                    final_url=final_url,
                )
        elif (
            opened_find_url
            and find is not None
            and find.report_token
            and outcome == "ok"
            and not _is_fallback_match(find)
        ):
            # Lazily piggyback "ok" onto the next goto_goal call without burning _last_token,
            # so an explicit report_last("wrong_page", note=...) still takes precedence.
            # Never for a home/search fallback: the page opening says nothing about the goal.
            self._pending_previous = PreviousOutcome(
                report_token=find.report_token,
                outcome="ok",
                final_url=final_url,
            )

        return NavigateGoalResult(
            find=active_find,
            response=active_response,
            final_url=active_final_url,
            outcome=active_outcome,
            reported=reported,
            suspect=suspect,
        )

    async def report_last(
        self, outcome: OutcomeKind, *, note: Optional[str] = None
    ) -> bool:
        """Report an explicit outcome (e.g. 'ok' or 'wrong_page') and optional gotcha for the last navigation."""
        if not self._last_token:
            return False
        final_url = self._last_final_url or str(_read_attr_or_call(self._page, "url", "") or "")
        ok = await self._report(self._last_token, outcome, final_url, note=note)
        if ok:
            self._last_token = None
            self._pending_previous = None
            self._stop_sniffing()
        return ok

    def detach(self) -> None:
        """Restore the original page.goto (if patched) and allow re-attaching a hook."""
        if self._detached:
            return
        self._detached = True
        if self._sniffer is not None:
            self._sniffer.detach()
        if self._patched_goto:
            if self._had_instance_goto:
                self._page.goto = self._original_goto
            else:
                try:
                    delattr(self._page, "goto")
                except AttributeError:
                    pass
            self._patched_goto = False
        _ATTACHED_PAGES.discard(self._page)


def attach_agent_commons(
    page: Any,
    *,
    client: Optional[AgentCommons] = None,
    rig: str = "browser",
    store_goal: Optional[bool] = None,
    auto_report: bool = True,
    retry_on_failure: bool = False,
    recover_on_404: bool = False,
    sniff_data_endpoints: bool = False,
) -> AgentCommonsBrowserHook:
    """Attach Agent Commons to an async Playwright Page.

    ``sniff_data_endpoints=True`` notices public same-site JSON endpoints the opened page loads
    and sends at most one URL per navigation (host + path only) with the next ``ok`` or
    ``wrong_page`` report.
    """
    if page in _ATTACHED_PAGES:
        raise RuntimeError(
            "Agent Commons hook is already attached to this page; call detach() first."
        )
    resolved_client = client or AgentCommons(
        rig=rig,
        store_goal=True if store_goal is None else store_goal,
    )
    hook = AgentCommonsBrowserHook(
        page,
        resolved_client,
        rig=rig,
        store_goal=store_goal,
        auto_report=auto_report,
        retry_on_failure=retry_on_failure,
        recover_on_404=recover_on_404,
        sniff_data_endpoints=sniff_data_endpoints,
    )
    _ATTACHED_PAGES.add(page)
    return hook
