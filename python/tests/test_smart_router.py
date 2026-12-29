from __future__ import annotations

import asyncio
import json
import unittest
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from agent_commons import (
    ROUTER_USER_AGENT,
    AgentCommons,
    FindResult,
    plan_route,
    smart_fetch_or_browse,
)

FIXTURE = json.loads(
    (Path(__file__).parents[2] / "sdk/test/fixtures/smart-router-cases.json").read_text("utf-8")
)
PAGE = "https://www.shop.example/help/returns"

SiteResponse = Tuple[int, Dict[str, str], bytes]


def find_from(
    find: Optional[Dict[str, Any]] = None, access: Optional[Dict[str, Any]] = None, **kw: Any
) -> FindResult:
    data = {**FIXTURE["base_find"], **(find or {})}
    if not kw.get("no_access"):
        data["access"] = {**FIXTURE["base_access"], **(access or {})}
    return FindResult.from_dict(data)


class FakeSite:
    """Fake target site: url -> (status, headers, body) or a callable; records every request."""

    def __init__(self, routes: Dict[str, Any]) -> None:
        self.routes = routes
        self.calls: List[Dict[str, Any]] = []

    def __call__(
        self, url: str, headers: Dict[str, str], timeout_s: float, max_bytes: int
    ) -> Tuple[int, Dict[str, str], bytes, bool]:
        self.calls.append({"url": url, "headers": dict(headers), "timeout_s": timeout_s})
        if url not in self.routes:
            raise AssertionError(f"unexpected request to {url}")
        route = self.routes[url]
        status, resp_headers, body = route() if callable(route) else route
        return status, resp_headers, body[:max_bytes], len(body) > max_bytes


class FakeApi:
    """Fake Agent Commons API transport for the client: records every request."""

    def __init__(self, find: Optional[Dict[str, Any]] = None) -> None:
        self.find = find
        self.requests: List[Dict[str, Any]] = []

    def __call__(
        self, method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float
    ) -> Tuple[int, bytes]:
        self.requests.append(
            {"url": url, "headers": headers, "body": json.loads(body) if body else None}
        )
        payload = self.find if url.endswith("/v1/find") else {"accepted": True}
        return 200, json.dumps(payload).encode("utf-8")

    def client(self) -> AgentCommons:
        return AgentCommons(api_key="ac_secret_key", transport=self)

    def reports(self) -> List[Dict[str, Any]]:
        return [r for r in self.requests if r["url"].endswith("/v1/report")]


def html(body: str, status: int = 200, **headers: str) -> SiteResponse:
    return status, {"content-type": "text/html", **headers}, body.encode("utf-8")


def redirect(location: str, status: int = 302) -> SiteResponse:
    return status, {"location": location}, b""


class TestPlanRoute(unittest.TestCase):
    def test_shared_decision_table(self) -> None:
        self.assertGreaterEqual(len(FIXTURE["cases"]), 40)
        for case in FIXTURE["cases"]:
            with self.subTest(case["name"]):
                find = find_from(case["find"], case["access"], no_access=case["access"] is None)
                plan = plan_route(find, can_call_mcp=case["options"].get("can_call_mcp", True))
                self.assertEqual(
                    {
                        "rule": plan.rule,
                        "plan": plan.plan,
                        "url": plan.url,
                        "fallback": plan.fallback,
                        "confident": plan.confident,
                    },
                    case["expect"],
                )

    def test_gated_lane_never_targets_the_page(self) -> None:
        for lane in ("bot_blocked", "needs_login", "geo_locked"):
            for quality in ("exact", "hub", "home_fallback", "search_fallback", "unmapped"):
                plan = plan_route(find_from({"match_quality": quality}, {"lane": lane}))
                self.assertEqual((plan.plan, plan.url, plan.fallback), ("hand_to_human", None, None))

    def test_accepts_a_raw_dict_and_lists_alternatives(self) -> None:
        raw = {
            **FIXTURE["base_find"],
            "access": {
                **FIXTURE["base_access"],
                "lane": "headless",
                "mcp_url": "https://shop.example/mcp",
                "openapi_url": "https://shop.example/openapi.json",
                "data_endpoints": [
                    {"url": "https://shop.example/products.json", "kind": "json"},
                    {"url": "https://elsewhere.example/x.json", "kind": "json"},
                ],
            },
        }
        plan = plan_route(raw)
        self.assertEqual(plan.plan, "open_headless")
        self.assertEqual(
            plan.alternatives,
            {
                "mcp_url": "https://shop.example/mcp",
                "json_endpoints": ["https://shop.example/products.json"],
                "openapi_url": "https://shop.example/openapi.json",
            },
        )


