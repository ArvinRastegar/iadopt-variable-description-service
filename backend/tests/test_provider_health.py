"""PSNC's circuit breaker (``services.provider_health``): what counts as an unreachable PSNC, how long it is paused,
and that a paused PSNC is sent nothing.

The breaker is process-wide; ``conftest.py`` closes it before and after every test. The handshake test connects to a
socket on 127.0.0.1 that accepts the connection and never answers; nothing else leaves the process.
"""

from __future__ import annotations

import socket
import time
import unittest
from datetime import timezone
from types import SimpleNamespace
from typing import Any, Dict, List
from unittest.mock import patch

import requests

from app.core.config import settings
from app.services import catalogue_lookup, entity_linking, llm, provider_health
from app.services.call_log import CallLog
from app.services.provider_health import HANDSHAKE_TIMED_OUT, Breaker, Change, Health, PsncPaused, unreachable
from app.services.vocabularies import Candidate

KEY = "sk-test-not-a-secret-0123456789"
URL = "https://llm.example.invalid/v1/chat/completions"
LIMIT = (5, 120)


class Clock:
    """Monotonic seconds, moved on by hand."""

    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now


class FakeSession:
    """Gives its outcomes in order, raising those that are exceptions; keeps every request it was sent."""

    def __init__(self, *outcomes: Any, delay_s: float = 0.0) -> None:
        self.outcomes = list(outcomes)
        self.delay_s = delay_s
        self.sent: List[Dict[str, Any]] = []

    def post(self, url: str, *, timeout: Any, **kwargs: Any) -> Any:
        self.sent.append({"url": url, "timeout": timeout, **kwargs})
        time.sleep(self.delay_s)
        if not self.outcomes:
            raise AssertionError(f"A request the test did not expect was sent to {url}")
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome


def pause_psnc() -> None:
    """Two requests in a row that could not reach PSNC."""
    provider_health.PSNC.not_reached("ConnectionError")
    provider_health.PSNC.not_reached("ConnectionError")


class BreakerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = Clock()
        self.breaker = Breaker("PSNC", failures_to_pause=2, pause_s=120, clock=self.clock)

    def test_it_starts_closed(self):
        self.breaker.before_request()
        self.assertEqual(self.breaker.health(), Health(False, 0, None, None))

    def test_the_process_wide_breaker_pauses_after_two_for_two_minutes(self):
        self.assertEqual((provider_health.PSNC.failures_to_pause, provider_health.PSNC.pause_s), (2, 120))
        self.assertEqual(provider_health.timeout(120), (5, 120))

    def test_two_requests_in_a_row_that_cannot_reach_it_pause_it_for_two_minutes(self):
        self.breaker.not_reached("ConnectionError")
        self.breaker.before_request()  # one is not enough
        self.breaker.not_reached(HANDSHAKE_TIMED_OUT)
        health = self.breaker.health()
        self.assertTrue(health.paused)
        self.assertEqual((health.failures, health.reason), (2, HANDSHAKE_TIMED_OUT))
        with self.assertRaises(PsncPaused) as raised:
            self.breaker.before_request()
        self.assertEqual(
            str(raised.exception),
            f"PSNC is paused until {health.paused_until} after 2 requests that could not reach it; the last: TLS "
            "handshake timed out.",
        )
        self.clock.now += 119.9
        self.assertTrue(self.breaker.paused())
        self.clock.now += 0.1
        self.assertFalse(self.breaker.paused())
        self.breaker.before_request()

    def test_an_answer_ends_the_streak(self):
        self.breaker.not_reached("ConnectionError")
        self.breaker.reached()
        self.breaker.not_reached("ConnectionError")
        self.assertFalse(self.breaker.paused())
        self.assertEqual(self.breaker.health().failures, 1)

    def test_after_a_pause_one_more_request_that_cannot_reach_it_pauses_it_again(self):
        self.breaker.not_reached("ConnectionError")
        self.breaker.not_reached("ConnectionError")
        self.clock.now += 120
        self.breaker.before_request()  # the pause is over: one request goes out
        self.breaker.not_reached("ConnectTimeout")
        self.assertTrue(self.breaker.paused())
        self.clock.now += 120
        self.breaker.reached()
        self.assertEqual(self.breaker.health(), Health(False, 0, None, None))


