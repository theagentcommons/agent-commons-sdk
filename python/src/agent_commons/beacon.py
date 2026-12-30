"""Opt-in passive fleet telemetry for Agent Commons.

OFF unless you construct ``BeaconReporter(enabled=True)``; no environment variable turns it on.

A signal is five fields and nothing else::

    {"domain", "path_pattern", "rig", "status_class", "bot_manager"}

Never sent: query strings, fragments, cookies, request or response headers, page content, titles,
goals, or anything typed into a page. Paths are reduced to a pattern first (see
``beacon_path_pattern``); the server applies the same reduction again on arrival.

This is the TypeScript SDK's ``beacon.ts`` in Python; both are tested against
``sdk/test/fixtures/beacon-vectors.json``.
"""

from __future__ import annotations

import json
import re
import threading
from typing import Any, Dict, List, Mapping, Optional

from .client import TransportFn, __version__, _default_transport

BEACON_MAX_SEGMENTS = 6
BEACON_MAX_PATH_LENGTH = 160
BEACON_MAX_BATCH = 50

_PLACEHOLDERS = frozenset(("{n}", "{id}", "{uuid}", "{hex}", "{email}", "{more}"))
# The segment after one of these is an account, order or token, whatever it looks like.
_ID_PARENTS = frozenset(
    (
        "users user u profile profiles people person member members account accounts customer "
        "customers patient patients author authors order orders invoice invoices booking bookings "
        "reservation reservations ticket tickets session sessions token tokens reset verify "
        "confirm invite invites share shared unsubscribe activate magic key keys id"
    ).split(" ")
)
_SAFE_SEGMENT_RE = re.compile(r"[A-Za-z0-9._-]+")
_EMAIL_SEGMENT_RE = re.compile(r"[^@]+@[^@]+\.[A-Za-z]{2,}", re.DOTALL)
_UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
_DIGITS_RE = re.compile(r"[0-9]+")
_HEX_RE = re.compile(r"[0-9a-fA-F]{8,}")
_VERSION_RE = re.compile(r"[vV][0-9]{1,2}")
_ANY_DIGIT_RE = re.compile(r"[0-9]")
_WORD_SPLIT_RE = re.compile(r"[._-]")
_BOT_MANAGERS = frozenset(
    ("cloudflare", "akamai", "datadome", "perimeterx", "imperva", "kasada", "aws_waf", "other")
)
_RIGS = frozenset(("headless", "browser", "extension"))


def _classify_segment(seg: str) -> str:
    if "@" in seg:
        return "{email}" if _EMAIL_SEGMENT_RE.fullmatch(seg) else "{id}"
    if len(seg) > 40:
        return "{id}"
    if not _SAFE_SEGMENT_RE.fullmatch(seg):
        return "{id}"
    if _UUID_RE.fullmatch(seg):
        return "{uuid}"
    if _DIGITS_RE.fullmatch(seg):
        return "{n}"
    if _HEX_RE.fullmatch(seg):
        return "{hex}"
    if _VERSION_RE.fullmatch(seg):
        return seg.lower()
    if _ANY_DIGIT_RE.search(seg):
        return "{id}"
    words = _WORD_SPLIT_RE.split(seg)
    if not any(words) or any(len(w) > 24 for w in words):
        return "{id}"
    upper = sum(1 for ch in seg if "A" <= ch <= "Z")
    lower = sum(1 for ch in seg if "a" <= ch <= "z")
    if upper >= 2 and lower > 0 and len(seg) >= 10:
        return "{id}"
    return seg.lower()


def beacon_path_pattern(raw_path: str) -> str:
    """Reduce a URL path to a pattern that carries no identifiers.

    1. Everything from the first ``?`` or ``#`` is dropped. Empty segments and ``;matrix``
       parameters go too.
    2. Each remaining segment becomes, in this order:

       - contains ``@``: ``{email}`` if it is shaped like an address, else ``{id}``
       - longer than 40 characters, or any character outside ``A-Z a-z 0-9 . _ -`` (so anything
         percent-encoded or non-ASCII): ``{id}``
       - a UUID: ``{uuid}``; all digits: ``{n}``; 8 or more hex characters: ``{hex}``
       - ``v1`` to ``v99``: kept
       - any other segment with a digit in it: ``{id}``
       - no letters, a word longer than 24 letters, or mixed case with two or more capitals in
         10 or more characters (token-like): ``{id}``
       - otherwise the segment, lower-cased
    3. The segment after ``users``, ``account``, ``orders``, ``reset``, ``token`` and similar
       words is always ``{id}``.
    4. At most 6 segments and 160 characters are kept; anything cut is shown as a final ``{more}``.

    The result is stable: applying the function to its own output returns the same string.
    """
    path = raw_path if isinstance(raw_path, str) else ""
    cut = re.search(r"[?#]", path)
    if cut:
        path = path[: cut.start()]
    out: List[str] = []
    force_id = False
    for raw_seg in path.split("/"):
        seg = raw_seg.split(";")[0]
        if not seg:
            continue
        if len(out) == BEACON_MAX_SEGMENTS or seg == "{more}":
            out.append("{more}")
            break
        token = seg if seg in _PLACEHOLDERS else _classify_segment(seg)
        if force_id and token not in _PLACEHOLDERS:
            token = "{id}"
        force_id = token in _ID_PARENTS
        out.append(token)
    if len("/" + "/".join(out)) > BEACON_MAX_PATH_LENGTH:
        if out[-1] == "{more}":
            out.pop()
        while out and len("/" + "/".join(out) + "/{more}") > BEACON_MAX_PATH_LENGTH:
            out.pop()
        out.append("{more}")
    return "/" + "/".join(out)


