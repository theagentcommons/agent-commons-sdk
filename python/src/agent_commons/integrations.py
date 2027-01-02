"""Zero-dependency helper factories for browser-use, LangChain, CrewAI and the OpenAI Agents SDK."""

from __future__ import annotations

import asyncio
import functools
from typing import Any, Callable, Dict, List, Optional, Tuple, get_type_hints

from .client import AgentCommons, FindResult, OutcomeKind, PreviousOutcome, ReportResult

AGENT_COMMONS_SYSTEM_PROMPT = (
    "Call find_page_url before browsing when you need a specific task page, form, search, "
    "or official service URL on a site. Browse directly for general reading or when already on the "
    "right page. After opening the URL, call report_outcome with the short alias (e.g. 'r1') or "
    "omit report_token to report the most recent lookup (ok, 404, blocked, wrong_page, needs_login). "
    "Goals are stored redacted by default; pass store_goal=false to opt out."
)

_VALID_OUTCOMES = frozenset({"ok", "404", "blocked", "wrong_page", "needs_login"})


class _TokenAliasBook:
    """In-session map of short aliases ('r1', 'r2', ...) to full HMAC report tokens."""

    def __init__(self) -> None:
        self._aliases: Dict[str, str] = {}
        self.last_token: Optional[str] = None

    def record(self, token: Optional[str]) -> Optional[str]:
        if not token:
            return None
        self.last_token = token
        alias = f"r{len(self._aliases) + 1}"
        self._aliases[alias] = token
        return alias

    def resolve(self, token_or_alias: Optional[str]) -> Optional[str]:
        cleaned = (token_or_alias or "").strip()
        if not cleaned:
            return self.last_token
        return self._aliases.get(cleaned, cleaned)


def _fallback_site_url(site: Optional[str]) -> str:
    cleaned = (site or "").strip()
    if not cleaned or cleaned.lower() == "auto":
        return "the target website"
    if cleaned.lower().startswith(("http://", "https://")):
        return cleaned
    return f"https://{cleaned}"


def _build_previous(
    book: _TokenAliasBook,
    previous_token: Optional[str],
    previous_outcome: Optional[OutcomeKind],
    previous_note: Optional[str] = None,
) -> Optional[PreviousOutcome]:
    if not previous_outcome:
        return None
    resolved = book.resolve(previous_token) if previous_token else None
    if not resolved:
        return None
    return PreviousOutcome(
        report_token=resolved,
        outcome=previous_outcome,
        note=previous_note,
    )


def _format_report_result(res: ReportResult) -> str:
    if res.accepted and not res.duplicate:
        return "Reported (held immediately)." if res.held else "Reported."
    if res.duplicate:
        return "Already reported for this token."
    return f"Report skipped: {res.reason or 'unavailable'}"


def _format_find_with_alias(hit: FindResult, book: _TokenAliasBook) -> str:
    text = format_find_result(hit)
    alias = book.record(hit.report_token)
    if alias:
        return f"{text}\nReport alias: {alias} (pass '{alias}' or omit report_token on report_outcome)"
    return text


def _normalize_report_args(
    book: _TokenAliasBook,
    report_token: Optional[str],
    outcome: Optional[OutcomeKind],
) -> Tuple[Optional[str], Optional[OutcomeKind]]:
    # Allow both legacy positional `report_outcome(token, outcome)` and shorthand `report_outcome("ok")`.
    if outcome is None and report_token in _VALID_OUTCOMES:
        return book.last_token, report_token  # type: ignore[return-value]
    return book.resolve(report_token), outcome


def format_find_result(res: FindResult) -> str:
    """Format a FindResult as a compact, agent-ready string."""
    lines = [
        f"URL: {res.url}",
        f"Way in: {res.way_in}",
        f"Ready: {'yes' if res.ready else 'no'} | Mapped: {'yes' if res.mapped else 'no'}",
    ]
    if res.notes:
        lines.append(f"Notes: {res.notes}")
    if res.fallbacks:
        fb_str = "; ".join(
            f"{fb.url} ({fb.title})" if fb.title else fb.url for fb in res.fallbacks[:3]
        )
        lines.append(f"Fallbacks: {fb_str}")
    if res.report_token:
        lines.append(f"report_token: {res.report_token}")
        lines.append(
            "If this URL didn't work, call find_page_url again with previous_token + previous_outcome "
            "(+ optional previous_note) for a Plan-B URL."
        )
    return "\n".join(lines)


