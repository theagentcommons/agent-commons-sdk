from __future__ import annotations

import json
import os
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest import mock

from agent_commons import (
    BeaconReporter,
    beacon_bot_manager,
    beacon_location,
    beacon_path_pattern,
    beacon_rig,
    beacon_signal,
    beacon_status_class,
)

VECTORS = json.loads(
    (Path(__file__).parents[2] / "sdk/test/fixtures/beacon-vectors.json").read_text("utf-8")
)


class FakeApi:
    def __init__(self, status: int = 202, error: Optional[Exception] = None) -> None:
        self.status = status
        self.error = error
        self.sent: List[Dict[str, Any]] = []

    def __call__(
        self, method: str, url: str, headers: Dict[str, str], body: Optional[bytes], timeout: float
    ) -> Tuple[int, bytes]:
        self.sent.append(
            {"method": method, "url": url, "headers": headers, "body": json.loads(body or b"null")}
        )
        if self.error:
            raise self.error
        return self.status, b"{}"


class TestBeaconRedaction(unittest.TestCase):
    def test_path_vectors_and_idempotence(self) -> None:
        for raw, expected in VECTORS["path_vectors"]:
            with self.subTest(raw):
                self.assertEqual(beacon_path_pattern(raw), expected)
                self.assertEqual(beacon_path_pattern(expected), expected)
                self.assertLessEqual(len(expected), 160)
                self.assertRegex(
                    beacon_path_pattern(raw),
                    r"^/(?:(?:[a-z._-]+|v[0-9]{1,2}|\{(?:n|id|uuid|hex|email|more)\})(?:/|$))*$",
                )

    def test_url_vectors(self) -> None:
        for url, domain, pattern in VECTORS["url_vectors"]:
            with self.subTest(url):
                expected = None if domain is None else {"domain": domain, "path_pattern": pattern}
                self.assertEqual(beacon_location(url), expected)
        self.assertIsNone(beacon_location(None))

    def test_rejects_malformed_domain_labels(self) -> None:
        for bad in (
            "https://a..example.com/path",
            "https://a-.example.com/path",
            "https://a.-b.example.com/path",
            "https://bad-.example/path",
            "https://www.-bad.example/path",
            "https://a.123/path",
        ):
            with self.subTest(bad):
                self.assertIsNone(beacon_location(bad))
        self.assertEqual(
            beacon_location("https://my-site.co/a"),
            {"domain": "my-site.co", "path_pattern": "/a"},
        )

    def test_status_rig_and_header_vectors(self) -> None:
        for status, challenge, expected in VECTORS["status_vectors"]:
            self.assertEqual(beacon_status_class(status, challenge), expected, (status, challenge))
        for rig, expected in VECTORS["rig_vectors"]:
            self.assertEqual(beacon_rig(rig), expected)
        for headers, expected in VECTORS["header_vectors"]:
            self.assertEqual(beacon_bot_manager(headers), expected, headers)

    def test_signal_has_five_fields_and_nothing_from_the_query(self) -> None:
        signal = beacon_signal(
            "https://user:hunter2@www.Shop.example/orders/918273/items"
            "?email=jane@example.com&token=SECRET#frag",
            status=403,
            rig="browser",
            bot_manager="Cloudflare",
        )
        self.assertEqual(
            signal,
            {
                "domain": "shop.example",
                "path_pattern": "/orders/{n}/items",
                "rig": "browser",
                "status_class": "403",
                "bot_manager": "cloudflare",
            },
        )
        wire = json.dumps(signal)
        for secret in ("hunter2", "918273", "jane", "SECRET", "frag", "token", "email="):
            self.assertNotIn(secret, wire)
        weak = beacon_signal("https://shop.example/", bot_manager="made-up-vendor")
        assert weak is not None
        self.assertEqual(
            (weak["bot_manager"], weak["rig"], weak["status_class"]),
            (None, "unknown", "network_error"),
        )
        self.assertIsNone(beacon_signal("not a url"))