class TestExecute(unittest.TestCase):
    def test_one_get_with_honest_headers_and_no_api_key(self) -> None:
        site = FakeSite({PAGE: html("<title>Returns</title><p>30 days</p>")})
        api = FakeApi()
        route = smart_fetch_or_browse(find=find_from(), client=api.client(), transport=site)
        run = route.execute()
        self.assertEqual(
            (run.status, run.plan, run.url, run.final_url, run.http_status, run.reported),
            ("fetched", "fetch_html", PAGE, PAGE, 200, False),
        )
        self.assertIn("30 days", run.body or "")
        self.assertEqual(len(site.calls), 1)
        self.assertEqual(
            site.calls[0]["headers"],
            {
                "user-agent": ROUTER_USER_AGENT,
                "accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
            },
        )
        self.assertNotIn("ac_secret_key", json.dumps(site.calls))
        self.assertTrue(ROUTER_USER_AGENT.startswith("agent-commons-sdk-python/"))
        self.assertNotRegex(ROUTER_USER_AGENT.lower(), r"mozilla|chrome|safari")
        self.assertEqual(api.requests, [])

    def test_fetch_json_parses_and_asks_for_json(self) -> None:
        url = "https://www.shop.example/collections/all.json"
        site = FakeSite({url: (200, {"content-type": "application/json"}, b'{"items":[1,2]}')})
        run = smart_fetch_or_browse(find=find_from({"url": url}), transport=site).execute()
        self.assertEqual((run.status, run.json), ("fetched", {"items": [1, 2]}))
        self.assertEqual(site.calls[0]["headers"]["accept"], "application/json")

    def test_rejects_browser_user_agent(self) -> None:
        site = FakeSite({PAGE: html("ok")})
        route = smart_fetch_or_browse(find=find_from(), transport=site)
        with self.assertRaises(TypeError):
            route.execute(user_agent="Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131")
        self.assertEqual(site.calls, [])
        route.execute(user_agent="acme-research-agent/1.2")
        self.assertEqual(site.calls[0]["headers"]["user-agent"], "acme-research-agent/1.2")
        with self.assertRaises(TypeError):
            route.execute(cookies="a=b")

    def test_refusals_stop_without_retry_or_browser(self) -> None:
        cases: List[Tuple[str, SiteResponse, str, str]] = [
            ("403", html("Forbidden", 403), "blocked", "blocked"),
            ("429", html("Slow down", 429), "blocked", "blocked"),
            ("401", html("Sign in", 401), "needs_login", "needs_login"),
            ("challenge", html("<title>Just a moment...</title>"), "blocked", "blocked"),
            ("cf", html("", 503, **{"cf-mitigated": "challenge"}), "blocked", "blocked"),
        ]
        for label, response, status, outcome in cases:
            with self.subTest(label):
                site = FakeSite({PAGE: response})
                api = FakeApi()
                browsed: List[Any] = []
                # Unknown lane has a headless fallback; a refusal must not use it.
                route = smart_fetch_or_browse(
                    find=find_from(access={"lane": "unknown"}),
                    client=api.client(),
                    transport=site,
                    browse_fn=browsed.append,
                )
                self.assertEqual(route.fallback, "open_headless")
                run = route.execute()
                self.assertEqual((run.status, run.body, run.reported), (status, None, True))
                self.assertEqual(len(site.calls), 1)
                self.assertEqual(browsed, [])
                self.assertEqual(len(api.reports()), 1)
                body = api.reports()[0]["body"]
                self.assertEqual(
                    (body["report_token"], body["outcome"], body["rig"], body["final_url"]),
                    ("rt2.fixture", outcome, "plain", PAGE),
                )

    def test_404_is_reported_and_not_browsed(self) -> None:
        site = FakeSite({PAGE: html("gone", 404)})
        api = FakeApi()
        browsed: List[Any] = []
        run = smart_fetch_or_browse(
            find=find_from(access={"lane": "unknown"}),
            client=api.client(),
            transport=site,
            browse_fn=browsed.append,
        ).execute()
        self.assertEqual(run.status, "not_found")
        self.assertEqual(browsed, [])
        self.assertEqual(api.reports()[0]["body"]["outcome"], "404")

    def test_auto_report_off(self) -> None:
        site = FakeSite({PAGE: html("Forbidden", 403)})
        api = FakeApi()
        run = smart_fetch_or_browse(
            find=find_from(), client=api.client(), transport=site, auto_report=False
        ).execute()
        self.assertEqual((run.status, run.reported), ("blocked", False))
        self.assertEqual(api.requests, [])

    def test_headless_fallback_only_for_unverified_lane_and_non_refusal(self) -> None:
        site = FakeSite({PAGE: html("oops", 500)})
        seen: List[Dict[str, Any]] = []

        def browse_fn(req: Dict[str, Any]) -> str:
            seen.append(req)
            return "opened"

        unknown = smart_fetch_or_browse(
            find=find_from(access={"lane": "unknown"}), transport=site, browse_fn=browse_fn
        ).execute()
        self.assertEqual(
            (unknown.status, unknown.plan, unknown.browse), ("browsed", "open_headless", "opened")
        )
        self.assertEqual((seen[0]["url"], seen[0]["mode"]), (PAGE, "headless"))
        plain = smart_fetch_or_browse(
            find=find_from(), transport=site, browse_fn=browse_fn
        ).execute()
        self.assertEqual((plain.status, plain.plan, plain.http_status), ("failed", "fetch_html", 500))
        self.assertEqual(len(seen), 1)

    def test_network_errors_and_timeouts_are_results(self) -> None:
        def down(*_: Any) -> Any:
            raise OSError("connection refused")

        def slow(*_: Any) -> Any:
            raise TimeoutError("timed out")

        route = smart_fetch_or_browse(find=find_from())
        self.assertEqual(
            route.execute(transport=down).reason, "The request failed before a response arrived."
        )
        self.assertEqual(route.execute(transport=slow).reason, "The request timed out.")
        self.assertEqual(route.execute(transport=slow).status, "failed")

    def test_same_site_redirects_are_followed_and_rechecked(self) -> None:
        moved = "https://help.shop.example/returns"
        site = FakeSite({PAGE: redirect("//help.shop.example/returns"), moved: html("<p>moved</p>")})
        run = smart_fetch_or_browse(find=find_from(), transport=site).execute()
        self.assertEqual((run.status, run.final_url), ("fetched", moved))
        self.assertEqual([c["url"] for c in site.calls], [PAGE, moved])

    def test_redirect_off_site_is_refused_without_requesting_it(self) -> None:
        for target in (
            "https://login.other.example/sso?next=1",
            "https://shop.example.evil.example/",
            "https://notshop.example/",
            "http://www.shop.example/help/returns",
            "https://user:pw@www.shop.example/x",
        ):
            with self.subTest(target):
                site = FakeSite({PAGE: redirect(target)})
                api = FakeApi()
                browsed: List[Any] = []
                run = smart_fetch_or_browse(
                    find=find_from(access={"lane": "unknown"}),
                    client=api.client(),
                    transport=site,
                    browse_fn=browsed.append,
                ).execute()
                self.assertEqual(run.status, "failed")
                self.assertTrue(run.reason.startswith("Refused"))
                self.assertEqual([c["url"] for c in site.calls], [PAGE])
                self.assertEqual(browsed, [])
                self.assertEqual(api.requests, [])

    def test_redirects_are_capped(self) -> None:
        hops = [f"https://www.shop.example/hop/{i}" for i in range(5)]
        routes: Dict[str, Any] = {PAGE: redirect(hops[0])}
        for i, hop in enumerate(hops):
            routes[hop] = redirect(hops[i + 1] if i + 1 < len(hops) else PAGE)
        site = FakeSite(routes)
        run = smart_fetch_or_browse(find=find_from(), transport=site).execute()
        self.assertEqual((run.status, run.reason), ("failed", "Refused: too many redirects."))
        self.assertEqual(len(site.calls), 4)

    def test_response_size_is_bounded(self) -> None:
        site = FakeSite({PAGE: html("x" * 5000)})
        run = smart_fetch_or_browse(find=find_from(), transport=site).execute(max_bytes=1000)
        self.assertEqual((run.status, run.truncated, len(run.body or "")), ("fetched", True, 1000))
        url = "https://www.shop.example/big.json"
        big = FakeSite({url: (200, {}, ("[" + "1," * 3000 + "1]").encode())})
        cut = smart_fetch_or_browse(find=find_from({"url": url}), transport=big).execute(
            max_bytes=100
        )
        self.assertEqual((cut.status, cut.reason), ("failed", "JSON response exceeded max_bytes."))