_BEACON_URL_RE = re.compile(r"https?://([^/?#]*)([^?#]*)", re.IGNORECASE)
_BEACON_HOST_RE = re.compile(r"([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\.?(?::([0-9]{1,5}))?")
_BEACON_DOMAIN_RE = re.compile(
    r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]"
)
_BEACON_BAD_CHARS_RE = re.compile(r"[\x00-\x20\x7f\\]")


def beacon_location(raw_url: Optional[str]) -> Optional[Dict[str, str]]:
    """Split a URL into the two location fields of a signal.

    The host is lower-cased with credentials, port and a leading ``www.`` removed; IP addresses,
    single-label hosts and non-ASCII hosts give None (no signal). The query string and fragment
    never leave this function.
    """
    if not isinstance(raw_url, str):
        return None
    text = raw_url.strip(" \t\r\n")
    if not text or len(text) > 2048 or _BEACON_BAD_CHARS_RE.search(text):
        return None
    parts = _BEACON_URL_RE.match(text)
    if not parts:
        return None
    authority = parts.group(1).lower()
    host = _BEACON_HOST_RE.fullmatch(authority[authority.rfind("@") + 1 :])
    if not host:
        return None
    if host.group(2) and int(host.group(2)) > 65535:
        return None
    domain = re.sub(r"^www\.", "", host.group(1))
    if len(domain) > 253 or not _BEACON_DOMAIN_RE.fullmatch(domain):
        return None
    return {"domain": domain, "path_pattern": beacon_path_pattern(parts.group(2) or "")}


def beacon_status_class(status: Optional[int], challenge: bool = False) -> str:
    """Map an HTTP status (None when no response arrived) to a status class."""
    if challenge:
        return "challenge"
    if isinstance(status, float) and status.is_integer():
        status = int(status)
    if isinstance(status, bool) or not isinstance(status, int):
        return "network_error"
    if status == 401:
        return "401"
    if status == 403:
        return "403"
    if status in (404, 410):
        return "404"
    if status == 429:
        return "429"
    if 200 <= status < 300:
        return "2xx"
    if 300 <= status < 400:
        return "3xx"
    if 400 <= status < 500:
        return "4xx"
    if 500 <= status < 600:
        return "5xx"
    return "network_error"


def beacon_rig(rig: Optional[str]) -> str:
    clean = rig.strip().lower() if isinstance(rig, str) else ""
    if clean in ("plain", "plain_request"):
        return "plain"
    return clean if clean in _RIGS else "unknown"


def beacon_bot_manager(headers: Mapping[str, Any]) -> Optional[str]:
    """Name the bot-management vendor from response header NAMES (plus the ``Server`` value for
    Akamai). Header values, cookies and anything else are not read, and no header is ever sent."""
    names: List[str] = []
    server = ""
    try:
        items = list(headers.items())
    except Exception:
        return None
    for key, value in items:
        name = str(key).lower()
        names.append(name)
        if name == "server" and isinstance(value, str):
            server = value.lower()

    def has(prefix: str) -> bool:
        return any(n.startswith(prefix) for n in names)

    if "cf-mitigated" in names:
        return "cloudflare"
    if has("x-datadome") or "x-dd-b" in names:
        return "datadome"
    if has("x-px"):
        return "perimeterx"
    if "x-iinfo" in names:
        return "imperva"
    if has("x-kpsdk"):
        return "kasada"
    if "x-amzn-waf-action" in names:
        return "aws_waf"
    if server == "akamaighost":
        return "akamai"
    return None


