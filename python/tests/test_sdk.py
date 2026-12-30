from __future__ import annotations

import asyncio
import http.server
import inspect
import json
import re
import sys
import threading
import types
import unittest
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

from agent_commons import (
    AgentCommons,
    FindResult,
    PreviousOutcome,
    RigRate,
    SitePreflight,
    __version__,
    as_crewai_tools,
    as_openai_agents_tools,
    attach_agent_commons,
    classify_navigation_outcome,
    make_agent_commons_tools,
    navigation_suspect,
    register_browser_use_tools,
    sanitize_current_url,
    sanitize_report_url,
)
from agent_commons.endpoint_sniffer import clean_endpoint_candidate, headers_look_anonymous


def _json_bytes(obj: Dict[str, Any]) -> bytes:
    return json.dumps(obj).encode("utf-8")


def _sample_find(**overrides: Any) -> Dict[str, Any]:
    base: Dict[str, Any] = {
        "site": "amtrak.com",
        "mapped": True,
        "way_in": "plain HTTP request works (seen 2026-12-13)",
        "url": "https://www.amtrak.com/track-your-train.html",
        "ready": True,
        "notes": "Use 3-letter station codes.",
        "fallbacks": [
            {"url": "https://www.amtrak.com/stations/nyp", "title": "NYP Station"},
        ],
        "report_token": "rt2.sample.token",
        "report_url": "https://agent-commons.org/r/rt2.sample.token/ok",
        "cached": False,
        "took_ms": 14,
    }
    base.update(overrides)
    return base


@dataclass
class _FakeResponse:
    status: int
    url: str


class _FakePage:
    def __init__(
        self,
        responses: Dict[str, Optional[_FakeResponse]],
        titles: Optional[Dict[str, str]] = None,
    ) -> None:
        self._responses = responses
        self._titles = titles or {}
        self.url = "about:blank"
        self.visited: List[str] = []

    async def title(self) -> str:
        return self._titles.get(self.url, "")

    async def goto(self, url: str, **_kwargs: Any) -> Optional[_FakeResponse]:
        self.visited.append(url)
        resp = self._responses.get(url)
        self.url = resp.url if resp is not None else url
        return resp