class TestPlansThatDoNotFetchThePage(unittest.TestCase):
    @staticmethod
    def never(*args: Any) -> Any:
        raise AssertionError(f"must not request {args[0]}")

    def test_hand_to_human_and_call_mcp_do_nothing(self) -> None:
        browsed: List[Any] = []
        for lane in ("bot_blocked", "needs_login", "geo_locked"):
            human = smart_fetch_or_browse(
                find=find_from(access={"lane": lane}), transport=self.never, browse_fn=browsed.append
            ).execute()
            self.assertEqual((human.status, human.plan, human.url), ("not_run", "hand_to_human", None))
            mcp = smart_fetch_or_browse(
                find=find_from(access={"lane": lane, "mcp_url": "https://shop.example/mcp"}),
                transport=self.never,
                browse_fn=browsed.append,
            ).execute()
            self.assertEqual(
                (mcp.status, mcp.plan, mcp.url), ("not_run", "call_mcp", "https://shop.example/mcp")
            )
        self.assertEqual(browsed, [])

    def test_blocked_lane_uses_only_the_published_endpoint(self) -> None:
        endpoint = "https://shop.example/products.json"
        access = {"lane": "bot_blocked", "data_endpoints": [{"url": endpoint, "kind": "json"}]}
        ok = FakeSite({endpoint: (200, {}, b'{"products":[]}')})
        run = smart_fetch_or_browse(find=find_from(access=access), transport=ok).execute()
        self.assertEqual((run.status, run.plan, run.url), ("fetched", "fetch_json", endpoint))
        self.assertEqual([c["url"] for c in ok.calls], [endpoint])

        refused = FakeSite({endpoint: html("no", 403)})
        api = FakeApi()
        browsed: List[Any] = []
        stopped = smart_fetch_or_browse(
            find=find_from(access=access),
            client=api.client(),
            transport=refused,
            browse_fn=browsed.append,
        ).execute()
        self.assertEqual(stopped.status, "blocked")
        self.assertEqual(len(refused.calls), 1)
        self.assertEqual(browsed, [])
        self.assertEqual(api.requests, [])

    def test_browser_plans_delegate_to_browse_fn(self) -> None:
        seen: List[Dict[str, Any]] = []

        def browse_fn(req: Dict[str, Any]) -> Dict[str, str]:
            seen.append(req)
            return {"title": "Returns"}

        route = smart_fetch_or_browse(find=find_from(access={"lane": "browser"}), transport=self.never)
        run = route.execute(browse_fn=browse_fn)
        self.assertEqual((run.status, run.plan, run.browse), ("browsed", "open_browser", {"title": "Returns"}))
        self.assertEqual((seen[0]["url"], seen[0]["mode"], seen[0]["plan"].rule), (PAGE, "browser", "lane_browser"))

        none = smart_fetch_or_browse(
            find=find_from(access={"lane": "headless"}), transport=self.never
        ).execute()
        self.assertEqual((none.status, none.plan, none.url), ("not_run", "open_headless", PAGE))

        def crash(_: Dict[str, Any]) -> None:
            raise RuntimeError("browser crashed")

        threw = route.execute(browse_fn=crash)
        self.assertEqual((threw.status, threw.reason), ("failed", "browse_fn raised: browser crashed"))

    def test_aexecute_awaits_an_async_browse_fn(self) -> None:
        async def browse_fn(req: Dict[str, Any]) -> str:
            await asyncio.sleep(0)
            return f"opened {req['mode']}"

        route = smart_fetch_or_browse(
            find=find_from(access={"lane": "headless"}), transport=self.never, browse_fn=browse_fn
        )
        run = asyncio.run(route.aexecute())
        self.assertEqual((run.status, run.browse), ("browsed", "opened headless"))