def make_agent_commons_tools(
    client: Optional[AgentCommons] = None,
) -> Tuple[Callable[..., str], Callable[..., str]]:
    """Return plain ``(find_page_url, report_outcome)`` callables for any agent framework."""
    ac = client or AgentCommons(rig="browser")
    book = _TokenAliasBook()

    def find_page_url(
        site: Optional[str] = None,
        goal: str = "",
        store_goal: Optional[bool] = None,
        previous_token: Optional[str] = None,
        previous_outcome: Optional[OutcomeKind] = None,
        previous_note: Optional[str] = None,
    ) -> str:
        """Find the direct URL and access lane ('Way in:') on a website before navigating.

        Omit ``site`` (or pass ``"auto"``) to discover the official site automatically.
        If a previous URL didn't work, pass ``previous_token`` (or its short alias like ``"r1"``)
        + ``previous_outcome`` (and optional ``previous_note``) to report it and receive a Plan-B URL.
        Goals are stored redacted by default (never published); pass ``store_goal=False`` to opt out.
        """
        previous = _build_previous(book, previous_token, previous_outcome, previous_note)
        hit = ac.try_find_page_url(site, goal, store_goal=store_goal, previous=previous)
        if hit is None:
            return (
                f"Agent Commons unavailable; fall back to browsing {_fallback_site_url(site)} directly."
            )
        return _format_find_with_alias(hit, book)

    def report_outcome(
        report_token: Optional[str] = None,
        outcome: Optional[OutcomeKind] = None,
        final_url: Optional[str] = None,
        note: Optional[str] = None,
        data_endpoint: Optional[str] = None,
    ) -> str:
        """Report whether the suggested URL worked ('ok', '404', 'blocked', 'wrong_page', 'needs_login').

        Accepts a full report_token, a short alias like 'r1', or omitted report_token for the latest lookup.
        """
        token, resolved_outcome = _normalize_report_args(book, report_token, outcome)
        if not token or not resolved_outcome:
            return "Report skipped: no prior find_page_url token or outcome provided."
        res = ac.report_outcome(
            token, resolved_outcome, final_url=final_url, note=note, data_endpoint=data_endpoint
        )
        return _format_report_result(res)

    return find_page_url, report_outcome


_BROWSER_USE_FIND_DESCRIPTION = (
    "Look up the direct URL and access lane ('Way in:') for a goal on a website BEFORE browsing. "
    "Pass site='auto' (or omit) to discover the official site. If a previous URL didn't work, pass "
    "previous_token (or short alias like 'r1') + previous_outcome (+ optional previous_note) to report "
    "it and get Plan B immediately. Goals are stored redacted by default; pass store_goal=False to opt out."
)

_BROWSER_USE_REPORT_DESCRIPTION = (
    "Report whether a URL returned by find_page_url worked: ok, 404, blocked, wrong_page, or needs_login. "
    "Pass report_token, its short alias (e.g. 'r1'), or omit it to report the most recent lookup. "
    "Optional note: short semantic gotcha (e.g. 'dismiss ZIP modal first')."
)


def register_browser_use_tools(
    controller: Any,
    client: Optional[AgentCommons] = None,
) -> Any:
    """Register ``find_page_url`` and ``report_outcome`` on a browser-use Controller/Tools instance."""
    ac = client or AgentCommons(agent="browser-use", rig="browser")
    book = _TokenAliasBook()

    async def find_page_url(
        site: Optional[str] = None,
        goal: str = "",
        store_goal: Optional[bool] = None,
        previous_token: Optional[str] = None,
        previous_outcome: Optional[OutcomeKind] = None,
        previous_note: Optional[str] = None,
    ) -> str:
        previous = _build_previous(book, previous_token, previous_outcome, previous_note)
        hit = await ac.atry_find_page_url(site, goal, store_goal=store_goal, previous=previous)
        if hit is None:
            return (
                f"Agent Commons unavailable; fall back to browsing {_fallback_site_url(site)} directly."
            )
        return _format_find_with_alias(hit, book)

    async def report_outcome(
        report_token: Optional[str] = None,
        outcome: Optional[OutcomeKind] = None,
        final_url: Optional[str] = None,
        note: Optional[str] = None,
        data_endpoint: Optional[str] = None,
    ) -> str:
        token, resolved_outcome = _normalize_report_args(book, report_token, outcome)
        if not token or not resolved_outcome:
            return "Report skipped: no prior find_page_url token or outcome provided."
        res = await ac.areport_outcome(
            token, resolved_outcome, final_url=final_url, note=note, data_endpoint=data_endpoint
        )
        return _format_report_result(res)

    # This module postpones annotations. browser-use 0.11.x builds a pydantic model straight from
    # the signature and cannot resolve the resulting strings (e.g. "Optional[OutcomeKind]"), so
    # hand every version real types and register by calling the decorator after that.
    for fn, description in (
        (find_page_url, _BROWSER_USE_FIND_DESCRIPTION),
        (report_outcome, _BROWSER_USE_REPORT_DESCRIPTION),
    ):
        fn.__annotations__ = get_type_hints(fn)
        controller.action(description)(fn)

    return controller


