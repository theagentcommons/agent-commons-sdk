"""Tests for stateful short token aliases and AGENT_COMMONS_SYSTEM_PROMPT across Python integrations."""

from __future__ import annotations

import asyncio
import json
import sys
import types
import unittest
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

from agent_commons import (
    AGENT_COMMONS_SYSTEM_PROMPT,
    AgentCommons,
    as_crewai_tools,
    as_langchain_tools,
    as_openai_agents_tools,
    make_agent_commons_tools,
    register_browser_use_tools,
)


def _json_bytes(obj: Dict[str, Any]) -> bytes:
    return json.dumps(obj).encode("utf-8")


class TestIntegrationTokenAliases(unittest.IsolatedAsyncioTestCase):
    def _make_client(self) -> Tuple[AgentCommons, List[Tuple[str, Dict[str, Any]]]]:
        seen: List[Tuple[str, Dict[str, Any]]] = []
        counter = {"n": 0}

        def transport(method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float):
            payload = json.loads(body.decode("utf-8")) if body else {}
            seen.append((url, payload))
            if url.endswith("/v1/find"):
                counter["n"] += 1
                tok = f"rt2.full-hmac-token-{counter['n']}"
                return 200, _json_bytes(
                    {
                        "site": payload.get("site") or "amtrak.com",
                        "mapped": True,
                        "way_in": "plain HTTP request works",
                        "url": f"https://www.amtrak.com/route-{counter['n']}",
                        "ready": True,
                        "notes": "",
                        "fallbacks": [],
                        "report_token": tok,
                        "report_url": f"https://agent-commons.org/r/{tok}/ok",
                        "cached": False,
                        "took_ms": 12,
                    }
                )
            return 200, _json_bytes({"accepted": True, "held": False})

        return AgentCommons(transport=transport), seen

    def test_system_prompt_constant_exported(self) -> None:
        self.assertIn("find_page_url", AGENT_COMMONS_SYSTEM_PROMPT)
        self.assertIn("report_outcome", AGENT_COMMONS_SYSTEM_PROMPT)
        self.assertIn("store_goal=false", AGENT_COMMONS_SYSTEM_PROMPT)

    def test_plain_tools_aliases_last_token_and_previous_alias(self) -> None:
        ac, seen = self._make_client()
        find_fn, report_fn = make_agent_commons_tools(ac)

        # Calling report_outcome before any lookup fails cleanly.
        self.assertIn("Report skipped", report_fn(outcome="ok"))

        out1 = find_fn("amtrak.com", "train status")
        self.assertIn("Report alias: r1", out1)
        out2 = find_fn("amtrak.com", "baggage policy")
        self.assertIn("Report alias: r2", out2)

        # Omitting report_token reports the latest token (r2).
        self.assertEqual(report_fn(outcome="ok"), "Reported.")
        self.assertEqual(seen[-1][1]["report_token"], "rt2.full-hmac-token-2")

        # Short alias 'r1' resolves to the first token.
        self.assertEqual(report_fn("r1", "wrong_page"), "Reported.")
        self.assertEqual(seen[-1][1]["report_token"], "rt2.full-hmac-token-1")

        # previous_token also accepts short aliases for Plan B.
        find_fn("amtrak.com", "train status", previous_token="r1", previous_outcome="404")
        self.assertEqual(seen[-1][1]["previous"]["report_token"], "rt2.full-hmac-token-1")

    async def test_browser_use_tools_support_aliases_and_omitted_token(self) -> None:
        ac, seen = self._make_client()
        reg: Dict[str, Any] = {}

        class _Controller:
            def action(self, _desc: str):
                def _wrap(fn: Any):
                    reg[fn.__name__] = fn
                    return fn

                return _wrap

        register_browser_use_tools(_Controller(), ac)
        out = await reg["find_page_url"]("amtrak.com", "train status")
        self.assertIn("Report alias: r1", out)
        res = await reg["report_outcome"](outcome="ok")
        self.assertEqual(res, "Reported.")
        self.assertEqual(seen[-1][1]["report_token"], "rt2.full-hmac-token-1")

    def test_crewai_openai_and_langchain_tools_support_aliases_and_required_goal(self) -> None:
        ac, seen = self._make_client()

        def fake_tool(name: str):
            def dec(fn: Any):
                return types.SimpleNamespace(name=name, func=fn)

            return dec

        class _FakeStructuredTool:
            @classmethod
            def from_function(cls, **kwargs: Any):
                return types.SimpleNamespace(**kwargs)

        crewai_tools_mod = types.ModuleType("crewai.tools")
        crewai_tools_mod.tool = fake_tool  # type: ignore[attr-defined]
        agents_mod = types.ModuleType("agents")
        agents_mod.function_tool = lambda fn: types.SimpleNamespace(  # type: ignore[attr-defined]
            name=fn.__name__, func=fn
        )
        lc_tools_mod = types.ModuleType("langchain_core.tools")
        lc_tools_mod.StructuredTool = _FakeStructuredTool  # type: ignore[attr-defined]

        modules = {
            "crewai": types.ModuleType("crewai"),
            "crewai.tools": crewai_tools_mod,
            "agents": agents_mod,
            "langchain_core": types.ModuleType("langchain_core"),
            "langchain_core.tools": lc_tools_mod,
        }
        with mock.patch.dict(sys.modules, modules):
            crew_map = {t.name: t.func for t in as_crewai_tools(ac)}
            self.assertIn("Report alias: r1", crew_map["find_page_url"](goal="train status", site="amtrak.com"))
            self.assertEqual(crew_map["report_outcome"](outcome="ok"), "Reported.")
            self.assertEqual(seen[-1][1]["report_token"], "rt2.full-hmac-token-1")

            oa_map = {t.name: t.func for t in as_openai_agents_tools(ac)}
            self.assertIn(
                "Report alias: r1",
                asyncio.run(oa_map["find_page_url"](goal="train status", site="amtrak.com")),
            )
            self.assertEqual(
                asyncio.run(oa_map["report_outcome"](outcome="ok", report_token="r1")),
                "Reported.",
            )
            self.assertEqual(seen[-1][1]["report_token"], "rt2.full-hmac-token-2")

            lc_map = {t.name: t for t in as_langchain_tools(ac)}
            self.assertIn("Report alias: r1", lc_map["find_page_url"].func(goal="train status", site="amtrak.com"))
            self.assertEqual(lc_map["report_outcome"].func(outcome="ok"), "Reported.")
            self.assertEqual(seen[-1][1]["report_token"], "rt2.full-hmac-token-3")