class TestDefaultSiteTransport(unittest.TestCase):
    """The built-in urllib transport, against a loopback server (no outside network)."""

    def test_sends_only_our_headers_and_does_not_follow_redirects(self) -> None:
        import http.server
        import threading

        from agent_commons.smart_router import _default_site_transport

        seen: List[Dict[str, str]] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                seen.append({k.lower(): v for k, v in self.headers.items()})
                if self.path == "/moved":
                    self.send_response(302)
                    self.send_header("Location", "/target")
                    self.send_header("Set-Cookie", "sid=1")
                    self.end_headers()
                    return
                body = b"x" * 300
                self.send_response(403 if self.path == "/forbidden" else 200)
                self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args: Any) -> None:
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{server.server_address[1]}"
            headers = {"user-agent": ROUTER_USER_AGENT, "accept": "application/json"}
            status, resp_headers, body, truncated = _default_site_transport(
                base + "/moved", headers, 5.0, 100
            )
            self.assertEqual((status, resp_headers.get("location"), body), (302, "/target", b""))
            self.assertEqual(len(seen), 1)  # the redirect was returned, not followed

            status, _, body, truncated = _default_site_transport(base + "/page", headers, 5.0, 100)
            self.assertEqual((status, len(body), truncated), (200, 100, True))
            status, _, _, _ = _default_site_transport(base + "/forbidden", headers, 5.0, 1000)
            self.assertEqual(status, 403)

            for request in seen:
                self.assertEqual(request["user-agent"], ROUTER_USER_AGENT)
                self.assertEqual(request["accept"], "application/json")
                self.assertEqual(
                    sorted(request),
                    ["accept", "accept-encoding", "connection", "host", "user-agent"],
                )
        finally:
            server.shutdown()
            server.server_close()
            thread.join(2)