class MonitorHoldTests(unittest.TestCase):
    """While the monitor's check of the provider fails, requests are held back as in a pause, and none tests it."""

    def setUp(self) -> None:
        self.clock = Clock()
        self.breaker = Breaker("PSNC", failures_to_pause=2, pause_s=120, clock=self.clock)

    def test_a_failing_verdict_holds_requests_back_until_it_lapses(self):
        self.breaker.monitored("Gatus's check of PSNC failed.", valid_s=65)
        self.assertTrue(self.breaker.paused())
        self.assertEqual(self.breaker.health(), Health(True, 0, "Gatus's check of PSNC failed.", None))
        with self.assertRaises(PsncPaused) as raised:
            self.breaker.before_request()
        # The monitor's words stay in its log: they may name addresses or carry answers.
        self.assertEqual(str(raised.exception), "PSNC is held back while the monitor's check of it fails.")
        self.clock.now += 65
        self.assertFalse(self.breaker.paused())  # not renewed: a watcher that stopped holds nothing back
        self.breaker.before_request()

    def test_a_passing_verdict_lifts_the_hold_but_not_the_breakers_own_pause(self):
        self.breaker.monitored("Gatus's check of PSNC failed.", valid_s=65)
        self.breaker.monitored(None, valid_s=65)
        self.assertFalse(self.breaker.paused())
        self.breaker.not_reached("ConnectionError")
        self.breaker.not_reached("ConnectionError")
        self.breaker.monitored(None, valid_s=65)
        self.assertTrue(self.breaker.paused())

    def test_a_reset_forgets_the_verdict(self):
        self.breaker.monitored("Gatus's check of PSNC failed.", valid_s=65)
        self.breaker.reset()
        self.breaker.before_request()


class OutageTests(unittest.TestCase):
    """The breaker tells its listener once when an outage begins and once when it ends (``Change``), which
    ``pipeline`` logs (``test_monitor.py``)."""

    def setUp(self) -> None:
        self.clock = Clock()
        self.breaker = Breaker("PSNC", failures_to_pause=2, pause_s=120, clock=self.clock)
        self.told: List[Change] = []
        self.breaker.on_change = self.told.append

    def reachable(self) -> List[bool]:
        return [change.reachable for change in self.told]

    def test_an_outage_is_told_once_when_it_begins_and_once_when_it_ends(self):
        self.breaker.not_reached("ConnectionError")
        self.assertEqual(self.told, [])  # one request is no outage
        self.breaker.not_reached(HANDSHAKE_TIMED_OUT)
        [began] = self.told
        self.assertEqual((began.name, began.reachable, began.reason, began.pause_s, began.lasted_s),
                         ("PSNC", False, HANDSHAKE_TIMED_OUT, 120, None))
        self.assertEqual(began.since.tzinfo, timezone.utc)
        self.clock.now += 120  # the pause is over; the one request let through cannot reach PSNC either
        self.breaker.before_request()
        self.breaker.not_reached("ConnectTimeout")
        self.assertEqual(self.reachable(), [False])
        self.clock.now += 120
        sent_at = self.breaker.before_request()
        self.clock.now += 3
        self.breaker.reached(sent_at)
        ended = self.told[1]
        self.assertEqual((ended.reachable, ended.since, ended.reason, ended.lasted_s),
                         (True, began.since, HANDSHAKE_TIMED_OUT, 243))
        self.breaker.reached()  # answering on tells nothing
        self.assertEqual(self.reachable(), [False, True])

    def test_an_answer_to_a_request_sent_before_the_outage_began_does_not_end_it(self):
        sent_before = self.breaker.before_request()
        self.clock.now += 1
        self.breaker.not_reached("ConnectionError")
        self.breaker.not_reached("ConnectionError")
        self.clock.now += 30
        self.breaker.reached(sent_before)  # a slow answer: the streak and the pause end, as before ...
        self.assertFalse(self.breaker.paused())
        self.assertEqual(self.reachable(), [False])  # ... but it says nothing about now
        self.breaker.not_reached("ConnectionError")
        self.breaker.not_reached("ConnectionError")  # paused again, in the same outage
        self.assertEqual(self.reachable(), [False])
        self.clock.now += 120
        self.breaker.reached(self.breaker.before_request())
        self.assertEqual(self.reachable(), [False, True])

    def test_a_reset_forgets_the_outage_and_tells_nobody(self):
        self.breaker.not_reached("ConnectionError")
        self.breaker.not_reached("ConnectionError")
        self.breaker.reset()
        self.breaker.reached()
        self.assertEqual(self.reachable(), [False])
        self.breaker.not_reached("ConnectionError")
        self.breaker.not_reached("ConnectionError")  # a new outage
        self.assertEqual(self.reachable(), [False, False])

    def test_a_listener_that_fails_fails_no_request(self):
        def broken(change: Change) -> None:
            raise RuntimeError(f"the chat is down; {KEY}")

        self.breaker.on_change = broken
        with self.assertLogs("app.services.provider_health", level="WARNING") as logs:
            self.breaker.not_reached("ConnectionError")
            self.breaker.not_reached("ConnectionError")
        self.assertTrue(self.breaker.paused())
        self.assertEqual(logs.output, ["WARNING:app.services.provider_health:PSNC's listener failed on a change: "
                                       "RuntimeError"])

    def test_psncs_answer_to_a_request_sent_before_its_outage_began_does_not_end_it(self):
        """Through :func:`provider_health.post`, as every request to PSNC goes: it hands on when its request went out."""
        clock = Clock()

        class AnswersLate:
            def post(self, url: str, **kwargs: Any) -> Any:
                clock.now += 1
                pause_psnc()  # meanwhile, two other requests could not reach PSNC
                clock.now += 1
                return SimpleNamespace(status_code=200)

        with patch.object(provider_health.PSNC, "_clock", clock), \
                patch.object(provider_health.PSNC, "on_change", self.told.append):
            provider_health.post(AnswersLate(), URL, timeout=LIMIT)
            self.assertEqual(self.reachable(), [False])
            provider_health.post(FakeSession(SimpleNamespace(status_code=200)), URL, timeout=LIMIT)
        self.assertEqual(self.reachable(), [False, True])
        self.assertEqual(self.told[1].lasted_s, 1)