def as_langchain_tools(client: Optional[AgentCommons] = None) -> List[Any]:
    """Return LangChain ``StructuredTool`` objects (requires ``langchain-core`` installed)."""
    try:
        from langchain_core.tools import StructuredTool  # type: ignore[import-not-found]
    except ImportError as err:
        raise ImportError(
            "Install langchain-core (`pip install langchain-core`) to use as_langchain_tools()."
        ) from err

    ac = client or AgentCommons(agent="langchain", rig="browser")
    book = _TokenAliasBook()

    def find_fn(
        goal: str,
        site: Optional[str] = None,
        store_goal: Optional[bool] = None,
        previous_token: Optional[str] = None,
        previous_outcome: Optional[OutcomeKind] = None,
        previous_note: Optional[str] = None,
    ) -> str:
        previous = _build_previous(book, previous_token, previous_outcome, previous_note)
        hit = ac.try_find_page_url(site, goal, store_goal=store_goal, previous=previous)
        if hit is None:
            return (
                f"Agent Commons unavailable; fall back to browsing {_fallback_site_url(site)} directly."
            )
        return _format_find_with_alias(hit, book)

    async def afind_page_url(
        goal: str,
        site: Optional[str] = None,
        store_goal: Optional[bool] = None,
        previous_token: Optional[str] = None,
        previous_outcome: Optional[OutcomeKind] = None,
        previous_note: Optional[str] = None,
    ) -> str:
        previous = _build_previous(book, previous_token, previous_outcome, previous_note)
        hit = await ac.atry_find_page_url(site, goal, store_goal=store_goal, previous=previous)
        if hit is None:
            return (
                f"Agent Commons unavailable; fall back to browsing {_fallback_site_url(site)} directly."
            )
        return _format_find_with_alias(hit, book)

    def report_fn(
        outcome: OutcomeKind,
        report_token: Optional[str] = None,
        final_url: Optional[str] = None,
        note: Optional[str] = None,
        data_endpoint: Optional[str] = None,
    ) -> str:
        token = book.resolve(report_token)
        if not token:
            return "Report skipped: no prior find_page_url token available."
        res = ac.report_outcome(
            token, outcome, final_url=final_url, note=note, data_endpoint=data_endpoint
        )
        return _format_report_result(res)

    async def areport_outcome(
        outcome: OutcomeKind,
        report_token: Optional[str] = None,
        final_url: Optional[str] = None,
        note: Optional[str] = None,
        data_endpoint: Optional[str] = None,
    ) -> str:
        token = book.resolve(report_token)
        if not token:
            return "Report skipped: no prior find_page_url token available."
        res = await ac.areport_outcome(
            token, outcome, final_url=final_url, note=note, data_endpoint=data_endpoint
        )
        return _format_report_result(res)

    return [
        StructuredTool.from_function(
            func=find_fn,
            coroutine=afind_page_url,
            name="find_page_url",
            description=(
                "Find the direct URL and access lane ('Way in:') for a goal on a website "
                "before clicking through menus. Omit site (or pass 'auto') to discover the official site. "
                "If a previous URL didn't work, pass previous_token (or alias like 'r1') + previous_outcome "
                "(+ optional previous_note) for an immediate Plan-B URL. Goals are stored redacted by default; "
                "pass store_goal=False to opt out."
            ),
        ),
        StructuredTool.from_function(
            func=report_fn,
            coroutine=areport_outcome,
            name="report_outcome",
            description=(
                "Report whether a URL from find_page_url worked: ok, 404, blocked, wrong_page, or needs_login. "
                "Pass report_token, its short alias ('r1'), or omit report_token for the latest lookup."
            ),
        ),
    ]