class TestSmartFetchOrBrowse(unittest.TestCase):
    def test_looks_up_with_the_client(self) -> None:
        answer = {**FIXTURE["base_find"], "access": {**FIXTURE["base_access"], "lane": "headless"}}
        api = FakeApi(answer)
        route = smart_fetch_or_browse(
            "shop.example", "return policy", client=api.client(), rig="plain", store_goal=False
        )
        self.assertEqual((route.plan, route.find.site), ("open_headless", "shop.example"))
        body = api.requests[0]["body"]
        self.assertEqual(
            (body["site"], body["goal"], body["rig"], body["store_goal"]),
            ("shop.example", "return policy", "plain", False),
        )

    def test_existing_answer_needs_no_request_and_goal_is_required_otherwise(self) -> None:
        api = FakeApi()
        route = smart_fetch_or_browse(find=find_from(), client=api.client())
        self.assertEqual(route.plan, "fetch_html")
        self.assertEqual(api.requests, [])
        with self.assertRaises(TypeError):
            smart_fetch_or_browse("shop.example")

    def test_report_sends_the_callers_verdict(self) -> None:
        api = FakeApi()
        site = FakeSite({PAGE: html("<p>ok</p>")})
        route = smart_fetch_or_browse(find=find_from(), client=api.client(), transport=site)
        route.execute()
        self.assertTrue(route.report("ok"))
        body = api.reports()[0]["body"]
        self.assertEqual((body["outcome"], body["rig"], body["final_url"]), ("ok", "plain", PAGE))


if __name__ == "__main__":
    unittest.main()
