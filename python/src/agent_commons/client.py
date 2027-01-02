"""Zero-dependency HTTP client for Agent Commons."""

from __future__ import annotations

import asyncio
import json
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Literal, Optional, Tuple

__version__ = "0.3.1"

_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

OutcomeKind = Literal["ok", "404", "blocked", "wrong_page", "needs_login"]

TransportFn = Callable[
    [str, str, Dict[str, str], Optional[bytes], float],
    Tuple[int, bytes],
]


def _as_str(value: Any) -> str:
    return "" if value is None else str(value)


def _as_int(value: Any) -> int:
    if value is None or isinstance(value, bool):
        return 0
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


def _as_float(value: Any) -> float:
    if value is None or isinstance(value, bool):
        return 0.0
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def sanitize_current_url(raw: Optional[str]) -> Optional[str]:
    """Strip credentials, query string, and fragment so tokens or PII are never sent in URL fields."""
    if not raw:
        return None
    try:
        parsed = urllib.parse.urlsplit(raw)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            return None
        host = parsed.hostname
        if ":" in host:
            host = f"[{host}]"
        port = parsed.port
        authority = f"{host}:{port}" if port is not None else host
        path = parsed.path or "/"
        return f"{parsed.scheme}://{authority}{path}"
    except Exception:
        return None


_REPORT_URL_MAX_LENGTH = 2048
_REPORT_URL_MAX_PARAMS = 12
_REPORT_URL_RE = re.compile(r"(https?)://([^/?#]*)([^?#]*)(?:\?([^#]*))?", re.IGNORECASE)
_REPORT_HOST_RE = re.compile(
    r"([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?::([0-9]{0,5}))?"
)
_REPORT_PARAM_NAME_RE = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,30}(?:\[\])?")
_REPORT_REJECT_CHARS_RE = re.compile(r"[\x00-\x20\x7f\\]")


