"""Typed access / health / template_url on FindResult, and get_me() for GET /v1/me."""

from __future__ import annotations

import json
import unittest
from typing import Any, Dict, List, Optional, Tuple

from agent_commons import (
    AgentCommons,
    DataEndpoint,
    FindAccess,
    FindHealth,
    FindResult,
    MeResult,
    plan_route,
)

FIND: Dict[str, Any] = {
    "site": "example.com",
    "mapped": True,
    "way_in": "plain HTTP request works",
    "url": "https://example.com/orders",
    "ready": True,
    "notes": "",
    "fallbacks": [],
    "report_token": "rt2.tok",
    "report_url": "https://agent-commons.org/r/rt2.tok/ok",
    "cached": True,
    "took_ms": 9,
    "match_quality": "hub",
    "template_url": "https://example.com/orders/{order_id}",
    "access": {
        "lane": "plain_request",
        "recommended_action": "plain_request",
        "bot_manager": None,
        "http_status": 200,
        "probe_method": "plain_http",
        "requires_auth": False,
        "observed_at": "2026-12-28T00:00:00.000Z",
        "mcp_url": "https://example.com/mcp",
        "openapi_url": None,
        "llms_txt": True,
        "data_endpoints": [
            {"url": "https://example.com/api/orders.json", "kind": "json", "description": "Orders"},
            "junk",
        ],
    },
    "health": {"ok_count": 4, "fail_count": 1, "verified_at": "2026-12-27T00:00:00.000Z"},
}

ME: Dict[str, Any] = {
    "key_prefix": "ac_live_test",
    "tier": "contributor",
    "plan": "starter",
    "lookups_30d": 40,
    "reports_30d": 20,
    "report_rate": 0.5,
    "contributor_boost": True,
    "cold_limit_per_min": 60,
    "daily_cold_quota": None,
    "monthly_cold_quota": 10000,
    "cold_used_today": 7,
    "cold_used_this_month": 321,
    "pricing_url": "https://agent-commons.org/try#pricing",
    "billing_portal_url": "https://agent-commons.org/v1/billing/portal",
    "some_future_field": "kept",
}


class TestFindResultParity(unittest.TestCase):
    def test_access_health_and_template_url_are_typed(self) -> None:
        hit = FindResult.from_dict(FIND)

        self.assertIsInstance(hit.access, FindAccess)
        assert hit.access is not None
        self.assertEqual(hit.access.lane, "plain_request")
        self.assertEqual(hit.access.recommended_action, "plain_request")
        self.assertIsNone(hit.access.bot_manager)
        self.assertEqual(hit.access.http_status, 200)
        self.assertEqual(hit.access.probe_method, "plain_http")
        self.assertFalse(hit.access.requires_auth)
        self.assertEqual(hit.access.observed_at, "2026-12-28T00:00:00.000Z")
        self.assertEqual(hit.access.mcp_url, "https://example.com/mcp")
        self.assertIsNone(hit.access.openapi_url)
        self.assertTrue(hit.access.llms_txt)
        self.assertEqual(
            hit.access.data_endpoints,
            [DataEndpoint("https://example.com/api/orders.json", "json", "Orders")],
        )

        self.assertIsInstance(hit.health, FindHealth)
        assert hit.health is not None
        self.assertEqual(hit.health.ok_count, 4)
        self.assertEqual(hit.health.fail_count, 1)
        self.assertEqual(hit.health.verified_at, "2026-12-27T00:00:00.000Z")

        self.assertEqual(hit.template_url, "https://example.com/orders/{order_id}")

    def test_dict_style_access_from_0_3_0_keeps_working(self) -> None:
        hit = FindResult.from_dict(FIND)
        assert hit.access is not None and hit.health is not None
        self.assertIsInstance(hit.access, dict)
        self.assertEqual(hit.access["lane"], "plain_request")
        self.assertEqual(hit.access.get("recommended_action"), "plain_request")
        self.assertEqual(hit.health["ok_count"], 4)
        self.assertEqual(json.loads(json.dumps(hit.access)), FIND["access"])
        # The smart router reads access as a mapping.
        self.assertEqual(plan_route(hit), plan_route(FIND))
        self.assertEqual(plan_route(hit).lane, "plain_request")

    def test_missing_or_malformed_fields_have_safe_defaults(self) -> None:
        old = FindResult.from_dict({k: v for k, v in FIND.items() if k not in ("access", "health")})
        self.assertIsNone(old.access)
        self.assertIsNone(old.health)

        odd = FindResult.from_dict(
            {
                **FIND,
                "template_url": None,
                "access": {"lane": None, "requires_auth": "yes", "data_endpoints": "nope"},
                "health": {"ok_count": "3", "fail_count": None, "verified_at": None},
            }
        )
        assert odd.access is not None and odd.health is not None
        self.assertIsNone(odd.template_url)
        self.assertEqual(odd.access.lane, "unknown")
        self.assertIsNone(odd.access.http_status)
        self.assertIsNone(odd.access.probe_method)
        self.assertEqual(odd.access.recommended_action, "")
        self.assertFalse(odd.access.requires_auth)
        self.assertFalse(odd.access.llms_txt)
        self.assertEqual(odd.access.data_endpoints, [])
        self.assertEqual(odd.health.ok_count, 3)
        self.assertEqual(odd.health.fail_count, 0)
        self.assertIsNone(odd.health.verified_at)


