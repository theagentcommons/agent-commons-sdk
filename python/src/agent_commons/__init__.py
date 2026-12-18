"""Agent Commons Python SDK — zero runtime dependencies."""

from .browser_hook import (
    AgentCommonsBrowserHook,
    NavigateGoalResult,
    PlaywrightPageLike,
    PlaywrightResponseLike,
    attach_agent_commons,
    classify_navigation_outcome,
)
from .client import (
    AgentCommons,
    BatchFindItem,
    BatchFindResult,
    DataEndpoint,
    DiscoverMatch,
    DiscoverResult,
    FallbackPage,
    FindResult,
    OutcomeKind,
    PreviousOutcome,
    ReportResult,
    SitePreflight,
    __version__,
    sanitize_current_url,
)
from .integrations import (
    as_langchain_tools,
    format_find_result,
    make_agent_commons_tools,
    register_browser_use_tools,
)

__all__ = [
    "__version__",
    "AgentCommons",
    "AgentCommonsBrowserHook",
    "BatchFindItem",
    "BatchFindResult",
    "DataEndpoint",
    "DiscoverMatch",
    "DiscoverResult",
    "FallbackPage",
    "FindResult",
    "NavigateGoalResult",
    "OutcomeKind",
    "PlaywrightPageLike",
    "PlaywrightResponseLike",
    "PreviousOutcome",
    "ReportResult",
    "SitePreflight",
    "as_langchain_tools",
    "attach_agent_commons",
    "classify_navigation_outcome",
    "format_find_result",
    "make_agent_commons_tools",
    "register_browser_use_tools",
    "sanitize_current_url",
]