def _is_safe_report_param_name(name: str) -> bool:
    """True when a query parameter name is short, plain ASCII and word-like.

    Emails, phone numbers, IDs and tokens used as a name fail one of these checks and are dropped.
    """
    if not _REPORT_PARAM_NAME_RE.fullmatch(name):
        return False
    bare = name[:-2] if name.endswith("[]") else name
    if len(re.sub(r"[^0-9]", "", bare)) >= 4:
        return False
    if re.fullmatch(r"[A-Fa-f0-9]{16,}", re.sub(r"[_.-]", "", bare)):
        return False
    words = re.split(r"[_.-]", re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", bare))
    if any(len(word) > 16 for word in words):
        return False
    upper = len(re.sub(r"[^A-Z]", "", bare))
    lower = len(re.sub(r"[^a-z]", "", bare))
    if len(bare) >= 12 and lower > 0 and upper * 3 > upper + lower:
        return False
    return True


def sanitize_report_url(raw: Optional[str]) -> Optional[str]:
    """Clean a URL for an outcome report (``final_url``).

    Keeps scheme, host, port and path, and keeps query parameter NAMES with every value
    replaced by ``_`` (``?month=_&sort=_``), so the service can learn which parameters a page
    takes without ever receiving a value.

    - Values are never sent. Names are de-duplicated, sorted, and capped at 12.
    - A name is kept only if it is short, ASCII and word-like (``month``, ``sort_by``,
      ``tags[]``); anything shaped like an email, number, ID or token is dropped.
    - Credentials (``user:pass@``) and the ``#fragment`` are dropped. The path is sent as given.
    - Returns ``None`` for anything that is not a plain http(s) URL with an ASCII host name.

    The TypeScript SDK's ``sanitizeReportUrl`` returns the same string for the same input.
    """
    if not isinstance(raw, str):
        return None
    text = raw.strip(" \t\r\n")
    if not text or len(text) > _REPORT_URL_MAX_LENGTH:
        return None
    if _REPORT_REJECT_CHARS_RE.search(text):
        return None
    parts = _REPORT_URL_RE.match(text)
    if not parts:
        return None
    scheme = parts.group(1).lower()
    authority = parts.group(2) or ""
    host_match = _REPORT_HOST_RE.fullmatch(authority[authority.rfind("@") + 1 :])
    if not host_match:
        return None
    port = ""
    if host_match.group(2):
        port_number = int(host_match.group(2))
        if port_number > 65535:
            return None
        if port_number != (443 if scheme == "https" else 80):
            port = f":{port_number}"

    names = set()
    for pair in (parts.group(4) or "").split("&"):
        raw_name = pair.split("=", 1)[0]
        if not raw_name:
            continue
        try:
            name = urllib.parse.unquote_plus(raw_name, errors="strict")
        except Exception:
            continue
        if _is_safe_report_param_name(name):
            names.add(name)
    kept = sorted(names)[:_REPORT_URL_MAX_PARAMS]
    query = "?" + "&".join(f"{name}=_" for name in kept) if kept else ""
    return f"{scheme}://{host_match.group(1).lower()}{port}{parts.group(3) or '/'}{query}"


@dataclass(frozen=True)
class FallbackPage:
    url: str
    title: str = ""


def _opt_str(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def _opt_int(value: Any) -> Optional[int]:
    """None stays None (the API uses null for "unlimited" / "not applicable")."""
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


@dataclass(frozen=True)
class DataEndpoint:
    url: str
    kind: str = "json"
    description: str = ""

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "DataEndpoint":
        return cls(
            url=_as_str(data.get("url")),
            kind=_as_str(data.get("kind")) or "json",
            description=_as_str(data.get("description")),
        )


class FindAccess(Dict[str, Any]):
    """Structured access details on a lookup (``FindResult.access``).

    Still the plain dict the API returned, so ``access["lane"]`` and ``access.get(...)`` keep
    working; the properties below add typed, always-present reads of the same keys.
    """

    @property
    def lane(self) -> str:
        """``plain_request``, ``bot_blocked``, ``needs_login``, ... or ``unknown``."""
        return _as_str(self.get("lane")) or "unknown"

    @property
    def recommended_action(self) -> str:
        """``plain_request``, ``headless_browser``, ``real_browser``, ``use_site_api``,
        ``hand_to_user`` or ``try_plain_then_browser``; empty on servers that predate it."""
        return _as_str(self.get("recommended_action"))

    @property
    def bot_manager(self) -> Optional[str]:
        return _opt_str(self.get("bot_manager"))

    @property
    def http_status(self) -> Optional[int]:
        """HTTP status code seen on the site's plain-HTTP homepage probe (e.g. 200, 403, 999), if recorded."""
        return _opt_int(self.get("http_status"))

    @property
    def probe_method(self) -> Optional[str]:
        """How the lane was observed (``plain_http``, ``robots_disallow``, ``fleet_browser_report``)."""
        return _opt_str(self.get("probe_method"))

    @property
    def requires_auth(self) -> bool:
        return self.get("requires_auth") is True

    @property
    def observed_at(self) -> Optional[str]:
        return _opt_str(self.get("observed_at"))

    @property
    def mcp_url(self) -> Optional[str]:
        return _opt_str(self.get("mcp_url"))

    @property
    def openapi_url(self) -> Optional[str]:
        return _opt_str(self.get("openapi_url"))

    @property
    def llms_txt(self) -> bool:
        return self.get("llms_txt") is True

    @property
    def data_endpoints(self) -> List[DataEndpoint]:
        raw = self.get("data_endpoints")
        return [
            DataEndpoint.from_dict(item)
            for item in (raw if isinstance(raw, list) else [])
            if isinstance(item, dict) and item.get("url")
        ]


class FindHealth(Dict[str, Any]):
    """Observed reliability of the returned page (``FindResult.health``); also a plain dict."""

    @property
    def ok_count(self) -> int:
        return _as_int(self.get("ok_count"))

    @property
    def fail_count(self) -> int:
        return _as_int(self.get("fail_count"))

    @property
    def verified_at(self) -> Optional[str]:
        """ISO timestamp of the last background check of this page, or None."""
        return _opt_str(self.get("verified_at"))


@dataclass(frozen=True)
class FindResult:
    site: str
    mapped: bool
    way_in: str
    url: str
    ready: bool
    notes: str
    fallbacks: List[FallbackPage] = field(default_factory=list)
    report_token: str = ""
    report_url: str = ""
    cached: bool = False
    took_ms: int = 0
    # "exact" | "hub" | "search_fallback" | "home_fallback" | "unmapped"; None on servers that
    # predate the field. The two fallback values mean no page matching the goal was found.
    match_quality: Optional[str] = None
    # Structured access lane, recommended action and agent-facing interfaces; None on old servers.
    access: Optional[FindAccess] = None
    # Outcome counters and last verification time for the returned page; None on old servers.
    health: Optional[FindHealth] = None
    # Raw "{slot}" template URL when `url` walked up to a slot-free parent page.
    template_url: Optional[str] = None
    shortcut: Optional[Dict[str, Any]] = None
    card_meta: Optional[Dict[str, Any]] = None

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "FindResult":
        raw_fallbacks = data.get("fallbacks")
        fallbacks = [
            FallbackPage(url=_as_str(item.get("url")), title=_as_str(item.get("title")))
            for item in (raw_fallbacks if isinstance(raw_fallbacks, list) else [])
            if isinstance(item, dict) and item.get("url")
        ]
        return cls(
            site=_as_str(data.get("site")),
            mapped=bool(data.get("mapped", False)),
            way_in=_as_str(data.get("way_in")),
            url=_as_str(data.get("url")),
            ready=bool(data.get("ready", False)),
            notes=_as_str(data.get("notes")),
            fallbacks=fallbacks,
            report_token=_as_str(data.get("report_token")),
            report_url=_as_str(data.get("report_url")),
            cached=bool(data.get("cached", False)),
            took_ms=_as_int(data.get("took_ms")),
            match_quality=(
                data.get("match_quality") if isinstance(data.get("match_quality"), str) else None
            ),
            access=FindAccess(data["access"]) if isinstance(data.get("access"), dict) else None,
            health=FindHealth(data["health"]) if isinstance(data.get("health"), dict) else None,
            template_url=(
                data.get("template_url") if isinstance(data.get("template_url"), str) else None
            ),
            shortcut=data.get("shortcut") if isinstance(data.get("shortcut"), dict) else None,
            card_meta=data.get("card_meta") if isinstance(data.get("card_meta"), dict) else None,
        )


@dataclass(frozen=True)
class ReportResult:
    accepted: bool
    duplicate: bool = False
    held: bool = False
    reason: Optional[str] = None

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "ReportResult":
        raw_reason = data.get("reason")
        if raw_reason is None:
            raw_reason = data.get("error")
        return cls(
            accepted=bool(data.get("accepted", False)),
            duplicate=bool(data.get("duplicate", False)),
            held=bool(data.get("held", False)),
            reason=str(raw_reason) if raw_reason is not None else None,
        )


@dataclass(frozen=True)
class DiscoverMatch:
    site: str
    url: str
    title: str
    way_in: str
    data_endpoints: List[DataEndpoint] = field(default_factory=list)
    score: float = 0.0

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "DiscoverMatch":
        raw_eps = data.get("data_endpoints")
        endpoints = [
            DataEndpoint.from_dict(item)
            for item in (raw_eps if isinstance(raw_eps, list) else [])
            if isinstance(item, dict) and item.get("url")
        ]
        return cls(
            site=_as_str(data.get("site")),
            url=_as_str(data.get("url")),
            title=_as_str(data.get("title")),
            way_in=_as_str(data.get("way_in")),
            data_endpoints=endpoints,
            score=_as_float(data.get("score")),
        )


@dataclass(frozen=True)
class DiscoverResult:
    goal: str
    matches: List[DiscoverMatch] = field(default_factory=list)
    took_ms: int = 0

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "DiscoverResult":
        raw_matches = data.get("matches")
        matches = [
            DiscoverMatch.from_dict(item)
            for item in (raw_matches if isinstance(raw_matches, list) else [])
            if isinstance(item, dict) and item.get("site")
        ]
        return cls(
            goal=_as_str(data.get("goal")),
            matches=matches,
            took_ms=_as_int(data.get("took_ms")),
        )


@dataclass(frozen=True)
class RigRate:
    observations: int = 0
    ok: int = 0
    blocked: int = 0
    ok_rate: float = 0.0

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "RigRate":
        return cls(
            observations=_as_int(data.get("observations")),
            ok=_as_int(data.get("ok")),
            blocked=_as_int(data.get("blocked")),
            ok_rate=_as_float(data.get("ok_rate")),
        )


@dataclass(frozen=True)
class SitePreflight:
    site: str
    mapped: bool
    opted_out: bool
    way_in: str
    access_lanes: Dict[str, Any] = field(default_factory=dict)
    llms_txt: bool = False
    mcp_url: Optional[str] = None
    openapi_url: Optional[str] = None
    data_endpoints: List[DataEndpoint] = field(default_factory=list)
    card_count: int = 0
    top_pages: List[FallbackPage] = field(default_factory=list)
    summary_md_url: Optional[str] = None
    rig_rates: Dict[str, RigRate] = field(default_factory=dict)
    took_ms: int = 0

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "SitePreflight":
        af = data.get("agent_files") if isinstance(data.get("agent_files"), dict) else {}
        raw_eps = af.get("data_endpoints")
        endpoints = [
            DataEndpoint.from_dict(item)
            for item in (raw_eps if isinstance(raw_eps, list) else [])
            if isinstance(item, dict) and item.get("url")
        ]
        raw_pages = data.get("top_pages")
        pages = [
            FallbackPage(url=_as_str(item.get("url")), title=_as_str(item.get("title")))
            for item in (raw_pages if isinstance(raw_pages, list) else [])
            if isinstance(item, dict) and item.get("url")
        ]
        raw_rates = data.get("rig_rates")
        rig_rates: Dict[str, RigRate] = (
            {
                k: RigRate.from_dict(v)
                for k, v in raw_rates.items()
                if isinstance(k, str) and k and isinstance(v, dict)
            }
            if isinstance(raw_rates, dict)
            else {}
        )
        mcp_raw = af.get("mcp_url")
        openapi_raw = af.get("openapi_url")
        md_raw = data.get("summary_md_url")
        return cls(
            site=_as_str(data.get("site")),
            mapped=bool(data.get("mapped", False)),
            opted_out=bool(data.get("opted_out", False)),
            way_in=_as_str(data.get("way_in")),
            access_lanes=data.get("access_lanes") if isinstance(data.get("access_lanes"), dict) else {},
            llms_txt=bool(af.get("llms_txt", False)),
            mcp_url=str(mcp_raw) if isinstance(mcp_raw, str) and mcp_raw else None,
            openapi_url=str(openapi_raw) if isinstance(openapi_raw, str) and openapi_raw else None,
            data_endpoints=endpoints,
            card_count=_as_int(data.get("card_count")),
            top_pages=pages,
            summary_md_url=str(md_raw) if isinstance(md_raw, str) and md_raw else None,
            rig_rates=rig_rates,
            took_ms=_as_int(data.get("took_ms")),
        )


@dataclass(frozen=True)
class BatchFindItem:
    ok: bool
    result: Optional[FindResult] = None
    status: Optional[int] = None
    error: Optional[str] = None
    retry_after_s: Optional[int] = None

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "BatchFindItem":
        raw_res = data.get("result")
        raw_err = data.get("error")
        return cls(
            ok=bool(data.get("ok", False)),
            result=FindResult.from_dict(raw_res) if isinstance(raw_res, dict) else None,
            status=_as_int(data.get("status")) if data.get("status") is not None else None,
            error=str(raw_err) if raw_err is not None else None,
            retry_after_s=(
                _as_int(data.get("retry_after_s")) if data.get("retry_after_s") is not None else None
            ),
        )


@dataclass(frozen=True)
class BatchFindResult:
    results: List[BatchFindItem] = field(default_factory=list)
    took_ms: int = 0

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "BatchFindResult":
        raw_items = data.get("results")
        items = [
            BatchFindItem.from_dict(item)
            for item in (raw_items if isinstance(raw_items, list) else [])
            if isinstance(item, dict)
        ]
        return cls(results=items, took_ms=_as_int(data.get("took_ms")))


@dataclass(frozen=True)
class MeResult:
    """Status of the API key in use (``GET /v1/me``).

    For the limit and usage fields, ``None`` means "no limit" or "not reported by this server".
    """

    key_prefix: str = ""
    # "free" | "starter" | "pro" | "internal" (whatever the server reports).
    plan: str = ""
    # "free" | "contributor" | "internal".
    tier: str = ""
    cold_limit_per_min: Optional[int] = None
    daily_cold_quota: Optional[int] = None
    monthly_cold_quota: Optional[int] = None
    cold_used_today: Optional[int] = None
    cold_used_this_month: Optional[int] = None
    # True when reporting outcomes has earned this key a higher limit.
    contributor_boost: bool = False
    lookups_30d: int = 0
    reports_30d: int = 0
    report_rate: float = 0.0
    pricing_url: Optional[str] = None
    billing_portal_url: Optional[str] = None
    # The full response, for fields newer than this SDK.
    raw: Dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "MeResult":
        return cls(
            key_prefix=_as_str(data.get("key_prefix")),
            plan=_as_str(data.get("plan")),
            tier=_as_str(data.get("tier")),
            cold_limit_per_min=_opt_int(data.get("cold_limit_per_min")),
            daily_cold_quota=_opt_int(data.get("daily_cold_quota")),
            monthly_cold_quota=_opt_int(data.get("monthly_cold_quota")),
            cold_used_today=_opt_int(data.get("cold_used_today")),
            cold_used_this_month=_opt_int(data.get("cold_used_this_month")),
            contributor_boost=data.get("contributor_boost") is True,
            lookups_30d=_as_int(data.get("lookups_30d")),
            reports_30d=_as_int(data.get("reports_30d")),
            report_rate=_as_float(data.get("report_rate")),
            pricing_url=_opt_str(data.get("pricing_url")),
            billing_portal_url=_opt_str(data.get("billing_portal_url")),
            raw=dict(data),
        )


@dataclass(frozen=True)
class PreviousOutcome:
    report_token: str
    outcome: OutcomeKind
    final_url: Optional[str] = None
    note: Optional[str] = None
    data_endpoint: Optional[str] = None

    def to_payload(self) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "report_token": self.report_token,
            "outcome": self.outcome,
        }
        clean_url = sanitize_report_url(self.final_url)
        if clean_url:
            payload["final_url"] = clean_url
        if self.note and self.note.strip():
            payload["note"] = self.note.strip()[:160]
        if self.data_endpoint and self.data_endpoint.strip():
            payload["data_endpoint"] = self.data_endpoint.strip()[:512]
        return payload


def _default_transport(
    method: str,
    url: str,
    headers: Dict[str, str],
    body: Optional[bytes],
    timeout_s: float,
) -> Tuple[int, bytes]:
    req = urllib.request.Request(url=url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            return int(resp.status), resp.read(_MAX_RESPONSE_BYTES)
    except urllib.error.HTTPError as err:
        try:
            payload = err.read(_MAX_RESPONSE_BYTES)
        except Exception:
            payload = b""
        finally:
            try:
                err.close()
            except Exception:
                pass
        return int(err.code), payload


class AgentCommons:
    """Zero-dependency sync + async client for Agent Commons.

    Goals are stored redacted by default (never published) to improve site
    coverage; pass ``store_goal=False`` here or per call to opt out completely.
    """

    def __init__(
        self,
        *,
        base_url: str = "https://agent-commons.org",
        api_key: Optional[str] = None,
        agent: Optional[str] = None,
        rig: Optional[str] = None,
        store_goal: bool = True,
        timeout_s: float = 5.0,
        timeout: Optional[float] = None,
        transport: Optional[TransportFn] = None,
    ) -> None:
        cleaned_base = base_url.strip().rstrip("/")
        parsed_base = urllib.parse.urlsplit(cleaned_base)
        if parsed_base.scheme not in ("http", "https") or not parsed_base.hostname:
            raise ValueError("base_url must be an http:// or https:// URL")
        self.base_url = cleaned_base
        self.api_key = api_key
        self.default_agent = agent
        self.default_rig = rig
        self.default_store_goal = store_goal
        self.timeout_s = timeout if timeout is not None else timeout_s
        self._transport: TransportFn = transport or _default_transport

    def _headers(
        self,
        accept: str = "application/json",
        *,
        include_content_type: bool = True,
        include_auth: bool = True,
    ) -> Dict[str, str]:
        headers = {
            "accept": accept,
            "user-agent": f"agent-commons-sdk-python/{__version__}",
        }
        if include_content_type:
            headers["content-type"] = "application/json"
        if include_auth and self.api_key:
            headers["authorization"] = f"Bearer {self.api_key}"
        return headers

    def _build_find_payload(
        self,
        site: Optional[str],
        goal: str,
        *,
        current_url: Optional[str] = None,
        agent: Optional[str] = None,
        rig: Optional[str] = None,
        store_goal: Optional[bool] = None,
        previous: Optional[PreviousOutcome] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "goal": goal,
            "store_goal": self.default_store_goal if store_goal is None else store_goal,
        }
        if site is not None and site.strip():
            payload["site"] = site.strip()
        clean_current = sanitize_current_url(current_url)
        if clean_current:
            payload["current_url"] = clean_current
        resolved_agent = agent if agent is not None else self.default_agent
        if resolved_agent:
            payload["agent"] = resolved_agent
        resolved_rig = rig if rig is not None else self.default_rig
        if resolved_rig:
            payload["rig"] = resolved_rig
        if previous is not None:
            payload["previous"] = previous.to_payload()
        return payload

    def find_page_url(
        self,
        site: Optional[str],
        goal: str,
        *,
        current_url: Optional[str] = None,
        agent: Optional[str] = None,
        rig: Optional[str] = None,
        store_goal: Optional[bool] = None,
        previous: Optional[PreviousOutcome] = None,
    ) -> FindResult:
        """Resolve the best direct URL and access lane ('way_in') for (site, goal).

        Pass ``site=None`` or ``site="auto"`` to auto-discover the best official destination site.
        """
        payload = self._build_find_payload(
            site,
            goal,
            current_url=current_url,
            agent=agent,
            rig=rig,
            store_goal=store_goal,
            previous=previous,
        )
        body = json.dumps(payload).encode("utf-8")
        status, raw = self._transport(
            "POST",
            f"{self.base_url}/v1/find",
            self._headers(),
            body,
            self.timeout_s,
        )
        if status < 200 or status >= 300:
            detail = raw.decode("utf-8", errors="replace").strip()[:500]
            raise RuntimeError(f"Agent Commons /v1/find failed ({status}): {detail}")
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as err:
            raise RuntimeError("Agent Commons /v1/find returned invalid JSON") from err
        if not isinstance(parsed, dict):
            raise RuntimeError("Agent Commons /v1/find returned unexpected JSON payload")
        return FindResult.from_dict(parsed)

    def find_batch(self, queries: List[Dict[str, Any]]) -> BatchFindResult:
        """Resolve up to 10 queries in a single HTTP round-trip (POST /v1/find/batch)."""
        built: List[Dict[str, Any]] = []
        for q in queries:
            prev_raw = q.get("previous")
            prev = prev_raw if isinstance(prev_raw, PreviousOutcome) else None
            item = self._build_find_payload(
                q.get("site"),
                _as_str(q.get("goal")),
                current_url=q.get("current_url"),
                agent=q.get("agent"),
                rig=q.get("rig"),
                store_goal=q.get("store_goal"),
                previous=prev,
            )
            if prev is None and isinstance(prev_raw, dict):
                prev_item = dict(prev_raw)
                if "final_url" in prev_item:
                    clean_prev_url = sanitize_report_url(prev_item.pop("final_url"))
                    if clean_prev_url:
                        prev_item["final_url"] = clean_prev_url
                item["previous"] = prev_item
            built.append(item)
        status, raw = self._transport(
            "POST",
            f"{self.base_url}/v1/find/batch",
            self._headers(),
            json.dumps({"queries": built}).encode("utf-8"),
            self.timeout_s,
        )
        if status < 200 or status >= 300:
            detail = raw.decode("utf-8", errors="replace").strip()[:500]
            raise RuntimeError(f"Agent Commons /v1/find/batch failed ({status}): {detail}")
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as err:
            raise RuntimeError("Agent Commons /v1/find/batch returned invalid JSON") from err
        if not isinstance(parsed, dict):
            raise RuntimeError("Agent Commons /v1/find/batch returned unexpected JSON payload")
        return BatchFindResult.from_dict(parsed)

    def discover(
        self,
        goal: str,
        *,
        limit: int = 3,
        agent: Optional[str] = None,
    ) -> DiscoverResult:
        """Discover the best official destination site(s) for a goal (POST /v1/discover)."""
        payload: Dict[str, Any] = {"goal": goal, "limit": max(1, min(5, int(limit)))}
        resolved_agent = agent if agent is not None else self.default_agent
        if resolved_agent:
            payload["agent"] = resolved_agent
        status, raw = self._transport(
            "POST",
            f"{self.base_url}/v1/discover",
            self._headers(),
            json.dumps(payload).encode("utf-8"),
            self.timeout_s,
        )
        if status < 200 or status >= 300:
            detail = raw.decode("utf-8", errors="replace").strip()[:500]
            raise RuntimeError(f"Agent Commons /v1/discover failed ({status}): {detail}")
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as err:
            raise RuntimeError("Agent Commons /v1/discover returned invalid JSON") from err
        if not isinstance(parsed, dict):
            raise RuntimeError("Agent Commons /v1/discover returned unexpected JSON payload")
        return DiscoverResult.from_dict(parsed)

    def try_find_page_url(
        self,
        site: Optional[str],
        goal: str,
        *,
        current_url: Optional[str] = None,
        agent: Optional[str] = None,
        rig: Optional[str] = None,
        store_goal: Optional[bool] = None,
        previous: Optional[PreviousOutcome] = None,
    ) -> Optional[FindResult]:
        """Fail-open variant: returns None on timeout or HTTP error so browsing never crashes."""
        try:
            return self.find_page_url(
                site,
                goal,
                current_url=current_url,
                agent=agent,
                rig=rig,
                store_goal=store_goal,
                previous=previous,
            )
        except Exception:
            return None

    def report_outcome(
        self,
        report_token: str,
        outcome: OutcomeKind,
        *,
        rig: Optional[str] = None,
        final_url: Optional[str] = None,
        note: Optional[str] = None,
        data_endpoint: Optional[str] = None,
    ) -> ReportResult:
        """Report whether a suggested URL worked. Always fail-safe; never raises."""
        payload: Dict[str, Any] = {
            "report_token": report_token,
            "outcome": outcome,
        }
        resolved_rig = rig if rig is not None else self.default_rig
        if resolved_rig:
            payload["rig"] = resolved_rig
        clean_final = sanitize_report_url(final_url)
        if clean_final:
            payload["final_url"] = clean_final
        if note and note.strip():
            payload["note"] = note.strip()[:160]
        if data_endpoint and data_endpoint.strip():
            payload["data_endpoint"] = data_endpoint.strip()[:512]

        try:
            status, raw = self._transport(
                "POST",
                f"{self.base_url}/v1/report",
                self._headers(),
                json.dumps(payload).encode("utf-8"),
                self.timeout_s,
            )
            try:
                parsed = json.loads(raw.decode("utf-8"))
                if isinstance(parsed, dict):
                    if "accepted" in parsed:
                        return ReportResult.from_dict(parsed)
                    err_msg = parsed.get("error") or parsed.get("reason")
                    if err_msg is not None:
                        return ReportResult(accepted=False, reason=str(err_msg))
            except Exception:
                pass
            return ReportResult(accepted=False, reason=f"HTTP {status}")
        except Exception as err:
            return ReportResult(accepted=False, reason=str(err) or "network error")

    def get_me(self) -> MeResult:
        """Plan, limits and usage for this client's API key (GET /v1/me).

        Needs ``api_key``. Raises ``RuntimeError`` on any non-2xx answer (401 without a valid key).
        """
        status, raw = self._transport(
            "GET",
            f"{self.base_url}/v1/me",
            self._headers(include_content_type=False),
            None,
            self.timeout_s,
        )
        if status < 200 or status >= 300:
            detail = raw.decode("utf-8", errors="replace").strip()[:500]
            raise RuntimeError(f"Agent Commons /v1/me failed ({status}): {detail}")
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as err:
            raise RuntimeError("Agent Commons /v1/me returned invalid JSON") from err
        if not isinstance(parsed, dict):
            raise RuntimeError("Agent Commons /v1/me returned unexpected JSON payload")
        return MeResult.from_dict(parsed)

    def get_site(self, site: str) -> Optional[SitePreflight]:
        """Fetch fast JSON preflight metadata (GET /v1/site/<domain>); fails open to None."""
        raw_site = site.strip()
        if not raw_site:
            return None
        candidate = raw_site if "://" in raw_site else f"https://{raw_site}"
        try:
            host = urllib.parse.urlsplit(candidate).hostname or ""
        except Exception:
            return None
        clean = host.lower().strip(".")
        if clean.startswith("www."):
            clean = clean[4:]
        if not clean:
            return None
        try:
            encoded = urllib.parse.quote(clean, safe="")
            status, raw = self._transport(
                "GET",
                f"{self.base_url}/v1/site/{encoded}",
                self._headers(include_content_type=False),
                None,
                self.timeout_s,
            )
            if status < 200 or status >= 300:
                return None
            parsed = json.loads(raw.decode("utf-8"))
            return SitePreflight.from_dict(parsed) if isinstance(parsed, dict) else None
        except Exception:
            return None

    def get_site_summary(self, site: str) -> Optional[str]:
        """Fetch the public markdown summary page (/p/<domain>.md); fails open to None."""
        raw_site = site.strip()
        if not raw_site:
            return None
        candidate = raw_site if "://" in raw_site else f"https://{raw_site}"
        try:
            host = urllib.parse.urlsplit(candidate).hostname or ""
        except Exception:
            return None
        clean = host.lower().strip(".")
        if clean.startswith("www."):
            clean = clean[4:]
        if not clean:
            return None
        try:
            encoded = urllib.parse.quote(clean, safe="")
            status, raw = self._transport(
                "GET",
                f"{self.base_url}/p/{encoded}.md",
                self._headers(
                    accept="text/markdown",
                    include_content_type=False,
                    include_auth=False,
                ),
                None,
                self.timeout_s,
            )
            return raw.decode("utf-8", errors="replace") if 200 <= status < 300 else None
        except Exception:
            return None

    # Async wrappers using asyncio.to_thread so async Playwright / browser-use never block.

    async def afind_page_url(
        self,
        site: Optional[str],
        goal: str,
        *,
        current_url: Optional[str] = None,
        agent: Optional[str] = None,
        rig: Optional[str] = None,
        store_goal: Optional[bool] = None,
        previous: Optional[PreviousOutcome] = None,
    ) -> FindResult:
        return await asyncio.to_thread(
            self.find_page_url,
            site,
            goal,
            current_url=current_url,
            agent=agent,
            rig=rig,
            store_goal=store_goal,
            previous=previous,
        )

    async def atry_find_page_url(
        self,
        site: Optional[str],
        goal: str,
        *,
        current_url: Optional[str] = None,
        agent: Optional[str] = None,
        rig: Optional[str] = None,
        store_goal: Optional[bool] = None,
        previous: Optional[PreviousOutcome] = None,
    ) -> Optional[FindResult]:
        return await asyncio.to_thread(
            self.try_find_page_url,
            site,
            goal,
            current_url=current_url,
            agent=agent,
            rig=rig,
            store_goal=store_goal,
            previous=previous,
        )

    async def afind_batch(self, queries: List[Dict[str, Any]]) -> BatchFindResult:
        return await asyncio.to_thread(self.find_batch, queries)

    async def adiscover(
        self,
        goal: str,
        *,
        limit: int = 3,
        agent: Optional[str] = None,
    ) -> DiscoverResult:
        return await asyncio.to_thread(self.discover, goal, limit=limit, agent=agent)

    async def areport_outcome(
        self,
        report_token: str,
        outcome: OutcomeKind,
        *,
        rig: Optional[str] = None,
        final_url: Optional[str] = None,
        note: Optional[str] = None,
        data_endpoint: Optional[str] = None,
    ) -> ReportResult:
        return await asyncio.to_thread(
            self.report_outcome,
            report_token,
            outcome,
            rig=rig,
            final_url=final_url,
            note=note,
            data_endpoint=data_endpoint,
        )

    async def aget_me(self) -> MeResult:
        return await asyncio.to_thread(self.get_me)

    async def aget_site(self, site: str) -> Optional[SitePreflight]:
        return await asyncio.to_thread(self.get_site, site)

    async def aget_site_summary(self, site: str) -> Optional[str]:
        return await asyncio.to_thread(self.get_site_summary, site)