class TestGetMe(unittest.IsolatedAsyncioTestCase):
    def _client(
        self, status: int, payload: Any, api_key: Optional[str] = "ac_live_testkey"
    ) -> Tuple[AgentCommons, List[Tuple[str, str, Dict[str, str], Optional[bytes]]]]:
        calls: List[Tuple[str, str, Dict[str, str], Optional[bytes]]] = []

        def transport(
            method: str, url: str, headers: Dict[str, str], body: Optional[bytes], _t: float
        ) -> Tuple[int, bytes]:
            calls.append((method, url, headers, body))
            raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode("utf-8")
            return status, raw

        return AgentCommons(api_key=api_key, transport=transport), calls

    def test_get_me_returns_plan_limits_and_usage(self) -> None:
        ac, calls = self._client(200, ME)
        me = ac.get_me()

        method, url, headers, body = calls[0]
        self.assertEqual((method, url, body), ("GET", "https://agent-commons.org/v1/me", None))
        self.assertEqual(headers["authorization"], "Bearer ac_live_testkey")
        self.assertNotIn("content-type", headers)

        self.assertIsInstance(me, MeResult)
        self.assertEqual(me.key_prefix, "ac_live_test")
        self.assertEqual(me.plan, "starter")
        self.assertEqual(me.tier, "contributor")
        self.assertEqual(me.cold_limit_per_min, 60)
        self.assertIsNone(me.daily_cold_quota)
        self.assertEqual(me.monthly_cold_quota, 10000)
        self.assertEqual(me.cold_used_today, 7)
        self.assertEqual(me.cold_used_this_month, 321)
        self.assertTrue(me.contributor_boost)
        self.assertEqual((me.lookups_30d, me.reports_30d, me.report_rate), (40, 20, 0.5))
        self.assertEqual(me.pricing_url, "https://agent-commons.org/try#pricing")
        self.assertEqual(me.billing_portal_url, "https://agent-commons.org/v1/billing/portal")
        self.assertEqual(me.raw["some_future_field"], "kept")

    def test_get_me_tolerates_servers_without_billing_fields(self) -> None:
        legacy = {
            "key_prefix": "ac_live_test",
            "tier": "internal",
            "plan": "internal",
            "lookups_30d": 0,
            "reports_30d": 0,
            "report_rate": 0,
            "contributor_boost": False,
            "cold_limit_per_min": None,
            "daily_cold_quota": None,
            "cold_used_today": None,
        }
        me = self._client(200, legacy)[0].get_me()
        self.assertEqual(me.tier, "internal")
        self.assertIsNone(me.cold_limit_per_min)
        self.assertIsNone(me.monthly_cold_quota)
        self.assertIsNone(me.cold_used_this_month)
        self.assertIsNone(me.pricing_url)
        self.assertIsNone(me.billing_portal_url)
        self.assertFalse(me.contributor_boost)

    def test_get_me_raises_on_http_error_and_bad_json(self) -> None:
        ac, _ = self._client(401, {"error": "missing or invalid API key"}, api_key=None)
        with self.assertRaises(RuntimeError) as ctx:
            ac.get_me()
        self.assertIn("/v1/me failed (401)", str(ctx.exception))
        self.assertIn("missing or invalid API key", str(ctx.exception))

        with self.assertRaises(RuntimeError):
            self._client(200, b"<html>")[0].get_me()
        with self.assertRaises(RuntimeError):
            self._client(200, [1, 2])[0].get_me()

    async def test_aget_me(self) -> None:
        me = await self._client(200, ME)[0].aget_me()
        self.assertEqual(me.plan, "starter")


if __name__ == "__main__":
    unittest.main()