def beacon_signal(
    url: Optional[str],
    *,
    status: Optional[int] = None,
    challenge: bool = False,
    rig: Optional[str] = None,
    bot_manager: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """Build one signal, or None when the URL is not a plain public http(s) URL."""
    location = beacon_location(url)
    if not location:
        return None
    manager = bot_manager.strip().lower() if isinstance(bot_manager, str) else ""
    return {
        "domain": location["domain"],
        "path_pattern": location["path_pattern"],
        "rig": beacon_rig(rig),
        "status_class": beacon_status_class(status, challenge is True),
        "bot_manager": manager if manager in _BOT_MANAGERS else None,
    }


class BeaconReporter:
    """Batches signals and posts them to ``POST /v1/telemetry/beacon``.

    Disabled (the default), every method is a no-op: nothing is kept, no thread or timer is
    created and no request is made. Enabled, ``record()`` only adds to a bounded in-memory queue;
    sending happens on a daemon timer, on ``flush()`` and on ``close()``. Nothing here raises into
    your code, and a failed send is dropped, not retried.
    """

    def __init__(
        self,
        *,
        enabled: bool = False,
        base_url: str = "https://agent-commons.org",
        api_key: Optional[str] = None,
        rig: Optional[str] = None,
        flush_interval_s: float = 30.0,
        max_queue: int = 500,
        timeout_s: float = 5.0,
        transport: Optional[TransportFn] = None,
    ) -> None:
        self.enabled = enabled is True
        self._endpoint = base_url.strip().rstrip("/") + "/v1/telemetry/beacon"
        self._api_key = api_key
        self._default_rig = rig
        self._flush_interval_s = max(0.0, float(flush_interval_s))
        self._max_queue = max(1, int(max_queue))
        self._timeout_s = timeout_s
        self._transport: TransportFn = transport or _default_transport
        self._queue: List[Dict[str, Any]] = []
        self._lock = threading.Lock()
        self._send_lock = threading.Lock()
        self._timer: Optional[threading.Timer] = None
        self._closed = False
        self._dropped = 0

    @property
    def pending(self) -> int:
        """Signals waiting to be sent."""
        return len(self._queue)

    @property
    def dropped(self) -> int:
        """Signals discarded because the queue was full or a send failed."""
        return self._dropped

    def record(
        self,
        url: Optional[str],
        *,
        status: Optional[int] = None,
        challenge: bool = False,
        rig: Optional[str] = None,
        bot_manager: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        """Queue one navigation. Returns the signal that will be sent, or None if nothing was queued."""
        if not self.enabled or self._closed:
            return None
        try:
            signal = beacon_signal(
                url,
                status=status,
                challenge=challenge,
                rig=rig if rig is not None else self._default_rig,
                bot_manager=bot_manager,
            )
            if not signal:
                return None
            with self._lock:
                self._queue.append(signal)
                while len(self._queue) > self._max_queue:
                    self._queue.pop(0)
                    self._dropped += 1
                self._schedule_locked()
            return signal
        except Exception:
            return None

    def _schedule_locked(self) -> None:
        if self._timer is not None or self._flush_interval_s == 0:
            return
        timer = threading.Timer(self._flush_interval_s, self._on_timer)
        # Never keep a process alive just to send telemetry.
        timer.daemon = True
        self._timer = timer
        timer.start()

    def _on_timer(self) -> None:
        with self._lock:
            self._timer = None
        self.flush()

    def flush(self) -> int:
        """Send everything queued, 50 signals per request. Returns the number accepted for sending."""
        if not self.enabled:
            return 0
        sent = 0
        try:
            with self._send_lock:
                with self._lock:
                    if self._timer is not None:
                        self._timer.cancel()
                        self._timer = None
                while True:
                    with self._lock:
                        batch = self._queue[:BEACON_MAX_BATCH]
                        del self._queue[:BEACON_MAX_BATCH]
                    if not batch:
                        break
                    ok = False
                    try:
                        headers = {
                            "content-type": "application/json",
                            "accept": "application/json",
                            "user-agent": f"agent-commons-sdk-python/{__version__}",
                        }
                        if self._api_key:
                            headers["authorization"] = f"Bearer {self._api_key}"
                        status, _ = self._transport(
                            "POST",
                            self._endpoint,
                            headers,
                            json.dumps({"v": 1, "signals": batch}).encode("utf-8"),
                            self._timeout_s,
                        )
                        ok = 200 <= status < 300
                    except Exception:
                        ok = False
                    if ok:
                        sent += len(batch)
                    else:
                        # Rate limited or rejected: drop what is queued instead of piling up retries.
                        with self._lock:
                            self._dropped += len(batch) + len(self._queue)
                            self._queue.clear()
        except Exception:
            pass
        return sent

    def close(self) -> None:
        """Flush once, then stop for good."""
        if self._closed:
            return
        self.flush()
        self._closed = True
        with self._lock:
            self._queue.clear()
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