class UnreachableTests(unittest.TestCase):
    def test_a_connection_that_failed_counts_by_its_name(self):
        for error in (requests.ConnectionError("refused"), requests.ConnectTimeout("no SYN-ACK"),
                      requests.exceptions.SSLError("certificate")):
            with self.subTest(error=type(error).__name__):
                self.assertEqual(unreachable(error, elapsed_s=0.1, limit=LIMIT), type(error).__name__)

    def test_a_read_timeout_before_the_read_timeout_could_pass_is_a_handshake_that_did_not_finish(self):
        self.assertEqual(unreachable(requests.ReadTimeout(), elapsed_s=5.0, limit=LIMIT), HANDSHAKE_TIMED_OUT)

    def test_a_slow_answer_does_not_count(self):
        self.assertIsNone(unreachable(requests.ReadTimeout(), elapsed_s=120.2, limit=LIMIT))
        for limit in (5, (5, 5)):  # one limit for both: a handshake cannot be told from an answer
            with self.subTest(limit=limit):
                self.assertIsNone(unreachable(requests.ReadTimeout(), elapsed_s=5.0, limit=limit))

    def test_what_says_nothing_about_the_path_does_not_count(self):
        for error in (requests.HTTPError("503"), requests.Timeout("plain"), ValueError("not JSON"), RuntimeError("x")):
            with self.subTest(error=type(error).__name__):
                self.assertIsNone(unreachable(error, elapsed_s=0.1, limit=LIMIT))


