"""Opt-in passive discovery of public JSON endpoints for the browser hook.

Forwards URLs seen in a user's browser session, so every check fails closed: anything that
cannot be read or looks personal is dropped. Only ``https://host/path`` ever leaves this module.
Keep in step with ``sdk/src/endpoint-sniffer.ts``.
"""

from __future__ import annotations

import asyncio
import inspect
import re
import urllib.parse
from dataclasses import dataclass, field
from typing import Any, Dict, Mapping, Optional, Set

_MAX_URL_LENGTH = 512
_MAX_TRACKED_REQUESTS = 256

# No port (except :443), userinfo, query, fragment, percent-escapes, "@" or ";" can match.
_CLEAN_URL = re.compile(
    r"https://([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::443)?(/[A-Za-z0-9._~/-]+)"
)
_HOST = re.compile(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+")

# Hosts whose subdomains belong to unrelated owners, so "same site" means nothing at this level.
_COUNTRY_SUFFIX = re.compile(r"(?:ac|co|com|edu|gov|ne|net|or|org)\.[a-z]{2}")
_SHARED_HOSTS = frozenset(
    {
        "amazonaws.com",
        "appspot.com",
        "azurewebsites.net",
        "blogspot.com",
        "cloudfront.net",
        "firebaseapp.com",
        "fly.dev",
        "github.io",
        "gitlab.io",
        "glitch.me",
        "herokuapp.com",
        "myshopify.com",
        "netlify.app",
        "onrender.com",
        "pages.dev",
        "replit.app",
        "surge.sh",
        "tumblr.com",
        "vercel.app",
        "web.app",
        "weebly.com",
        "wixsite.com",
        "wordpress.com",
        "workers.dev",
    }
)

# Matched anywhere in a segment once separators are removed ("my-account", "userInfo", "users").
_SENSITIVE_STEM = re.compile(
    r"account|admin|auth(?!or(?!i[sz]))|basket(?!ball)|billing|cartitem|checkout|credential|"
    r"csrf|customer|identity|inbox|invoice|jwt|login|logon|logout|member|mycart|myorder|"
    r"notification|orderhistory|orderstatus|passwd|password|patient|payment|payout|personal|"
    r"private|profile|purchase|register|secret|session|shoppingcart|signin|signon|signout|"
    r"signup|subscriber|subscription|token|transaction|user|wallet|wishlist|xsrf"
)
# Matched only as whole words, because they appear inside harmless words.
_SENSITIVE_WORD = re.compile(
    r"2fa|address|addresses|bag|cart|carts|email|emails|me|message|messages|mfa|mine|minicart|"
    r"my|order|orders|otp|pay|phone|phones|pin|self|sid|sso|uid|whoami"
)

_AUTH_HEADER = re.compile(
    r"auth|token|api-?key|session|secret|credential|csrf|xsrf|jwt|dpop|signature|user-?id|"
    r"account|customer|member"
)
_AUTH_COOKIE = re.compile(
    r"sess|auth|token|jwt|login|logged|sso|user|account|member|customer|identity|credential|"
    r"secret|passw|csrf|xsrf|(?:^|[^a-z])s?[su]id(?:[^a-z]|$)"
)
_ANALYTICS_COOKIE = re.compile(
    r"_ga|_gid$|_gcl|_hj|_uet|_fbp$|optimizely|ajs_anonymous"
)


def _read(obj: Any, name: str) -> Any:
    """Read a Playwright property, or call it when it is a method."""
    val = getattr(obj, name)
    return val() if callable(val) else val


def _is_private_segment(segment: str) -> bool:
    """True when a path segment (or subdomain label) looks private, or like an ID, name or token."""
    if segment.startswith("~"):
        return True
    words = re.split(
        r"[^a-z0-9]+", re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", segment).lower()
    )
    if any(_SENSITIVE_WORD.fullmatch(w) for w in words):
        return True
    if _SENSITIVE_STEM.search(re.sub(r"[^a-z0-9]", "", segment.lower())):
        return True
    # Numeric IDs, phone numbers, UUIDs, dates.
    if len(re.findall(r"[0-9]", segment)) >= 6:
        return True
    for run in re.split(r"[^A-Za-z0-9]+", segment):
        if re.fullmatch(r"[A-Z0-9]{5,}", run) and re.search(r"[A-Z]", run):
            return True  # booking-code style
        if re.fullmatch(r"[0-9a-fA-F]{16,}", run) or run.startswith("eyJ") or len(run) > 40:
            return True
        if len(run) >= 10 and re.search(r"[0-9]", run) and re.search(r"[A-Za-z]", run):
            return True
        if len(run) >= 16 and len(re.findall(r"[A-Z]", run)) * 3 >= len(run):
            return True
    return False


def _normalize_site(site: str) -> Optional[str]:
    clean = site.strip().lower()
    if clean.startswith("www."):
        clean = clean[4:]
    if not _HOST.fullmatch(clean):
        return None
    if _COUNTRY_SUFFIX.fullmatch(clean) or clean in _SHARED_HOSTS:
        return None
    return clean


def clean_endpoint_candidate(raw_url: str, site: str) -> Optional[str]:
    """Return the URL if it is safe to forward as a candidate public endpoint of ``site``."""
    clean_site = _normalize_site(site)
    if not clean_site or len(raw_url) > _MAX_URL_LENGTH:
        return None
    match = _CLEAN_URL.fullmatch(raw_url)
    if not match:
        return None
    host, path = match.group(1), match.group(2)
    if host != clean_site and not host.endswith(f".{clean_site}"):
        return None
    subdomains = host[: -len(clean_site)].split(".")
    if any(s and _is_private_segment(s) for s in [*subdomains, *path.split("/")]):
        return None
    return f"https://{host}{path}"


def headers_look_anonymous(headers: Any) -> bool:
    """True only when headers are readable and none identifies or authenticates the user."""
    if not isinstance(headers, Mapping):
        return False
    for raw_name, value in headers.items():
        name = str(raw_name).lower()
        if name.startswith(":"):  # HTTP/2 pseudo-headers such as :authority
            continue
        if name == "cookie":
            for cookie in str(value).split(";"):
                cookie_name = cookie.split("=", 1)[0].strip().lower()
                if _AUTH_COOKIE.search(cookie_name) and not _ANALYTICS_COOKIE.match(cookie_name):
                    return False
        elif _AUTH_HEADER.search(name):
            return False
    return True


def _page_key(raw_url: str) -> Optional[str]:
    """Host + path identity of a page, ignoring query and fragment."""
    try:
        parsed = urllib.parse.urlsplit(raw_url)
        if parsed.scheme != "https" or not parsed.hostname:
            return None
        port = "" if parsed.port in (None, 443) else f":{parsed.port}"
        return f"{parsed.hostname}{port}{parsed.path or '/'}"
    except Exception:
        return None


@dataclass(eq=False)
class _NavigationWindow:
    """One navigation opened with a report token; requests are tracked while its page is live."""

    token: str
    site: str
    landed_key: Optional[str] = None
    confirmed: bool = False
    live: bool = True
    # Keyed by id(); the value keeps the request alive so the id cannot be reused.
    requests: Dict[int, Any] = field(default_factory=dict)
    candidate: Optional[str] = None


class EndpointSniffer:
    def __init__(self, page: Any) -> None:
        self._page = page
        self._current: Optional[_NavigationWindow] = None
        # Strong references only; a finished header read is ignored once its window is gone.
        self._tasks: Set["asyncio.Future[None]"] = set()
        if not callable(getattr(page, "on", None)):
            return
        try:
            page.on("request", self._on_request)
            page.on("response", self._on_response)
            page.on("framenavigated", self._on_frame_navigated)
        except Exception:
            self.detach()

    def begin(self, token: str, site: str) -> None:
        """Call immediately before navigating to a URL that carries ``token``."""
        self._current = _NavigationWindow(token=token, site=site)

    def confirm(self, token: str, final_url: str) -> None:
        """Call once the navigation resolved to a good page; otherwise nothing is released."""
        win = self._current
        if win is None or win.token != token:
            return
        if win.landed_key is not None and win.landed_key == _page_key(final_url):
            win.confirmed = True
        else:
            self.stop()

    def stop(self) -> None:
        self._current = None

    def candidate_for(self, token: str) -> Optional[str]:
        win = self._current
        return win.candidate if win and win.confirmed and win.token == token else None

    def detach(self) -> None:
        self.stop()
        for event, listener in (
            ("request", self._on_request),
            ("response", self._on_response),
            ("framenavigated", self._on_frame_navigated),
        ):
            try:
                self._page.remove_listener(event, listener)
            except Exception:
                pass  # The page may already be closed.

    def _is_main_frame(self, frame: Any) -> bool:
        return frame is not None and frame is _read(self._page, "main_frame")

    def _on_frame_navigated(self, frame: Any) -> None:
        win = self._current
        if win is None or not win.live:
            return
        try:
            if not self._is_main_frame(frame):
                return
            key = _page_key(_read(frame, "url"))
            if win.landed_key is None and key:
                win.landed_key = key
            # Router init often re-sets the same URL; any other page ends the window.
            elif win.landed_key is None or key != win.landed_key:
                win.live = False
        except Exception:
            win.live = False

    # Tracking requests from their start is what separates this page's responses from
    # late ones that the previous page asked for.
    def _on_request(self, request: Any) -> None:
        win = self._current
        if win is None or not win.live or win.landed_key is None or win.candidate:
            return
        try:
            if len(win.requests) >= _MAX_TRACKED_REQUESTS or _read(request, "method") != "GET":
                return
            if not clean_endpoint_candidate(_read(request, "url"), win.site):
                return
            if self._is_main_frame(_read(request, "frame")):
                win.requests[id(request)] = request
        except Exception:
            pass  # Unreadable request: ignore it.

    def _on_response(self, response: Any) -> None:
        win = self._current
        if win is None or not win.live or win.candidate:
            return
        try:
            request = _read(response, "request")
            if win.requests.pop(id(request), None) is None or _read(response, "status") != 200:
                return
            content_type = next(
                (v for k, v in _read(response, "headers").items() if k.lower() == "content-type"),
                "",
            )
            if "application/json" not in content_type.lower():
                return
            url = clean_endpoint_candidate(_read(response, "url"), win.site)
            if not url:
                return
            # all_headers() includes cookies and HTTP auth; headers omits them.
            headers = _read(request, "all_headers" if hasattr(request, "all_headers") else "headers")
            if inspect.isawaitable(headers):
                self._spawn(win, url, headers)
            else:
                self._accept(win, url, headers)
        except Exception:
            pass  # Fail closed, and never break the user's page.

    def _spawn(self, win: _NavigationWindow, url: str, pending: Any) -> None:
        async def finish() -> None:
            try:
                self._accept(win, url, await pending)
            except Exception:
                pass

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            if inspect.iscoroutine(pending):
                pending.close()
            return
        task = loop.create_task(finish())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    def _accept(self, win: _NavigationWindow, url: str, headers: Any) -> None:
        if not headers_look_anonymous(headers):
            return
        if self._current is win and win.live and not win.candidate:
            win.candidate = url
