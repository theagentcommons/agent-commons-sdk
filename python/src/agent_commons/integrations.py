"""Zero-dependency helper factories for browser-use and LangChain / LangGraph."""

from __future__ import annotations

from typing import Any, Callable, Dict, List, Optional, Tuple

from .client import AgentCommons, FindResult, OutcomeKind, ReportResult


def _fallback_site_url(site: str) -> str:
    cleaned = site.strip()
    if cleaned.lower().startswith(("http://", "https://")):
        return cleaned
    return f"https://{cleaned}"


def _format_report_result(res: ReportResult) -> str:
    if res.accepted and not res.duplicate:
        return "Reported (held immediately)." if res.held else "Reported."
    if res.duplicate:
        return "Already reported for this token."
    return f"Report skipped: {res.reason or 'unavailable'}"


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
        fb_str = "; ".join(f"{fb.url} ({fb.title})" if fb.title else fb.url for fb in res.fallbacks[:3])
        lines.append(f"Fallbacks: {fb_str}")
    if res.report_token:
        lines.append(f"report_token: {res.report_token}")
    return "\n".join(lines)


def make_agent_commons_tools(
    client: Optional[AgentCommons] = None,
) -> Tuple[Callable[..., str], Callable[..., str]]:
    """Return plain ``(find_page_url, report_outcome)`` callables for any agent framework."""
    ac = client or AgentCommons(rig="browser")

    def find_page_url(site: str, goal: str, store_goal: Optional[bool] = None) -> str:
        """Find the direct URL and access lane ('Way in:') on a website before navigating.

        Goals are stored redacted by default (never published) to improve site
        coverage; pass ``store_goal=False`` to opt out.
        """
        hit = ac.try_find_page_url(site, goal, store_goal=store_goal)
        if hit is None:
            return (
                f"Agent Commons unavailable; fall back to browsing {_fallback_site_url(site)} directly."
            )
        return format_find_result(hit)

    def report_outcome(
        report_token: str,
        outcome: OutcomeKind,
        final_url: Optional[str] = None,
    ) -> str:
        """Report whether the suggested URL worked ('ok', '404', 'blocked', 'wrong_page', 'needs_login')."""
        res = ac.report_outcome(report_token, outcome, final_url=final_url)
        return _format_report_result(res)

    return find_page_url, report_outcome


def register_browser_use_tools(
    controller: Any,
    client: Optional[AgentCommons] = None,
) -> Any:
    """Register ``find_page_url`` and ``report_outcome`` on a browser-use Controller/Tools instance."""
    ac = client or AgentCommons(agent="browser-use", rig="browser")

    @controller.action(
        "Look up the direct URL and access lane ('Way in:') for a goal on a website BEFORE browsing. "
        "Goals are stored redacted by default (never published) to improve coverage; pass store_goal=False to opt out."
    )
    async def find_page_url(
        site: str,
        goal: str,
        store_goal: Optional[bool] = None,
    ) -> str:
        hit = await ac.atry_find_page_url(site, goal, store_goal=store_goal)
        if hit is None:
            return (
                f"Agent Commons unavailable; fall back to browsing {_fallback_site_url(site)} directly."
            )
        return format_find_result(hit)

    @controller.action(
        "Report whether a URL returned by find_page_url worked: ok, 404, blocked, wrong_page, or needs_login."
    )
    async def report_outcome(
        report_token: str,
        outcome: OutcomeKind,
        final_url: Optional[str] = None,
    ) -> str:
        res = await ac.areport_outcome(report_token, outcome, final_url=final_url)
        return _format_report_result(res)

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
    find_fn, report_fn = make_agent_commons_tools(ac)

    async def afind_page_url(
        site: str,
        goal: str,
        store_goal: Optional[bool] = None,
    ) -> str:
        hit = await ac.atry_find_page_url(site, goal, store_goal=store_goal)
        if hit is None:
            return (
                f"Agent Commons unavailable; fall back to browsing {_fallback_site_url(site)} directly."
            )
        return format_find_result(hit)

    async def areport_outcome(
        report_token: str,
        outcome: OutcomeKind,
        final_url: Optional[str] = None,
    ) -> str:
        res = await ac.areport_outcome(report_token, outcome, final_url=final_url)
        return _format_report_result(res)

    return [
        StructuredTool.from_function(
            func=find_fn,
            coroutine=afind_page_url,
            name="find_page_url",
            description=(
                "Find the direct URL and access lane ('Way in:') for a goal on a website "
                "before clicking through menus. Goals are stored redacted by default "
                "(never published); pass store_goal=False to opt out."
            ),
        ),
        StructuredTool.from_function(
            func=report_fn,
            coroutine=areport_outcome,
            name="report_outcome",
            description=(
                "Report whether a URL from find_page_url worked: "
                "ok, 404, blocked, wrong_page, or needs_login."
            ),
        ),
    ]