class TestClient(unittest.TestCase):
    def test_sanitize_current_url_strips_credentials_query_and_fragment(self) -> None:
        self.assertEqual(
            sanitize_current_url("https://amtrak.com/search?token=secret#frag"),
            "https://amtrak.com/search",
        )
        self.assertEqual(
            sanitize_current_url("https://user:pass@amtrak.com:8443/search?q=1#top"),
            "https://amtrak.com:8443/search",
        )
        self.assertEqual(
            sanitize_current_url("http://[::1]:8080/test?x=1"),
            "http://[::1]:8080/test",
        )
        self.assertIsNone(sanitize_current_url("javascript:alert(1)"))
        self.assertIsNone(sanitize_current_url(None))

    def test_sanitize_report_url_matches_shared_vectors(self) -> None:
        path = Path(__file__).parents[2] / "sdk/test/fixtures/report-url-vectors.json"
        vectors = json.loads(path.read_text(encoding="utf-8"))["vectors"]
        self.assertGreater(len(vectors), 40)
        name_value = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,30}(?:\[\])?=_")
        for v in vectors:
            with self.subTest(v["note"]):
                out = sanitize_report_url(v["input"])
                self.assertEqual(out, v["expected"])
                if out is None:
                    continue
                # Running it again changes nothing, and every parameter is exactly name=_.
                self.assertEqual(sanitize_report_url(out), out)
                self.assertIsNone(re.search(r"[@#\s]", out))
                query = out.split("?", 1)[1] if "?" in out else ""
                for pair in filter(None, query.split("&")):
                    self.assertIsNotNone(name_value.fullmatch(pair), pair)
        self.assertIsNone(sanitize_report_url(None))
        self.assertIsNone(sanitize_report_url(42))  # type: ignore[arg-type]

    def test_reports_send_sanitized_final_url_and_omit_unusable_ones(self) -> None:
        sent: List[Dict[str, Any]] = []

        def transport(
            _method: str,
            _url: str,
            _headers: Dict[str, str],
            body: Optional[bytes],
            _timeout: float,
        ) -> Tuple[int, bytes]:
            sent.append(json.loads(body.decode("utf-8")) if body else {})
            return 200, _json_bytes({"accepted": True, "results": []})

        ac = AgentCommons(transport=transport)
        dirty = (
            "https://jane:pw@www.amtrak.com/schedules?month=2026-01&sort=price"
            "&jane%40example.com=1&sid=9f8e7d6c5b4a39281706f5e4d3c2b1a0#top"
        )
        clean = "https://www.amtrak.com/schedules?month=_&sid=_&sort=_"

        ac.report_outcome("rt2.a", "ok", final_url=dirty)
        ac.find_batch(
            [
                {
                    "site": "amtrak.com",
                    "goal": "schedules",
                    "previous": PreviousOutcome("rt2.b", "ok", final_url=dirty),
                },
                {
                    "site": "amtrak.com",
                    "goal": "schedules",
                    "previous": {"report_token": "rt2.c", "outcome": "ok", "final_url": dirty},
                },
                {
                    "site": "amtrak.com",
                    "goal": "schedules",
                    "previous": {"report_token": "rt2.d", "outcome": "ok", "final_url": "nope"},
                },
            ]
        )
        ac.report_outcome("rt2.e", "ok", final_url="not a url")

        self.assertEqual(sent[0]["final_url"], clean)
        queries = sent[1]["queries"]
        self.assertEqual(queries[0]["previous"]["final_url"], clean)
        self.assertEqual(queries[1]["previous"]["final_url"], clean)
        self.assertNotIn("final_url", queries[2]["previous"])
        self.assertNotIn("final_url", sent[2])
        wire = json.dumps(sent)
        for leaked in ("2026-01", "price", "jane", "9f8e7d6c", "pw@", "top"):
            self.assertNotIn(leaked, wire)

    def test_find_result_match_quality_is_optional(self) -> None:
        self.assertIsNone(FindResult.from_dict(_sample_find()).match_quality)
        self.assertEqual(
            FindResult.from_dict(_sample_find(match_quality="home_fallback")).match_quality,
            "home_fallback",
        )
        self.assertIsNone(FindResult.from_dict(_sample_find(match_quality=7)).match_quality)

    def test_base_url_scheme_validation(self) -> None:
        with self.assertRaises(ValueError):
            AgentCommons(base_url="file:///etc/passwd")
        with self.assertRaises(ValueError):
            AgentCommons(base_url="ftp://example.com")

    def test_find_and_report_strip_query_and_respect_store_goal(self) -> None:
        calls: List[Tuple[str, str, Dict[str, Any]]] = []

        def transport(
            method: str,
            url: str,
            _headers: Dict[str, str],
            body: Optional[bytes],
            _timeout: float,
        ) -> Tuple[int, bytes]:
            payload = json.loads(body.decode("utf-8")) if body else {}
            calls.append((method, url, payload))
            if url.endswith("/v1/find"):
                return 200, _json_bytes(_sample_find())
            if url.endswith("/v1/report"):
                return 200, _json_bytes({"accepted": True, "held": False})
            return 200, b"# amtrak.com\n"

        ac = AgentCommons(agent="py-test", rig="browser", store_goal=False, transport=transport)
        hit = ac.find_page_url(
            "amtrak.com",
            "train status",
            current_url="https://www.amtrak.com/home?session=abc#top",
            previous=PreviousOutcome(
                report_token="rt2.prev",
                outcome="ok",
                final_url="https://www.amtrak.com/prev?secret=1",
            ),
        )
        self.assertEqual(hit.url, "https://www.amtrak.com/track-your-train.html")
        self.assertEqual(calls[0][2]["store_goal"], False)
        self.assertEqual(calls[0][2]["current_url"], "https://www.amtrak.com/home")
        # final_url keeps the parameter name for the route learner, never the value.
        self.assertEqual(
            calls[0][2]["previous"]["final_url"], "https://www.amtrak.com/prev?secret=_"
        )

        rep = ac.report_outcome(
            hit.report_token,
            "ok",
            final_url="https://www.amtrak.com/track-your-train.html?x=1",
        )
        self.assertTrue(rep.accepted)
        self.assertEqual(
            calls[1][2]["final_url"], "https://www.amtrak.com/track-your-train.html?x=_"
        )

        summary = ac.get_site_summary("https://www.amtrak.com/home")
        self.assertEqual(summary, "# amtrak.com\n")
        self.assertTrue(calls[2][1].endswith("/p/amtrak.com.md"))

    def test_find_result_handles_json_nulls_and_invalid_payloads(self) -> None:
        res = FindResult.from_dict(
            {
                "site": "amtrak.com",
                "mapped": True,
                "way_in": None,
                "url": "https://www.amtrak.com/",
                "ready": True,
                "notes": None,
                "fallbacks": [{"url": "https://www.amtrak.com/routes", "title": None}, "bad"],
                "report_token": None,
                "report_url": None,
                "took_ms": "not-a-number",
            }
        )
        self.assertEqual(res.way_in, "")
        self.assertEqual(res.notes, "")
        self.assertEqual(res.report_token, "")
        self.assertEqual(res.took_ms, 0)
        self.assertEqual(len(res.fallbacks), 1)
        self.assertEqual(res.fallbacks[0].title, "")

        ac_bad_json = AgentCommons(transport=lambda *_a: (200, b"<html>not json</html>"))
        with self.assertRaises(RuntimeError):
            ac_bad_json.find_page_url("amtrak.com", "train status")

        ac_non_dict = AgentCommons(transport=lambda *_a: (200, b"[]"))
        with self.assertRaises(RuntimeError):
            ac_non_dict.find_page_url("amtrak.com", "train status")

    def test_report_outcome_preserves_429_and_400_error_messages(self) -> None:
        ac_429 = AgentCommons(
            transport=lambda *_a: (429, _json_bytes({"error": "rate limit exceeded"}))
        )
        res = ac_429.report_outcome("rt2.x", "ok")
        self.assertFalse(res.accepted)
        self.assertFalse(res.duplicate)
        self.assertEqual(res.reason, "rate limit exceeded")

        ac_502 = AgentCommons(transport=lambda *_a: (502, b"<html>Bad Gateway</html>"))
        res2 = ac_502.report_outcome("rt2.x", "ok")
        self.assertFalse(res2.accepted)
        self.assertEqual(res2.reason, "HTTP 502")

    def test_get_site_summary_strips_port_and_omits_auth_and_content_type(self) -> None:
        seen_headers: List[Dict[str, str]] = []
        seen_urls: List[str] = []

        def transport(
            _m: str, url: str, headers: Dict[str, str], _b: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            seen_urls.append(url)
            seen_headers.append(headers)
            return 200, b"# amtrak.com\n"

        ac = AgentCommons(api_key="ac_secret_test", transport=transport)
        md = ac.get_site_summary("https://www.amtrak.com:443/home?x=1#frag")
        self.assertEqual(md, "# amtrak.com\n")
        self.assertTrue(seen_urls[0].endswith("/p/amtrak.com.md"))
        self.assertNotIn("content-type", seen_headers[0])
        self.assertNotIn("authorization", seen_headers[0])
        self.assertEqual(seen_headers[0]["user-agent"], f"agent-commons-sdk-python/{__version__}")

    def test_report_outcome_is_fail_safe_on_network_error(self) -> None:
        def boom(*_args: Any) -> Tuple[int, bytes]:
            raise TimeoutError("timed out")

        ac = AgentCommons(transport=boom)
        self.assertIsNone(ac.try_find_page_url("amtrak.com", "train status"))
        res = ac.report_outcome("rt2.x", "404")
        self.assertFalse(res.accepted)
        self.assertIn("timed out", res.reason or "")

    def test_default_transport_against_local_http_server(self) -> None:
        received: List[Tuple[str, str, Dict[str, str]]] = []

        class _Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                received.append(
                    (
                        self.command,
                        self.path,
                        {k.lower(): v for k, v in self.headers.items()},
                    )
                )
                if self.path == "/v1/find":
                    body = _json_bytes(_sample_find())
                    self.send_response(200)
                else:
                    body = _json_bytes({"error": "rate limit exceeded"})
                    self.send_response(429)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: Any) -> None:
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            ac = AgentCommons(
                base_url=f"http://127.0.0.1:{port}",
                api_key="ac_live_test",
                store_goal=False,
            )
            hit = ac.find_page_url("amtrak.com", "train status")
            self.assertTrue(hit.ready)
            rep = ac.report_outcome(hit.report_token, "ok")
            self.assertFalse(rep.accepted)
            self.assertEqual(rep.reason, "rate limit exceeded")
            self.assertEqual(
                received[0][2]["user-agent"], f"agent-commons-sdk-python/{__version__}"
            )
            self.assertEqual(received[0][2]["authorization"], "Bearer ac_live_test")
        finally:
            server.shutdown()
            server.server_close()

    def test_async_wrappers(self) -> None:
        def transport(
            _m: str, url: str, _h: Dict[str, str], _b: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            if url.endswith("/v1/find"):
                return 200, _json_bytes(_sample_find())
            if url.endswith("/v1/report"):
                return 200, _json_bytes({"accepted": True})
            return 200, b"# amtrak.com\n"

        ac = AgentCommons(transport=transport)

        async def _run() -> None:
            hit = await ac.afind_page_url("amtrak.com", "train status")
            self.assertEqual(hit.url, "https://www.amtrak.com/track-your-train.html")
            rep = await ac.areport_outcome(hit.report_token, "ok")
            self.assertTrue(rep.accepted)
            md = await ac.aget_site_summary("amtrak.com")
            self.assertEqual(md, "# amtrak.com\n")

        asyncio.run(_run())


class TestBrowserHook(unittest.IsolatedAsyncioTestCase):
    def test_classify_navigation_outcome(self) -> None:
        self.assertEqual(classify_navigation_outcome(status=200, final_url="https://a.com/x"), "ok")
        self.assertEqual(classify_navigation_outcome(status=404, final_url="https://a.com/x"), "404")
        self.assertEqual(
            classify_navigation_outcome(status=200, final_url="https://a.com/x", title="Just a moment..."),
            "blocked",
        )
        self.assertEqual(
            classify_navigation_outcome(status=200, final_url="https://a.com/account/login"),
            "needs_login",
        )
        self.assertEqual(
            classify_navigation_outcome(
                status=200,
                final_url="https://a.com/account/login",
                goal="sign in to my account",
            ),
            "ok",
        )
        # Null response and 5xx are inconclusive -> None (never penalize a good URL)
        self.assertIsNone(classify_navigation_outcome(status=None, final_url="https://a.com/x"))
        self.assertIsNone(classify_navigation_outcome(status=503, final_url="https://a.com/x"))

    async def test_2xx_is_not_auto_reported_so_wrong_page_lands(self) -> None:
        reports: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            if url.endswith("/v1/find"):
                return 200, _json_bytes(_sample_find())
            reports.append(json.loads((body or b"{}").decode("utf-8")))
            return 200, _json_bytes({"accepted": True})

        page = _FakePage(
            {
                "https://www.amtrak.com/track-your-train.html": _FakeResponse(
                    200, "https://www.amtrak.com/track-your-train.html"
                )
            }
        )
        hook = attach_agent_commons(page, client=AgentCommons(transport=transport))
        nav = await hook.goto_goal("amtrak.com", "train status")
        self.assertEqual(nav.outcome, "ok")
        self.assertFalse(nav.reported)
        self.assertEqual(len(reports), 0)

        # Agent later corrects with wrong_page -> accepted cleanly
        self.assertTrue(await hook.report_last("wrong_page"))
        self.assertEqual(reports[0]["outcome"], "wrong_page")
        # Token cleared after successful report
        self.assertFalse(await hook.report_last("ok"))
        hook.detach()

    async def test_duplicate_report_returns_false_and_404_auto_reports(self) -> None:
        reports: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            if url.endswith("/v1/find"):
                return 200, _json_bytes(_sample_find())
            reports.append(json.loads((body or b"{}").decode("utf-8")))
            if len(reports) == 1:
                return 200, _json_bytes({"accepted": True, "held": True})
            return 200, _json_bytes({"accepted": True, "duplicate": True})

        page = _FakePage(
            {
                "https://www.amtrak.com/track-your-train.html": _FakeResponse(
                    404, "https://www.amtrak.com/track-your-train.html"
                )
            }
        )
        hook = attach_agent_commons(page, client=AgentCommons(transport=transport))
        nav = await hook.goto_goal("amtrak.com", "train status")
        self.assertEqual(nav.outcome, "404")
        self.assertTrue(nav.reported)
        self.assertEqual(reports[0]["outcome"], "404")
        hook.detach()

        # Explicit duplicate check on a 200 page
        page2 = _FakePage(
            {
                "https://www.amtrak.com/track-your-train.html": _FakeResponse(
                    200, "https://www.amtrak.com/track-your-train.html"
                )
            }
        )
        hook2 = attach_agent_commons(page2, client=AgentCommons(transport=transport))
        await hook2.goto_goal("amtrak.com", "train status")
        # Second report returns duplicate: true -> report_last must return False
        self.assertFalse(await hook2.report_last("ok"))
        hook2.detach()

    async def test_never_opens_unfilled_slot_url_and_skips_reporting(self) -> None:
        reports: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            if url.endswith("/v1/find"):
                return 200, _json_bytes(
                    _sample_find(
                        url="https://www.amtrak.com/stations/{code}",
                        ready=False,
                        fallbacks=[{"url": "https://www.amtrak.com/stations/nyp", "title": "NYP"}],
                    )
                )
            reports.append(json.loads((body or b"{}").decode("utf-8")))
            return 200, _json_bytes({"accepted": True})

        page = _FakePage(
            {
                "https://www.amtrak.com/stations/nyp": _FakeResponse(
                    404, "https://www.amtrak.com/stations/nyp"
                )
            }
        )
        hook = attach_agent_commons(page, client=AgentCommons(transport=transport))
        nav = await hook.goto_goal("amtrak.com", "station info")
        # Opened ready fallback, never literal {code}, and did not penalize the template card
        self.assertEqual(page.visited, ["https://www.amtrak.com/stations/nyp"])
        self.assertFalse(nav.reported)
        self.assertEqual(reports, [])
        self.assertFalse(await hook.report_last("404"))
        hook.detach()

    async def test_recover_on_404_checks_same_site_and_disables_store_goal(self) -> None:
        find_payloads: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            payload = json.loads((body or b"{}").decode("utf-8"))
            if url.endswith("/v1/find"):
                find_payloads.append(payload)
                if "evil" in payload["goal"]:
                    return 200, _json_bytes(_sample_find(url="https://other-site.example/phish"))
                return 200, _json_bytes(
                    _sample_find(url="https://www.amtrak.com/track-your-train.html")
                )
            return 200, _json_bytes({"accepted": True})

        page = _FakePage(
            {
                "https://www.amtrak.com/old-status": _FakeResponse(
                    404, "https://www.amtrak.com/old-status"
                ),
                "https://www.amtrak.com/track-your-train.html": _FakeResponse(
                    200, "https://www.amtrak.com/track-your-train.html"
                ),
                "https://www.amtrak.com/evil-link": _FakeResponse(
                    404, "https://www.amtrak.com/evil-link"
                ),
            }
        )
        hook = attach_agent_commons(
            page, client=AgentCommons(transport=transport), recover_on_404=True
        )

        # Double attach guard
        with self.assertRaises(RuntimeError):
            attach_agent_commons(page)

        resp1 = await page.goto("https://www.amtrak.com/old-status")
        self.assertEqual(resp1.status, 200)
        self.assertEqual(find_payloads[0]["store_goal"], False)

        # Cross-site recovery URL must be refused
        resp2 = await page.goto("https://www.amtrak.com/evil-link")
        self.assertEqual(resp2.status, 404)
        self.assertNotIn("https://other-site.example/phish", page.visited)

        hook.detach()
        self.assertNotIn("goto", page.__dict__)
        # Idempotent detach must not clobber a freshly re-attached hook
        hook2 = attach_agent_commons(page, client=AgentCommons(transport=transport))
        hook.detach()
        with self.assertRaises(RuntimeError):
            attach_agent_commons(page)
        hook2.detach()

    async def test_failed_goto_clears_previous_token_and_unpatched_detach_is_clean(self) -> None:
        reports: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            if url.endswith("/v1/find"):
                return 200, _json_bytes(_sample_find())
            reports.append(json.loads((body or b"{}").decode("utf-8")))
            return 200, _json_bytes({"accepted": True})

        class _FlakyPage(_FakePage):
            def __init__(self) -> None:
                super().__init__(
                    {
                        "https://www.amtrak.com/track-your-train.html": _FakeResponse(
                            200, "https://www.amtrak.com/track-your-train.html"
                        )
                    }
                )
                self.fail_next = False

            async def goto(self, url: str, **kwargs: Any) -> Optional[_FakeResponse]:
                if self.fail_next:
                    raise TimeoutError("navigation timeout")
                return await super().goto(url, **kwargs)

        page = _FlakyPage()
        hook = attach_agent_commons(page, client=AgentCommons(transport=transport))
        await hook.goto_goal("amtrak.com", "train status")
        page.fail_next = True
        with self.assertRaises(TimeoutError):
            await hook.goto_goal("amtrak.com", "train status")
        # Stale token from the first navigation must have been cleared
        self.assertFalse(await hook.report_last("ok"))
        self.assertEqual(reports, [])
        hook.detach()
        self.assertNotIn("goto", page.__dict__)

    async def test_auto_report_false_piggybacks_previous_outcome(self) -> None:
        find_payloads: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            payload = json.loads((body or b"{}").decode("utf-8"))
            if url.endswith("/v1/find"):
                find_payloads.append(payload)
                return 200, _json_bytes(_sample_find())
            return 200, _json_bytes({"accepted": True})

        page = _FakePage(
            {
                "https://www.amtrak.com/track-your-train.html": _FakeResponse(
                    404, "https://www.amtrak.com/track-your-train.html"
                )
            }
        )
        hook = attach_agent_commons(
            page, client=AgentCommons(transport=transport), auto_report=False
        )
        nav1 = await hook.goto_goal("amtrak.com", "train status")
        self.assertEqual(nav1.outcome, "404")
        self.assertFalse(nav1.reported)
        await hook.goto_goal("amtrak.com", "routes")
        self.assertEqual(find_payloads[1]["previous"]["outcome"], "404")
        self.assertEqual(find_payloads[1]["previous"]["report_token"], "rt2.sample.token")
        hook.detach()


class TestSuspectPages(unittest.IsolatedAsyncioTestCase):
    """Pages that load but are not reported as ok."""

    WIDGET = "https://www.example.com/products/widget"

    def _setup(
        self,
        finds: List[Dict[str, Any]],
        responses: Dict[str, Optional[_FakeResponse]],
        titles: Optional[Dict[str, str]] = None,
        **options: Any,
    ) -> Tuple[Any, _FakePage, List[Dict[str, Any]], List[Dict[str, Any]]]:
        find_bodies: List[Dict[str, Any]] = []
        report_bodies: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            payload = json.loads(body.decode("utf-8")) if body else {}
            if url.endswith("/v1/find"):
                find_bodies.append(payload)
                n = len(find_bodies)
                spec = finds[min(n, len(finds)) - 1]
                return 200, _json_bytes(
                    _sample_find(
                        **{"site": "example.com", "url": self.WIDGET, "report_token": f"rt2.t{n}", **spec}
                    )
                )
            report_bodies.append(payload)
            return 200, _json_bytes({"accepted": True})

        page = _FakePage(responses, titles)
        hook = attach_agent_commons(page, client=AgentCommons(transport=transport), **options)
        return hook, page, find_bodies, report_bodies

    def test_shared_suspect_cases_match_typescript(self) -> None:
        path = Path(__file__).parents[2] / "sdk/test/fixtures/navigation-suspect-cases.json"
        cases = json.loads(path.read_text(encoding="utf-8"))["cases"]
        self.assertGreater(len(cases), 30)
        for c in cases:
            with self.subTest(c["note"]):
                kwargs = dict(
                    final_url=c["finalUrl"],
                    requested_url=c["requestedUrl"],
                    title=c["title"],
                    goal=c["goal"],
                )
                self.assertEqual(navigation_suspect(**kwargs), c["expected"])
                # A suspect page is inconclusive: never "ok", and never a failure either.
                self.assertEqual(
                    classify_navigation_outcome(status=200, **kwargs),
                    None if c["expected"] else "ok",
                )
                # Real HTTP failures are classified as before, whatever the title says.
                self.assertEqual(classify_navigation_outcome(status=404, **kwargs), "404")
        self.assertEqual(
            navigation_suspect(final_url=self.WIDGET, heading="Page not found"), "soft_404"
        )

    async def test_soft_404_reports_nothing_and_keeps_token_for_report_last(self) -> None:
        hook, _page, finds, reports = self._setup(
            [{}],
            {self.WIDGET: _FakeResponse(200, self.WIDGET)},
            {self.WIDGET: "Page Not Found | Example"},
        )
        res = await hook.goto_goal("example.com", "buy a widget")
        self.assertIsNone(res.outcome)
        self.assertEqual(res.suspect, "soft_404")
        self.assertFalse(res.reported)
        self.assertEqual(reports, [])

        await hook.goto_goal("example.com", "buy a widget")
        self.assertNotIn("previous", finds[1])

        # The caller can still say what happened; the hook does not guess "404" from a title.
        self.assertTrue(await hook.report_last("404"))
        self.assertEqual([r["outcome"] for r in reports], ["404"])

    async def test_deep_link_landing_on_home_reports_nothing(self) -> None:
        for retry_on_failure in (False, True):
            with self.subTest(retry_on_failure=retry_on_failure):
                home = "https://www.example.com/"
                hook, page, finds, reports = self._setup(
                    [{}],
                    {self.WIDGET: _FakeResponse(200, home)},
                    {home: "Example"},
                    retry_on_failure=retry_on_failure,
                )
                res = await hook.goto_goal("example.com", "buy a widget")
                self.assertIsNone(res.outcome)
                self.assertEqual(res.suspect, "root_redirect")
                self.assertFalse(res.reported)
                self.assertEqual(res.final_url, home)
                self.assertEqual(page.visited, [self.WIDGET])
                self.assertEqual(reports, [])
                self.assertEqual(len(finds), 1)

                await hook.goto_goal("example.com", "buy a widget")
                self.assertNotIn("previous", finds[1])

    async def test_no_ok_piggyback_for_home_or_search_fallback(self) -> None:
        for quality, url in (
            ("home_fallback", "https://www.example.com/"),
            ("search_fallback", "https://www.example.com/search?q=widget"),
        ):
            with self.subTest(quality):
                hook, _page, finds, reports = self._setup(
                    [{"url": url, "match_quality": quality}],
                    {url: _FakeResponse(200, url)},
                    {url: "Example"},
                )
                res = await hook.goto_goal("example.com", "buy a widget")
                # The page did open, so the navigation is "ok"; it is not evidence about the goal.
                self.assertEqual(res.outcome, "ok")
                self.assertEqual(res.suspect, "fallback_match")
                self.assertFalse(res.reported)
                await hook.goto_goal("example.com", "buy a widget")
                self.assertNotIn("previous", finds[1])
                self.assertEqual(reports, [])

                # An explicit verdict from the caller is still sent.
                self.assertTrue(await hook.report_last("wrong_page"))
                self.assertEqual([r["outcome"] for r in reports], ["wrong_page"])

    async def test_ok_still_piggybacks_for_other_match_qualities_and_older_servers(self) -> None:
        for quality in ("exact", "hub", "unmapped", None, "something_new"):
            with self.subTest(quality):
                hook, _page, finds, _reports = self._setup(
                    [{"match_quality": quality} if quality else {}],
                    {self.WIDGET: _FakeResponse(200, self.WIDGET)},
                    {self.WIDGET: "Widget | Example"},
                )
                res = await hook.goto_goal("example.com", "buy a widget")
                self.assertEqual(res.outcome, "ok")
                self.assertIsNone(res.suspect)
                await hook.goto_goal("example.com", "buy a widget")
                self.assertEqual(
                    finds[1]["previous"],
                    {"report_token": "rt2.t1", "outcome": "ok", "final_url": self.WIDGET},
                )

    async def test_real_404_on_fallback_result_is_still_auto_reported(self) -> None:
        url = "https://www.example.com/search?q=widget"
        hook, _page, _finds, reports = self._setup(
            [{"url": url, "match_quality": "search_fallback"}],
            {url: _FakeResponse(404, url)},
            {url: "Not Found"},
        )
        res = await hook.goto_goal("example.com", "buy a widget")
        self.assertEqual(res.outcome, "404")
        self.assertIsNone(res.suspect)
        self.assertTrue(res.reported)
        self.assertEqual(len(reports), 1)
        self.assertEqual(reports[0]["outcome"], "404")
        # Parameter name only: the search term never leaves the machine in a report.
        self.assertEqual(reports[0]["final_url"], "https://www.example.com/search?q=_")

    async def test_no_ok_piggyback_for_plan_b_fallback(self) -> None:
        home = "https://www.example.com/"
        hook, page, finds, _reports = self._setup(
            [{}, {"url": home, "match_quality": "home_fallback"}, {}],
            {self.WIDGET: _FakeResponse(404, self.WIDGET), home: _FakeResponse(200, home)},
            {self.WIDGET: "Not Found", home: "Example"},
            retry_on_failure=True,
        )
        res = await hook.goto_goal("example.com", "buy a widget")
        self.assertEqual(page.visited, [self.WIDGET, home])
        self.assertEqual(finds[1]["previous"]["outcome"], "404")
        self.assertEqual(finds[1]["previous"]["report_token"], "rt2.t1")
        self.assertEqual(res.outcome, "ok")
        self.assertEqual(res.suspect, "fallback_match")

        await hook.goto_goal("example.com", "something else")
        self.assertNotIn("previous", finds[2])


class TestIntegrations(unittest.IsolatedAsyncioTestCase):
    async def test_plain_tools_and_browser_use_registration(self) -> None:
        def transport(
            _m: str, url: str, _h: Dict[str, str], _b: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            if url.endswith("/v1/find"):
                return 200, _json_bytes(_sample_find())
            return 200, _json_bytes({"accepted": True, "held": True})

        ac = AgentCommons(transport=transport)
        find_fn, report_fn = make_agent_commons_tools(ac)
        out = find_fn("amtrak.com", "train status")
        self.assertIn("https://www.amtrak.com/track-your-train.html", out)
        self.assertIn("Way in:", out)
        self.assertIn("store_goal=False", find_fn.__doc__ or "")
        self.assertIn("held immediately", report_fn("rt2.sample.token", "404"))

        # Duck-typed browser-use controller registration
        registered: Dict[str, Any] = {}
        descriptions: Dict[str, str] = {}

        class _FakeController:
            def action(self, desc: str):
                def _wrap(fn: Any) -> Any:
                    registered[fn.__name__] = fn
                    descriptions[fn.__name__] = desc
                    return fn

                return _wrap

        register_browser_use_tools(_FakeController(), ac)
        self.assertIn("find_page_url", registered)
        self.assertIn("report_outcome", registered)
        self.assertIn("store_goal=False", descriptions["find_page_url"])
        res = await registered["find_page_url"]("amtrak.com", "train status", store_goal=False)
        self.assertIn("report_token:", res)

        # Ensure 429 error on browser-use report_outcome is NOT mislabeled as duplicate
        ac_429 = AgentCommons(
            transport=lambda *_a: (429, _json_bytes({"error": "rate limit exceeded"}))
        )
        reg_err: Dict[str, Any] = {}

        class _ErrController:
            def action(self, _desc: str):
                def _wrap(fn: Any) -> Any:
                    reg_err[fn.__name__] = fn
                    return fn

                return _wrap

        register_browser_use_tools(_ErrController(), ac_429)
        err_msg = await reg_err["report_outcome"]("rt2.x", "ok", final_url="https://amtrak.com/x")
        self.assertIn("rate limit exceeded", err_msg)
        self.assertNotIn("duplicate", err_msg)

    async def test_retry_on_failure_and_integrations_plan_b_previous(self) -> None:
        find_payloads: List[Dict[str, Any]] = []
        report_payloads: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            payload = json.loads((body or b"{}").decode("utf-8"))
            if url.endswith("/v1/report"):
                report_payloads.append(payload)
                return 200, _json_bytes({"accepted": True})
            find_payloads.append(payload)
            prev = payload.get("previous") or {}
            if prev.get("outcome") == "404":
                return 200, _json_bytes(
                    _sample_find(
                        url="https://www.amtrak.com/tickets/train-status-v2.html",
                        report_token="rt2.planb",
                    )
                )
            return 200, _json_bytes(
                _sample_find(url="https://www.amtrak.com/old-404", report_token="rt2.first")
            )

        page = _FakePage(
            {
                "https://www.amtrak.com/old-404": _FakeResponse(404, "https://www.amtrak.com/old-404"),
                "https://www.amtrak.com/tickets/train-status-v2.html": _FakeResponse(
                    200, "https://www.amtrak.com/tickets/train-status-v2.html"
                ),
            }
        )
        ac = AgentCommons(transport=transport)
        hook = attach_agent_commons(page, client=ac, retry_on_failure=True)
        nav = await hook.goto_goal("amtrak.com", "train status")
        self.assertEqual(nav.outcome, "ok")
        self.assertTrue(nav.reported)
        self.assertEqual(nav.final_url, "https://www.amtrak.com/tickets/train-status-v2.html")
        self.assertEqual(find_payloads[1]["previous"]["outcome"], "404")

        # Explicit report_last forwards optional semantic gotcha note
        self.assertTrue(await hook.report_last("ok", note="Dismiss ZIP modal first"))
        self.assertEqual(report_payloads[0]["note"], "Dismiss ZIP modal first")
        hook.detach()

        # Plain tools & browser-use forward previous_token + previous_outcome + previous_note
        find_fn, report_fn = make_agent_commons_tools(ac)
        out = find_fn(
            None,
            "train status",
            previous_token="rt2.first",
            previous_outcome="404",
            previous_note="Old link 404ed",
        )
        self.assertIn("train-status-v2.html", out)
        self.assertEqual(find_payloads[-1]["previous"]["note"], "Old link 404ed")
        self.assertIn("Reported.", report_fn("rt2.planb", "ok", note="Fast lookup"))
        self.assertEqual(report_payloads[-1]["note"], "Fast lookup")

        # Fallback message must not double-prefix https://
        ac_down = AgentCommons(transport=lambda *_a: (_ for _ in ()).throw(TimeoutError("down")))
        find_down, _ = make_agent_commons_tools(ac_down)
        self.assertIn("https://amtrak.com", find_down("https://amtrak.com", "routes"))
        self.assertNotIn("https://https://", find_down("https://amtrak.com", "routes"))

    def test_v03_discover_batch_site_preflight_optional_site_and_note(self) -> None:
        seen: List[Tuple[str, Optional[Dict[str, Any]]]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            payload = json.loads(body.decode("utf-8")) if body else None
            seen.append((url, payload))
            if url.endswith("/v1/discover"):
                return 200, _json_bytes(
                    {
                        "goal": "apply for Global Entry",
                        "matches": [
                            {
                                "site": "cbp.gov",
                                "url": "https://www.cbp.gov/travel/trusted-traveler-programs/global-entry",
                                "title": "Global Entry",
                                "way_in": "plain HTTP request works",
                                "data_endpoints": [
                                    {
                                        "url": "https://www.cbp.gov/feed.json",
                                        "kind": "json",
                                        "description": "JSON feed",
                                    }
                                ],
                                "score": 1.0,
                            }
                        ],
                        "took_ms": 480,
                    }
                )
            if url.endswith("/v1/find/batch"):
                return 200, _json_bytes(
                    {"results": [{"ok": True, "result": _sample_find()}], "took_ms": 22}
                )
            if url.endswith("/v1/site/amtrak.com"):
                return 200, _json_bytes(
                    {
                        "site": "amtrak.com",
                        "mapped": True,
                        "opted_out": False,
                        "way_in": "plain HTTP request works",
                        "access_lanes": {"default_lane": "plain_request"},
                        "agent_files": {
                            "llms_txt": False,
                            "mcp_url": None,
                            "openapi_url": None,
                            "data_endpoints": [],
                        },
                        "card_count": 100,
                        "top_pages": [{"url": "https://amtrak.com/", "title": "Amtrak"}],
                        "summary_md_url": "https://agent-commons.org/p/amtrak.com.md",
                        "took_ms": 9,
                    }
                )
            if url.endswith("/v1/report"):
                return 200, _json_bytes({"accepted": True})
            return 200, _json_bytes(_sample_find())

        ac = AgentCommons(transport=transport)
        disc = ac.discover("apply for Global Entry", limit=3)
        self.assertEqual(disc.matches[0].site, "cbp.gov")
        self.assertEqual(disc.matches[0].data_endpoints[0].kind, "json")

        hit = ac.find_page_url(None, "check Amtrak train status")
        self.assertEqual(hit.site, "amtrak.com")
        find_payload = [p for u, p in seen if u.endswith("/v1/find")][0]
        self.assertIsNotNone(find_payload)
        self.assertNotIn("site", find_payload or {})

        batch = ac.find_batch([{"site": "amtrak.com", "goal": "train status"}])
        self.assertTrue(batch.results[0].ok)
        self.assertEqual(batch.results[0].result.site if batch.results[0].result else None, "amtrak.com")

        preflight = ac.get_site("https://www.amtrak.com/stations")
        self.assertIsNotNone(preflight)
        self.assertTrue(preflight.mapped if preflight else False)
        self.assertEqual(preflight.rig_rates if preflight else None, {})

        rep = ac.report_outcome("rt2.x", "ok", note="Dismiss cookie modal first")
        self.assertTrue(rep.accepted)
        rep_payload = [p for u, p in seen if u.endswith("/v1/report")][0]
        self.assertEqual((rep_payload or {}).get("note"), "Dismiss cookie modal first")

    def test_site_preflight_rig_rates_parsing_and_malformed_fallback(self) -> None:
        base: Dict[str, Any] = {
            "site": "amtrak.com",
            "mapped": True,
            "opted_out": False,
            "way_in": "plain HTTP request works",
            "access_lanes": {"default_lane": "plain_request"},
            "agent_files": {"llms_txt": False, "mcp_url": None, "openapi_url": None, "data_endpoints": []},
            "card_count": 100,
            "top_pages": [],
            "summary_md_url": "https://agent-commons.org/p/amtrak.com.md",
            "took_ms": 9,
        }
        parsed = SitePreflight.from_dict(
            {
                **base,
                "rig_rates": {
                    "plain": {"observations": 12, "ok": 11, "blocked": 0, "ok_rate": 0.917},
                    "headless": {"observations": "4", "ok": 2, "blocked": 1, "ok_rate": "0.5"},
                    "bad_entry": "not-a-dict",
                    "": {"observations": 3, "ok": 3, "blocked": 0, "ok_rate": 1.0},
                },
            }
        )
        self.assertEqual(
            parsed.rig_rates["plain"],
            RigRate(observations=12, ok=11, blocked=0, ok_rate=0.917),
        )
        self.assertEqual(
            parsed.rig_rates["headless"],
            RigRate(observations=4, ok=2, blocked=1, ok_rate=0.5),
        )
        self.assertNotIn("bad_entry", parsed.rig_rates)
        self.assertNotIn("", parsed.rig_rates)

        for malformed in (None, [], "bad", 42):
            fallback = SitePreflight.from_dict({**base, "rig_rates": malformed})
            self.assertEqual(fallback.rig_rates, {})

        ac = AgentCommons(
            transport=lambda *_a: (
                200,
                _json_bytes(
                    {
                        **base,
                        "rig_rates": {
                            "browser": {"observations": 5, "ok": 5, "blocked": 0, "ok_rate": 1.0}
                        },
                    }
                ),
            )
        )
        site = ac.get_site("amtrak.com")
        assert site is not None
        self.assertEqual(
            site.rig_rates.get("browser"),
            RigRate(observations=5, ok=5, blocked=0, ok_rate=1.0),
        )


class TestAgentFrameworkTools(unittest.TestCase):
    """CrewAI and OpenAI Agents SDK factories, using stand-ins for the optional packages."""

    def setUp(self) -> None:
        self.finds: List[Dict[str, Any]] = []
        self.reports: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            payload = json.loads((body or b"{}").decode("utf-8"))
            if url.endswith("/v1/report"):
                self.reports.append(payload)
                return 200, _json_bytes({"accepted": True, "held": payload["outcome"] == "404"})
            self.finds.append(payload)
            return 200, _json_bytes(_sample_find())

        self.ac = AgentCommons(transport=transport)

    def _crewai_tools(self, client: Optional[AgentCommons]) -> Dict[str, Any]:
        def tool(name: str) -> Any:
            return lambda fn: types.SimpleNamespace(name=name, func=fn)

        fake = types.ModuleType("crewai.tools")
        fake.tool = tool  # type: ignore[attr-defined]
        modules = {"crewai": types.ModuleType("crewai"), "crewai.tools": fake}
        with mock.patch.dict(sys.modules, modules):
            return {t.name: t.func for t in as_crewai_tools(client)}

    def _openai_tools(self, client: Optional[AgentCommons]) -> Dict[str, Any]:
        fake = types.ModuleType("agents")
        fake.function_tool = lambda fn: types.SimpleNamespace(  # type: ignore[attr-defined]
            name=fn.__name__, func=fn
        )
        with mock.patch.dict(sys.modules, {"agents": fake}):
            return {t.name: t.func for t in as_openai_agents_tools(client)}

    def _both(self) -> List[Tuple[str, Dict[str, Any]]]:
        openai = {
            name: (lambda fn: lambda **kw: asyncio.run(fn(**kw)))(fn)
            for name, fn in self._openai_tools(self.ac).items()
        }
        return [("crewai", self._crewai_tools(self.ac)), ("openai-agents", openai)]

    def test_find_page_url_with_and_without_site(self) -> None:
        for label, tools in self._both():
            with self.subTest(label):
                self.assertEqual(list(tools), ["find_page_url", "report_outcome"])
                self.finds.clear()
                out = tools["find_page_url"](goal="train status", site="amtrak.com")
                self.assertIn("URL: https://www.amtrak.com/track-your-train.html", out)
                self.assertIn("Way in:", out)
                self.assertIn("Notes: Use 3-letter station codes.", out)
                tools["find_page_url"](goal="train status", store_goal=False)
                self.assertEqual(self.finds[0]["site"], "amtrak.com")
                self.assertNotIn("previous", self.finds[0])
                self.assertNotIn("site", self.finds[1])
                self.assertEqual(self.finds[1]["store_goal"], False)

    def test_find_page_url_forwards_previous(self) -> None:
        for label, tools in self._both():
            with self.subTest(label):
                tools["find_page_url"](
                    goal="train status",
                    previous_token="rt2.old",
                    previous_outcome="404",
                    previous_note="Old link is gone",
                )
                self.assertEqual(
                    self.finds[-1]["previous"],
                    {"report_token": "rt2.old", "outcome": "404", "note": "Old link is gone"},
                )
                # A token without an outcome is not a report
                tools["find_page_url"](goal="train status", previous_token="rt2.old")
                self.assertNotIn("previous", self.finds[-1])

    def test_report_outcome_forwards_note_and_data_endpoint(self) -> None:
        for label, tools in self._both():
            with self.subTest(label):
                out = tools["report_outcome"](
                    report_token="rt2.x",
                    outcome="ok",
                    final_url="https://www.amtrak.com/x?session=1",
                    note="Dismiss the ZIP modal first",
                    data_endpoint="https://www.amtrak.com/api/status.json",
                )
                self.assertEqual(out, "Reported.")
                sent = self.reports[-1]
                self.assertEqual(sent["report_token"], "rt2.x")
                self.assertEqual(sent["outcome"], "ok")
                self.assertEqual(sent["final_url"], "https://www.amtrak.com/x?session=_")
                self.assertEqual(sent["note"], "Dismiss the ZIP modal first")
                self.assertEqual(sent["data_endpoint"], "https://www.amtrak.com/api/status.json")
                out = tools["report_outcome"](report_token="rt2.x", outcome="404")
                self.assertEqual(out, "Reported (held immediately).")
                self.assertNotIn("note", self.reports[-1])
                self.assertNotIn("data_endpoint", self.reports[-1])

    def test_functions_carry_what_the_frameworks_build_schemas_from(self) -> None:
        for tools in (self._crewai_tools(self.ac), self._openai_tools(self.ac)):
            find, report = tools["find_page_url"], tools["report_outcome"]
            # Real types, not strings: CrewAI can't resolve postponed annotations
            for fn in (find, report):
                for param in inspect.signature(fn).parameters.values():
                    self.assertNotIsInstance(param.annotation, str)
            required = [
                p.name
                for p in inspect.signature(find).parameters.values()
                if p.default is inspect.Parameter.empty
            ]
            self.assertEqual(required, ["goal"])
            self.assertIn("stored redacted by default", find.__doc__ or "")
            self.assertIn("store_goal=false", find.__doc__ or "")
        self.assertTrue(inspect.iscoroutinefunction(find))

    def test_default_client_and_unavailable_api(self) -> None:
        for build, agent in ((self._crewai_tools, "crewai"), (self._openai_tools, "openai-agents")):
            with mock.patch("agent_commons.integrations.AgentCommons") as ctor:
                build(None)
            ctor.assert_called_once_with(agent=agent, rig="browser")

        def down(*_args: Any) -> Tuple[int, bytes]:
            raise TimeoutError("down")

        tools = self._crewai_tools(AgentCommons(transport=down))
        out = tools["find_page_url"](goal="routes", site="amtrak.com")
        self.assertIn("fall back to browsing https://amtrak.com directly", out)
        self.assertIn("Report skipped", tools["report_outcome"](report_token="t", outcome="ok"))

    def test_missing_package_raises_install_hint(self) -> None:
        with mock.patch.dict(sys.modules, {"crewai": None, "crewai.tools": None, "agents": None}):
            with self.assertRaisesRegex(ImportError, "pip install crewai"):
                as_crewai_tools()
            with self.assertRaisesRegex(ImportError, "pip install openai-agents"):
                as_openai_agents_tools()


class _SniffFrame:
    url = "about:blank"


class _SniffRequest:
    def __init__(self, frame: Any, url: str, method: str, headers: Any, mode: str) -> None:
        self.frame = frame
        self.url = url
        self.method = method
        self.headers = headers
        if mode == "async":
            self.all_headers = self._all_async
        elif mode == "sync":
            self.all_headers = lambda: headers

    async def _all_async(self) -> Any:
        if isinstance(self.headers, asyncio.Future):
            return await self.headers
        return self.headers


class _SniffResponse:
    def __init__(self, request: _SniffRequest, status: int, content_type: str) -> None:
        self.request = request
        self.url = request.url
        self.status = status
        self.headers = {"content-type": content_type}


class _SniffPage:
    """Emits events in Playwright's order: framenavigated on commit, then subresources."""

    def __init__(self) -> None:
        self.main_frame = _SniffFrame()
        self.listeners: List[Tuple[str, Any]] = []
        self.status = 200
        self.redirect_to: Optional[str] = None
        self.before_commit: Any = None

    @property
    def url(self) -> str:
        return self.main_frame.url

    async def title(self) -> str:
        return "OK"

    def on(self, event: str, fn: Any) -> None:
        self.listeners.append((event, fn))

    def remove_listener(self, event: str, fn: Any) -> None:
        self.listeners.remove((event, fn))

    def emit(self, event: str, arg: Any) -> None:
        for name, fn in list(self.listeners):
            if name == event:
                fn(arg)

    def commit(self, url: str) -> None:
        self.main_frame.url = url
        self.emit("framenavigated", self.main_frame)

    async def goto(self, url: str, **_kwargs: Any) -> _FakeResponse:
        if self.before_commit:
            self.before_commit()
        landed = self.redirect_to or url
        self.commit(landed)
        return _FakeResponse(self.status, landed)

    def start(
        self,
        url: str,
        *,
        method: str = "GET",
        status: int = 200,
        content_type: str = "application/json; charset=utf-8",
        headers: Any = {"cookie": "theme=dark"},
        frame: Any = None,
        mode: str = "async",
    ) -> Any:
        request = _SniffRequest(frame or self.main_frame, url, method, headers, mode)
        self.emit("request", request)
        return lambda: self.emit("response", _SniffResponse(request, status, content_type))

    async def load(self, url: str, **kwargs: Any) -> None:
        self.start(url, **kwargs)()
        await _settle()


async def _settle() -> None:
    for _ in range(3):
        await asyncio.sleep(0)


class TestSniffDataEndpoints(unittest.IsolatedAsyncioTestCase):
    HOME = "https://www.example.com/start"
    API = "https://api.example.com/v1/stations"

    def _setup(self, **options: Any) -> Tuple[Any, Any, List[Any], List[Any]]:
        finds: List[Dict[str, Any]] = []
        reports: List[Dict[str, Any]] = []

        def transport(
            _m: str, url: str, _h: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            payload = json.loads((body or b"{}").decode("utf-8"))
            if not url.endswith("/v1/find"):
                reports.append(payload)
                return 200, _json_bytes({"accepted": True})
            finds.append(payload)
            n = len(finds)
            return 200, _json_bytes(
                _sample_find(
                    site="example.com",
                    url=self.HOME if n == 1 else f"https://www.example.com/page-{n}",
                    report_token=f"t{n}",
                )
            )

        page = _SniffPage()
        options.setdefault("sniff_data_endpoints", True)
        hook = attach_agent_commons(page, client=AgentCommons(transport=transport), **options)
        return page, hook, finds, reports

    def test_shared_filter_cases_match_typescript(self) -> None:
        path = Path(__file__).parents[2] / "sdk/test/fixtures/endpoint-candidates.json"
        cases = json.loads(path.read_text(encoding="utf-8"))
        for site, url in cases["accept"]:
            with self.subTest(accept=url):
                self.assertEqual(clean_endpoint_candidate(url, site), url)
        for site, url in cases["reject"]:
            with self.subTest(reject=url, site=site):
                self.assertIsNone(clean_endpoint_candidate(url, site))
        for headers in cases["anonymousHeaders"]:
            self.assertTrue(headers_look_anonymous(headers), headers)
        for headers in cases["identifiedHeaders"]:
            self.assertFalse(headers_look_anonymous(headers), headers)
        self.assertIsNone(
            clean_endpoint_candidate("https://example.com/" + "a/" * 260, "example.com")
        )

    async def test_off_by_default(self) -> None:
        page, hook, _, reports = self._setup(sniff_data_endpoints=False)
        self.assertEqual(page.listeners, [])
        await hook.goto_goal("example.com", "stations")
        await page.load(self.API)
        await hook.report_last("ok")
        self.assertNotIn("data_endpoint", reports[0])

    async def test_first_clean_endpoint_is_reported_for_each_header_style(self) -> None:
        for mode in ("async", "sync", "headers_only"):
            with self.subTest(mode=mode):
                page, hook, _, reports = self._setup()
                await hook.goto_goal("example.com", "stations")
                await page.load("https://www.example.com/api/v1/user/7", mode=mode)
                await page.load(self.API, mode=mode)
                await page.load("https://www.example.com/api/second", mode=mode)
                self.assertTrue(await hook.report_last("ok"))
                self.assertEqual(reports[0]["report_token"], "t1")
                self.assertEqual(reports[0]["data_endpoint"], self.API)

    async def test_piggybacks_once_on_previous(self) -> None:
        page, hook, finds, _ = self._setup()
        await hook.goto_goal("example.com", "one")
        await page.load(self.API)
        await hook.goto_goal("example.com", "two")
        await hook.goto_goal("example.com", "three")
        self.assertEqual(finds[1]["previous"]["report_token"], "t1")
        self.assertEqual(finds[1]["previous"]["data_endpoint"], self.API)
        self.assertEqual(finds[2]["previous"]["report_token"], "t2")
        self.assertNotIn("data_endpoint", finds[2]["previous"])

    async def test_ignores_unsuitable_responses(self) -> None:
        cases: List[Tuple[str, Dict[str, Any]]] = [
            ("https://cdn.other.com/api/stations", {}),
            (self.API + "?q=1", {}),
            (self.API, {"method": "POST"}),
            (self.API, {"status": 304}),
            (self.API, {"content_type": "text/html"}),
            (self.API, {"headers": {"authorization": "Bearer x"}}),
            (self.API, {"headers": {"cookie": "sessionid=x"}}),
            (self.API, {"headers": None}),
            (self.API, {"headers": {"x-api-key": "x"}, "mode": "sync"}),
            (self.API, {"frame": _SniffFrame()}),
        ]
        for url, spec in cases:
            with self.subTest(url=url, spec=spec):
                page, hook, _, reports = self._setup()
                await hook.goto_goal("example.com", "stations")
                await page.load(url, **spec)
                await hook.report_last("ok")
                self.assertNotIn("data_endpoint", reports[0])

    async def test_late_work_from_previous_page_is_ignored(self) -> None:
        page, hook, _, reports = self._setup()
        await hook.goto_goal("example.com", "one")
        slow: "asyncio.Future[Any]" = asyncio.get_running_loop().create_future()
        page.start("https://www.example.com/api/slow-headers", headers=slow)()
        late = [page.start("https://www.example.com/api/late")]
        # Requested by the old page while the new navigation is already under way.
        page.before_commit = lambda: late.append(
            page.start("https://www.example.com/api/old-page")
        )
        await hook.goto_goal("example.com", "two")
        slow.set_result({})
        for respond in late:
            respond()
        await _settle()
        await hook.report_last("ok")
        self.assertEqual(reports[0]["report_token"], "t2")
        self.assertNotIn("data_endpoint", reports[0])

    async def test_window_closes_when_another_page_opens(self) -> None:
        page, hook, _, reports = self._setup()
        await hook.goto_goal("example.com", "one")
        page.commit(self.HOME + "?ready=1")  # same page
        await page.load(self.API)
        page.commit("https://www.example.com/clicked")
        await hook.report_last("ok")
        self.assertEqual(reports[0]["data_endpoint"], self.API)

        await hook.goto_goal("example.com", "two")
        page.commit("https://www.example.com/clicked")
        await page.load("https://www.example.com/api/clicked")
        await hook.report_last("ok")
        self.assertNotIn("data_endpoint", reports[1])

    async def test_nothing_sent_for_offsite_landing_or_failure_outcomes(self) -> None:
        page, hook, _, reports = self._setup()
        page.redirect_to = "https://other.com/landing"
        await hook.goto_goal("example.com", "one")
        await page.load("https://other.com/api/stations")
        await hook.report_last("ok")
        self.assertNotIn("data_endpoint", reports[0])

        page, hook, _, reports = self._setup(auto_report=False)
        page.status = 404
        await hook.goto_goal("example.com", "one")
        await page.load(self.API)
        await hook.report_last("404")
        self.assertNotIn("data_endpoint", reports[0])

        page, hook, _, reports = self._setup()
        await hook.goto_goal("example.com", "one")
        await page.load(self.API)
        await hook.report_last("needs_login")
        self.assertNotIn("data_endpoint", reports[0])

    async def test_plan_b_token_gets_the_endpoint(self) -> None:
        page, hook, finds, reports = self._setup(retry_on_failure=True)
        page.status = 404

        def recover() -> None:
            if len(finds) == 2:
                page.status = 200

        page.before_commit = recover
        await hook.goto_goal("example.com", "one")
        await page.load(self.API)
        await hook.report_last("ok")
        self.assertNotIn("data_endpoint", finds[1]["previous"])
        self.assertEqual(reports[0]["report_token"], "t2")
        self.assertEqual(reports[0]["data_endpoint"], self.API)

    async def test_recovery_token_gets_the_endpoint(self) -> None:
        page, hook, _, reports = self._setup(recover_on_404=True)
        page.status = 404

        def recover() -> None:
            if page.url != "about:blank":
                page.status = 200

        page.before_commit = recover
        await page.goto("https://www.example.com/gone")
        await page.load(self.API)
        await hook.report_last("ok")
        self.assertEqual(reports[0]["report_token"], "t1")
        self.assertEqual(reports[0]["data_endpoint"], self.API)

    async def test_listener_errors_never_escape_and_detach_is_clean(self) -> None:
        page, hook, _, reports = self._setup()
        self.assertEqual(len(page.listeners), 3)
        await hook.goto_goal("example.com", "one")
        for event in ("request", "response"):
            page.emit(event, None)
            page.emit(event, object())
        page.start(self.API)()
        hook.detach()
        await _settle()
        self.assertEqual(page.listeners, [])
        await hook.report_last("ok")
        self.assertNotIn("data_endpoint", reports[0])

        bare = _FakePage({})
        attach_agent_commons(bare, sniff_data_endpoints=True).detach()


if __name__ == "__main__":
    unittest.main()