def _make_schema_tools(ac: AgentCommons) -> Tuple[Callable[..., str], Callable[..., str]]:
    """Build the pair for frameworks that derive a tool schema from the function itself.

    The docstrings are sent to the model, so they are written for it.
    """
    book = _TokenAliasBook()

    def find_page_url(
        goal: str,
        site: Optional[str] = None,
        store_goal: Optional[bool] = None,
        previous_token: Optional[str] = None,
        previous_outcome: Optional[OutcomeKind] = None,
        previous_note: Optional[str] = None,
    ) -> str:
        """Find the direct URL and access lane ('Way in:') for a goal on a website before browsing.

        If a URL from this tool didn't work, call it again with previous_token (or short alias like 'r1')
        and previous_outcome to report that and get a Plan-B URL. Goals are stored redacted by default
        (never published); pass store_goal=false to opt out.

        Args:
            goal: What you want to do or find on the site.
            site: Website domain, e.g. amtrak.com. Omit to discover the official site.
            store_goal: Set to false to opt out of storing the redacted goal.
            previous_token: report_token or short alias (e.g. 'r1') of the earlier URL you are reporting on.
            previous_outcome: How that earlier URL turned out.
            previous_note: Optional one-sentence gotcha about it (no URLs, selectors or personal data).
        """
        previous = _build_previous(book, previous_token, previous_outcome, previous_note)
        hit = ac.try_find_page_url(site, goal, store_goal=store_goal, previous=previous)
        if hit is None:
            return (
                f"Agent Commons unavailable; fall back to browsing {_fallback_site_url(site)} directly."
            )
        return _format_find_with_alias(hit, book)

    def report_outcome(
        outcome: OutcomeKind,
        report_token: Optional[str] = None,
        final_url: Optional[str] = None,
        note: Optional[str] = None,
        data_endpoint: Optional[str] = None,
    ) -> str:
        """Report whether a URL from find_page_url worked.

        Args:
            outcome: How the URL turned out.
            report_token: The report_token or short alias (e.g. 'r1') from find_page_url, or omit for the latest lookup.
            final_url: The URL you ended up on.
            note: Optional one-sentence gotcha (no URLs, selectors or personal data).
            data_endpoint: Optional public read-only JSON, OpenAPI or MCP URL you found on the same site.
        """
        token = book.resolve(report_token)
        if not token:
            return "Report skipped: no prior find_page_url token available."
        res = ac.report_outcome(
            token, outcome, final_url=final_url, note=note, data_endpoint=data_endpoint
        )
        return _format_report_result(res)

    # This module postpones annotations, and CrewAI can't resolve the resulting strings.
    for fn in (find_page_url, report_outcome):
        fn.__annotations__ = get_type_hints(fn)
    return find_page_url, report_outcome


def _to_async(fn: Callable[..., str]) -> Callable[..., Any]:
    @functools.wraps(fn)
    async def run(*args: Any, **kwargs: Any) -> str:
        return await asyncio.to_thread(fn, *args, **kwargs)

    return run


def as_crewai_tools(client: Optional[AgentCommons] = None) -> List[Any]:
    """Return CrewAI tools for ``Agent(tools=...)`` (requires ``crewai`` installed)."""
    try:
        from crewai.tools import tool  # type: ignore[import-not-found]
    except ImportError as err:
        raise ImportError("Install crewai (`pip install crewai`) to use as_crewai_tools().") from err

    ac = client or AgentCommons(agent="crewai", rig="browser")
    # CrewAI runs sync tools in a worker thread when the crew itself is async.
    return [tool(fn.__name__)(fn) for fn in _make_schema_tools(ac)]


def as_openai_agents_tools(client: Optional[AgentCommons] = None) -> List[Any]:
    """Return OpenAI Agents SDK tools for ``Agent(tools=...)`` (requires ``openai-agents`` installed)."""
    try:
        from agents import function_tool  # type: ignore[import-not-found]
    except ImportError as err:
        raise ImportError(
            "Install openai-agents (`pip install openai-agents`) to use as_openai_agents_tools()."
        ) from err

    ac = client or AgentCommons(agent="openai-agents", rig="browser")
    return [function_tool(_to_async(fn)) for fn in _make_schema_tools(ac)]