class PostTests(unittest.TestCase):
    def test_an_answer_of_any_status_is_returned_and_ends_the_streak(self):
        for status in (200, 401, 429, 503):
            with self.subTest(status=status):
                provider_health.PSNC.not_reached("ConnectionError")
                answer = SimpleNamespace(status_code=status)
                session = FakeSession(answer)
                self.assertIs(provider_health.post(session, URL, timeout=LIMIT, json={"a": 1}), answer)
                self.assertEqual(session.sent, [{"url": URL, "timeout": LIMIT, "json": {"a": 1}}])
                self.assertEqual(provider_health.PSNC.health(), Health(False, 0, None, None))

    def test_a_failed_connection_is_counted_and_raised_as_it_came(self):
        error = requests.ConnectionError("Connection refused")
        with self.assertRaises(requests.ConnectionError) as raised:
            provider_health.post(FakeSession(error), URL, timeout=LIMIT)
        self.assertIs(raised.exception, error)
        self.assertEqual(provider_health.PSNC.health(), Health(False, 1, "ConnectionError", None))

    def test_a_slow_answer_is_raised_as_it_came_and_not_counted(self):
        error = requests.ReadTimeout("Read timed out. (read timeout=0.05)")
        with self.assertRaises(requests.ReadTimeout) as raised:
            provider_health.post(FakeSession(error, delay_s=0.06), URL, timeout=(0.01, 0.05))
        self.assertIs(raised.exception, error)
        self.assertEqual(provider_health.PSNC.health().failures, 0)

    def test_while_paused_nothing_is_sent(self):
        pause_psnc()
        session = FakeSession()
        with self.assertRaises(PsncPaused):
            provider_health.post(session, URL, timeout=LIMIT)
        self.assertEqual(session.sent, [])

    def test_the_pause_tells_no_part_of_an_error(self):
        for _ in range(2):
            leaked = requests.ConnectionError(f"Connection broken; headers {{'Authorization': 'Bearer {KEY}'}}")
            with self.assertRaises(requests.ConnectionError):
                provider_health.post(FakeSession(leaked), URL, timeout=LIMIT)
        with self.assertRaises(PsncPaused) as raised:
            provider_health.PSNC.before_request()
        self.assertNotIn(KEY, str(raised.exception))
        self.assertTrue(str(raised.exception).endswith("; the last: ConnectionError."), str(raised.exception))

    def test_a_tls_handshake_that_never_finishes_is_raised_as_a_connect_timeout_and_counted(self):
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.bind(("127.0.0.1", 0))
        server.listen(4)  # the connection is accepted into the backlog; no TLS answer ever comes
        self.addCleanup(server.close)
        url = f"https://127.0.0.1:{server.getsockname()[1]}/v1/chat/completions"
        with requests.Session() as session:
            session.trust_env = False  # no proxy from the environment
            start = time.monotonic()
            with self.assertRaises(requests.ConnectTimeout) as raised:
                provider_health.post(session, url, timeout=(0.3, 30), json={})
            elapsed = time.monotonic() - start
        self.assertLess(elapsed, 5)
        self.assertEqual(str(raised.exception), "The TLS handshake with 127.0.0.1 did not finish within 0.3 s.")
        self.assertIsInstance(raised.exception.__cause__, requests.ReadTimeout)  # what requests itself raises
        self.assertEqual(provider_health.PSNC.health().reason, HANDSHAKE_TIMED_OUT)


class PausedCallSitesTests(unittest.TestCase):
    """While PSNC is paused, no request goes out and none is recorded as sent.

    The examples' embedding and the matrix finder are switched off outside ``test_best_pipeline.py`` (``conftest.py``);
    that module tests them paused.
    """

    def setUp(self) -> None:
        self.session = FakeSession()
        for module in (llm, entity_linking, catalogue_lookup):
            patcher = patch.object(module, "get_http_session", return_value=self.session)
            patcher.start()
            self.addCleanup(patcher.stop)
        key = patch.object(settings, "psnc_api_key", KEY)
        key.start()
        self.addCleanup(key.stop)
        self.log = CallLog()
        pause_psnc()

    def tearDown(self) -> None:
        self.assertEqual(self.session.sent, [])

    def test_the_fill_answers_and_their_retries(self):
        answer = llm.send_psnc_fill("Qwen3.8-27B", "prompt", 0.2, calls=self.log)
        self.assertIsInstance(answer.error, PsncPaused)
        self.assertIsNone(answer.pending)
        with self.assertRaises(PsncPaused):  # the run's error names the pause instead of an empty answer
            llm.call_psnc_model("Qwen3.8-27B", "prompt", 0.2, measured=True, calls=self.log)
        self.assertEqual(self.log.calls(), [])

    def test_the_stream_fails_before_anything_is_sent(self):
        with self.assertRaises(PsncPaused):
            llm.stream_psnc_model("Qwen3.8-27B", "prompt", 0.2, measured=True)

    def test_entity_linking_on_psnc(self):
        shown = [Candidate("qudt", "http://qudt.org/vocab/quantitykind/Temperature", "Temperature", "Temperature", "")]
        with self.assertRaises(PsncPaused):
            entity_linking.ask_for_choice("temperature", "Definition", shown)

    def test_the_catalogue_lookup(self):
        with self.assertRaises(catalogue_lookup.NoVectors) as raised:
            catalogue_lookup._post(catalogue_lookup.PSNC, ["Definition"], 5)
        self.assertEqual(raised.exception.reason, "unreachable")