class TestBeaconReporter(unittest.TestCase):
    def test_off_by_default_no_queue_no_thread_no_request(self) -> None:
        api = FakeApi()
        before = threading.active_count()
        env = {"AGENT_COMMONS_BEACON": "1", "AGENT_COMMONS_TELEMETRY": "true"}
        with mock.patch.dict(os.environ, env), mock.patch("threading.Timer") as timer:
            for kwargs in ({}, {"enabled": False}, {"enabled": "true"}, {"enabled": 1}):
                beacon = BeaconReporter(transport=api, **kwargs)  # type: ignore[arg-type]
                self.assertFalse(beacon.enabled)
                self.assertIsNone(beacon.record("https://shop.example/a", status=200))
                self.assertEqual(beacon.pending, 0)
                self.assertEqual(beacon.flush(), 0)
                beacon.close()
            timer.assert_not_called()
        self.assertEqual(threading.active_count(), before)
        self.assertEqual(api.sent, [])

    def test_queues_without_sending_then_posts_one_redacted_batch(self) -> None:
        api = FakeApi()
        beacon = BeaconReporter(
            enabled=True,
            base_url="https://commons.test/",
            api_key="ac_key",
            rig="headless",
            flush_interval_s=0,
            transport=api,
        )
        beacon.record("https://www.shop.example/products/12345?ref=abc", status=200)
        beacon.record("https://shop.example/users/jane", status=429, rig="browser")
        self.assertIsNone(beacon.record("file:///etc/passwd"))
        self.assertEqual(beacon.pending, 2)
        self.assertEqual(api.sent, [])
        self.assertEqual(beacon.flush(), 2)
        self.assertEqual(len(api.sent), 1)
        sent = api.sent[0]
        self.assertEqual((sent["method"], sent["url"]), ("POST", "https://commons.test/v1/telemetry/beacon"))
        self.assertEqual(sent["headers"]["authorization"], "Bearer ac_key")
        self.assertEqual(
            sent["body"],
            {
                "v": 1,
                "signals": [
                    {
                        "domain": "shop.example",
                        "path_pattern": "/products/{n}",
                        "rig": "headless",
                        "status_class": "2xx",
                        "bot_manager": None,
                    },
                    {
                        "domain": "shop.example",
                        "path_pattern": "/users/{id}",
                        "rig": "browser",
                        "status_class": "429",
                        "bot_manager": None,
                    },
                ],
            },
        )
        self.assertEqual(beacon.pending, 0)

    def test_timer_is_a_daemon_and_flushes(self) -> None:
        api = FakeApi()
        beacon = BeaconReporter(enabled=True, flush_interval_s=0.02, transport=api)
        beacon.record("https://shop.example/a", status=200)
        timer = beacon._timer
        assert timer is not None
        self.assertTrue(timer.daemon)
        timer.join(2)
        self.assertEqual(len(api.sent), 1)
        self.assertIsNone(beacon._timer)
        beacon.close()

    def test_batches_of_fifty_and_bounded_queue(self) -> None:
        api = FakeApi()
        beacon = BeaconReporter(enabled=True, flush_interval_s=0, max_queue=120, transport=api)
        for i in range(130):
            beacon.record("https://shop.example/p" + "a" * (i % 7), status=200)
        self.assertEqual((beacon.pending, beacon.dropped), (120, 10))
        self.assertEqual(beacon.flush(), 120)
        self.assertEqual([len(s["body"]["signals"]) for s in api.sent], [50, 50, 20])

    def test_failures_are_silent_and_not_retried(self) -> None:
        for api in (FakeApi(error=OSError("down")), FakeApi(status=429)):
            beacon = BeaconReporter(enabled=True, flush_interval_s=0, transport=api)
            for _ in range(60):
                beacon.record("https://shop.example/a", status=200)
            self.assertEqual(beacon.flush(), 0)
            self.assertEqual(len(api.sent), 1)
            self.assertEqual((beacon.pending, beacon.dropped), (0, 60))
            self.assertIsNone(beacon.record(42))  # type: ignore[arg-type]

    def test_close_flushes_once_then_stops(self) -> None:
        api = FakeApi()
        beacon = BeaconReporter(enabled=True, flush_interval_s=60, transport=api)
        beacon.record("https://shop.example/a", status=200)
        timer = beacon._timer
        beacon.close()
        self.assertEqual(len(api.sent), 1)
        assert timer is not None
        timer.join(2)
        self.assertFalse(timer.is_alive())
        self.assertIsNone(beacon.record("https://shop.example/b", status=200))
        beacon.close()
        self.assertEqual(len(api.sent), 1)


if __name__ == "__main__":
    unittest.main()
