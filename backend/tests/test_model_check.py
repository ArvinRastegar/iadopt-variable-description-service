"""The owner's model check (``services.model_check`` and ``POST /api/admin/model-check``) without a real provider.

Model requests go to fake sessions. The connection step is tried against sockets on 127.0.0.1 only.
"""

from __future__ import annotations

import json
import socket
import unittest
from typing import Any, Dict, List, Optional
from unittest.mock import patch

import requests

from database_support import TempDatabaseTestCase, run_cli

from app.core import config as core_config
from app.routers import admin as admin_router
from app.services import model_check
from app.services.model_check import Outcome

PSNC_KEY = "sk-test-psnc-not-a-real-key-0123456789"
OPENROUTER_KEY = "sk-or-v1-test-not-a-real-key-0123456789"
PSNC_CHAT = "https://psnc.example.org/v1/chat/completions"
PSNC_EMBEDDINGS = "https://psnc.example.org/v1/embeddings"
OPENROUTER_CHAT = "https://openrouter.ai/api/v1/chat/completions"
OPENROUTER_EMBEDDINGS = "https://openrouter.ai/api/v1/embeddings"
REPLY = {"choices": [{"index": 0, "message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}]}
VECTOR = {"data": [{"index": 0, "embedding": [0.25, -0.5, 1.0]}]}


class FakeResponse:
    """An answer with a status and a JSON body, or a body that is not JSON."""

    def __init__(self, status: int, body: Any = None, *, not_json: bool = False) -> None:
        self.status_code = status
        self.body = body
        self.not_json = not_json

    def json(self) -> Any:
        if self.not_json:
            raise requests.JSONDecodeError("Expecting value", "<html>", 0)
        return self.body


class FakeSession:
    """Answers each URL as scripted and keeps every request it was given."""

    def __init__(self, answers: Dict[str, Any], sent: List[Dict[str, Any]]) -> None:
        self.answers = answers
        self.sent = sent

    def __enter__(self) -> "FakeSession":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def post(self, url: str, *, headers: Dict[str, str], json: Any, timeout: Any) -> FakeResponse:
        self.sent.append({"url": url, "headers": headers, "json": json, "timeout": timeout})
        answer = self.answers[url]
        if isinstance(answer, BaseException):
            raise answer
        return answer


class ModelCheckTests(unittest.TestCase):
    """The measurements the check takes, and how it names each outcome."""

    def setUp(self) -> None:
        self.sent: List[Dict[str, Any]] = []
        self.answers: Dict[str, Any] = {
            PSNC_CHAT: FakeResponse(200, REPLY),
            PSNC_EMBEDDINGS: FakeResponse(200, VECTOR),
            OPENROUTER_CHAT: FakeResponse(200, REPLY),
            OPENROUTER_EMBEDDINGS: FakeResponse(200, VECTOR),
        }
        self.configure(
            enabled_model_providers_raw="psnc",
            psnc_api_key=PSNC_KEY,
            psnc_api_base_url="https://psnc.example.org",
            psnc_model_name="Qwen3.8-27B",
            use_measured_configuration=True,
            openrouter_api_key=OPENROUTER_KEY,
            model_name="qwen/qwen3.5-flash-02-23",
        )
        self.reached: List[str] = []

        def reach(base_url: str, service: model_check.Service) -> Outcome:
            self.reached.append(base_url)
            return Outcome("pass", 3)

        for replaced in (
            patch.object(model_check, "_new_session", lambda: FakeSession(self.answers, self.sent)),
            patch.object(model_check, "reach", reach),
        ):
            replaced.start()
            self.addCleanup(replaced.stop)

    def configure(self, **values: Any) -> None:
        for name, value in values.items():
            replaced = patch.object(core_config.settings, name, value)
            replaced.start()
            self.addCleanup(replaced.stop)

    def request_to(self, url: str) -> Dict[str, Any]:
        [request] = [request for request in self.sent if request["url"] == url]
        return request

    def check(self, result: Dict[str, Any], key: str) -> Dict[str, Any]:
        [entry] = result["checks"][key]
        return entry

    def test_every_model_in_use_answers_and_the_check_passes(self):
        result = model_check.run_model_check()

        self.assertEqual(result["status"], "pass")
        self.assertEqual(list(result["checks"]), ["psnc:connection", "psnc:chat", "psnc:embedding"])
        self.assertEqual(self.reached, ["https://psnc.example.org"])
        expected = {
            "psnc:connection": ("psnc.example.org:443", "network"),
            "psnc:chat": ("Qwen3.8-27B", "chat model"),
            "psnc:embedding": ("Qwen3-Embedding-0.6B", "embedding model"),
        }
        for key, (component, kind) in expected.items():
            with self.subTest(key=key):
                entry = self.check(result, key)
                self.assertEqual(
                    {name: entry[name] for name in ("componentId", "componentType", "status", "observedUnit")},
                    {"componentId": component, "componentType": kind, "status": "pass", "observedUnit": "ms"},
                )
                self.assertIsInstance(entry["observedValue"], int)
                self.assertNotIn("output", entry)

    def test_the_chat_request_is_the_measured_body_cut_to_a_few_tokens_and_the_key_stays_out_of_the_answer(self):
        result = model_check.run_model_check()

        chat = self.request_to(PSNC_CHAT)
        self.assertEqual(chat["json"], {
            "model": "Qwen3.8-27B",
            "messages": [{"role": "user", "content": model_check.PROMPT}],
            "stream": False,
            "temperature": 0,
            "top_p": 1,
            "max_tokens": 8,
            "chat_template_kwargs": {"enable_thinking": False},
        })
        self.assertEqual(chat["headers"]["Authorization"], f"Bearer {PSNC_KEY}")
        self.assertEqual(chat["timeout"], (5, 20))
        self.assertEqual(self.request_to(PSNC_EMBEDDINGS)["json"], {"model": "Qwen3-Embedding-0.6B", "input": [model_check.PROMPT]})
        self.assertNotIn(PSNC_KEY, json.dumps(result))

    def test_each_failure_is_named_with_what_it_most_likely_means(self):
        cases = [
            (FakeResponse(401, {"error": {"message": f"Invalid key {PSNC_KEY}"}}),
             "Chat request refused: HTTP 401. The PSNC key was refused."),
            (FakeResponse(429, {}), "Chat request refused: HTTP 429. PSNC's limit or budget was reached."),
            (FakeResponse(503, {}), "Chat request refused: HTTP 503. PSNC had a server error."),
            (requests.ConnectionError("connection reset"), "Chat request failed: ConnectionError. No connection to PSNC."),
            (FakeResponse(200, not_json=True),
             "Chat request answered without what it asked for. PSNC's answer is not in the expected form."),
            (FakeResponse(200, {"choices": []}),
             "Chat request answered without what it asked for. PSNC's answer is not in the expected form."),
        ]
        for answer, output in cases:
            with self.subTest(output=output):
                self.answers[PSNC_CHAT] = answer
                result = model_check.run_model_check()
                self.assertEqual((result["status"], self.check(result, "psnc:chat")["status"]), ("fail", "fail"))
                self.assertEqual(self.check(result, "psnc:chat")["output"], output)
                self.assertNotIn(PSNC_KEY, json.dumps(result))

    def test_a_timeout_is_named_with_the_seconds_it_waited(self):
        self.answers[PSNC_EMBEDDINGS] = requests.ReadTimeout("Read timed out. (read timeout=20)")
        result = model_check.run_model_check()
        output = self.check(result, "psnc:embedding")["output"]
        self.assertRegex(output, r"^Embedding request timed out after [0-9.]+ s\. PSNC did not answer in time\.$")
        self.assertEqual(self.check(result, "psnc:chat")["status"], "pass")
        self.assertEqual(result["status"], "fail")

    def test_without_a_key_nothing_is_sent_and_the_setting_is_named(self):
        self.configure(psnc_api_key=None)
        result = model_check.run_model_check()
        self.assertEqual(self.sent, [])
        for key, what in (("psnc:chat", "Chat request"), ("psnc:embedding", "Embedding request")):
            with self.subTest(key=key):
                entry = self.check(result, key)
                self.assertEqual(
                    (entry["status"], entry["observedValue"], entry["output"]),
                    ("fail", 0, f"{what} not sent: PSNC_API_KEY is not set. Check PSNC_API_KEY in the backend's settings."),
                )

    def test_a_slow_answer_passes_with_a_warning(self):
        with patch.object(model_check, "SLOW_MS", -1):
            result = model_check.run_model_check()
        self.assertEqual(result["status"], "warn")
        self.assertRegex(self.check(result, "psnc:chat")["output"], r"^Chat request answered, but only after [0-9.]+ s\. PSNC is slow\.$")

    def test_a_failure_outranks_a_warning(self):
        self.answers[PSNC_EMBEDDINGS] = FakeResponse(500, {})
        with patch.object(model_check, "SLOW_MS", -1):
            result = model_check.run_model_check()
        self.assertEqual((self.check(result, "psnc:chat")["status"], result["status"]), ("warn", "fail"))

    def test_the_embedding_model_is_asked_with_or_without_the_measured_configuration(self):
        """The lookup of published variables asks it too, measured or not."""
        self.configure(use_measured_configuration=False)
        result = model_check.run_model_check()
        self.assertEqual(list(result["checks"]), ["psnc:connection", "psnc:chat", "psnc:embedding"])
        self.assertEqual(sorted(request["url"] for request in self.sent), [PSNC_CHAT, PSNC_EMBEDDINGS])

    def test_psncs_embedding_model_is_asked_wherever_the_lookup_asks_it(self):
        """The lookup asks PSNC whenever it has a key, also where only OpenRouter decomposes."""
        self.configure(enabled_model_providers_raw="openrouter")
        result = model_check.run_model_check()
        self.assertEqual(list(result["checks"]),
                         ["psnc:connection", "psnc:embedding", "openrouter:connection", "openrouter:chat"])
        self.configure(psnc_api_key=None)
        self.assertNotIn("psnc:embedding", model_check.run_model_check()["checks"])

    def test_openrouter_in_use_is_checked_with_its_own_key_and_words(self):
        self.configure(enabled_model_providers_raw="psnc,openrouter", max_tokens=16000)
        self.answers[OPENROUTER_CHAT] = FakeResponse(402, {})
        result = model_check.run_model_check()

        self.assertEqual(list(result["checks"]),
                         ["psnc:connection", "psnc:chat", "psnc:embedding", "openrouter:connection", "openrouter:chat"])
        self.assertEqual(sorted(self.reached), ["https://openrouter.ai/api/v1", "https://psnc.example.org"])
        self.assertEqual(self.check(result, "openrouter:connection")["componentId"], "openrouter.ai:443")
        entry = self.check(result, "openrouter:chat")
        self.assertEqual(
            (entry["componentId"], entry["output"]),
            ("qwen/qwen3.5-flash-02-23", "Chat request refused: HTTP 402. The OpenRouter account has no credit left."),
        )
        request = self.request_to(OPENROUTER_CHAT)
        self.assertEqual(request["headers"]["Authorization"], f"Bearer {OPENROUTER_KEY}")
        self.assertEqual(request["json"]["reasoning"], {"effort": "none"})
        # A run's own limit, so that OpenRouter refusing it shows here; the reply asked for is one word.
        self.assertEqual((request["json"]["model"], request["json"]["max_tokens"]), ("qwen/qwen3.5-flash-02-23", 16000))
        self.assertNotIn(OPENROUTER_KEY, json.dumps(result))

    def test_openrouter_not_in_use_is_not_asked(self):
        self.configure(enabled_model_providers_raw="psnc", openrouter_api_key=None)
        result = model_check.run_model_check()
        self.assertNotIn("openrouter:chat", result["checks"])
        self.assertNotIn(OPENROUTER_CHAT, [request["url"] for request in self.sent])

    def test_psncs_fallback_is_asked_even_when_users_are_not_offered_openrouter(self):
        self.configure(fallback_model_name="qwen/qwen3.8-27b", top_p=1.0, max_tokens=16000)
        result = model_check.run_model_check()

        self.assertEqual(list(result["checks"]), ["psnc:connection", "psnc:chat", "psnc:embedding", "openrouter:connection",
                                                  "openrouter:fallback", "openrouter:embedding"])
        self.assertEqual(result["status"], "pass")
        self.assertEqual(sorted(self.reached), ["https://openrouter.ai/api/v1", "https://psnc.example.org"])
        entry = self.check(result, "openrouter:fallback")
        self.assertEqual((entry["componentId"], entry["componentType"]), ("qwen/qwen3.8-27b", "chat model"))
        request = self.request_to(OPENROUTER_CHAT)
        self.assertEqual(request["json"], {
            "model": "qwen/qwen3.8-27b",
            "messages": [{"role": "user", "content": model_check.PROMPT}],
            "stream": False,
            "temperature": 0,
            "top_p": 1.0,
            "max_tokens": 16000,
            "reasoning": {"effort": "none"},
        })
        self.assertEqual(request["headers"]["Authorization"], f"Bearer {OPENROUTER_KEY}")

    def test_a_fallback_without_a_key_fails_as_the_fallback_would(self):
        self.configure(fallback_model_name="qwen/qwen3.8-27b", openrouter_api_key=None)
        result = model_check.run_model_check()
        entry = self.check(result, "openrouter:fallback")
        self.assertEqual((entry["status"], entry["output"]), (
            "fail", "Chat request not sent: OPENROUTER_API_KEY is not set. Check OPENROUTER_API_KEY in the backend's "
            "settings."))
        self.assertNotIn(OPENROUTER_CHAT, [request["url"] for request in self.sent])

    def test_the_fallback_is_asked_only_where_there_is_one(self):
        """Only the best pipeline on PSNC has a fallback (``pipeline.fallback_route``); OpenRouter is reached once."""
        self.configure(fallback_model_name="qwen/qwen3.8-27b", use_measured_configuration=False)
        self.assertNotIn("openrouter:fallback", model_check.run_model_check()["checks"])
        self.configure(use_measured_configuration=True, enabled_model_providers_raw="psnc,openrouter")
        self.assertEqual(list(model_check.run_model_check()["checks"]), [
            "psnc:connection", "psnc:chat", "psnc:embedding", "openrouter:connection", "openrouter:chat",
            "openrouter:fallback", "openrouter:embedding"])

    def test_the_lookups_embedding_fallback_is_asked_wherever_the_lookup_may_take_it(self):
        """The lookup of published variables falls back to OpenRouter's embedding model, whether or not runs may."""
        self.configure(fallback_model_name="qwen/qwen3.8-27b", use_measured_configuration=False)
        result = model_check.run_model_check()
        self.assertEqual(list(result["checks"]), ["psnc:connection", "psnc:chat", "psnc:embedding",
                                                  "openrouter:connection", "openrouter:embedding"])
        entry = self.check(result, "openrouter:embedding")
        self.assertEqual((entry["componentId"], entry["componentType"], entry["status"]),
                         ("qwen/qwen3-embedding-8b", "embedding model", "pass"))
        request = self.request_to(OPENROUTER_EMBEDDINGS)
        self.assertEqual(request["json"], {"model": "qwen/qwen3-embedding-8b", "input": [model_check.PROMPT]})
        self.assertEqual(request["headers"]["Authorization"], f"Bearer {OPENROUTER_KEY}")
        self.configure(openrouter_api_key=None)
        self.assertNotIn("openrouter:embedding", model_check.run_model_check()["checks"])


class ReachTests(unittest.TestCase):
    """The connection step against sockets on this machine."""

    def listener(self) -> int:
        """A socket that accepts connections and never says a word; its port."""
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.bind(("127.0.0.1", 0))
        server.listen(4)
        self.addCleanup(server.close)
        return server.getsockname()[1]

    def test_a_tls_handshake_that_never_finishes_is_told_apart_from_a_closed_path(self):
        port = self.listener()
        with patch.object(model_check, "CONNECT_TIMEOUT_S", 0.3):
            outcome = model_check.reach(f"https://127.0.0.1:{port}", model_check.PSNC)
        self.assertEqual(outcome.status, "fail")
        self.assertRegex(
            outcome.output or "",
            rf"^TCP connection to 127\.0\.0\.1:{port} opened in \d+ ms, but the TLS handshake did not finish within 0\.3 s\. "
            r"Packets are lost on the path to PSNC, often the large ones, or a firewall holds them\.$",
        )

    def test_a_refused_connection_is_named(self):
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
        probe.close()  # nothing listens there now
        outcome = model_check.reach(f"https://127.0.0.1:{port}", model_check.OPENROUTER)
        self.assertEqual(
            (outcome.status, outcome.output),
            ("fail", f"No TCP connection to 127.0.0.1:{port}: ConnectionRefusedError. The network path to OpenRouter is blocked."),
        )

    def test_a_host_the_dns_does_not_know_is_named(self):
        with patch.object(model_check.socket, "create_connection", side_effect=socket.gaierror(8, "nodename nor servname")):
            outcome = model_check.reach("https://llm.example.invalid", model_check.PSNC)
        self.assertEqual(
            (outcome.status, outcome.output),
            ("fail", "Host llm.example.invalid could not be resolved. The backend's DNS does not know PSNC's host."),
        )

    def test_a_plain_http_url_is_only_connected_to(self):
        port = self.listener()
        outcome = model_check.reach(f"http://127.0.0.1:{port}", model_check.PSNC)
        self.assertEqual((outcome.status, outcome.output), ("pass", None))


RESULT: Dict[str, Any] = {
    "status": "fail",
    "time": "2026-12-05T09:00:00+00:00",
    "checks": {
        "psnc:connection": [{
            "componentId": "llm.hpc.psnc.pl:443",
            "componentType": "network",
            "status": "fail",
            "observedValue": 5004,
            "observedUnit": "ms",
            "time": "2026-12-05T09:00:00+00:00",
            "output": "TCP connection to llm.hpc.psnc.pl:443 opened in 12 ms, but the TLS handshake did not finish within 5 s.",
        }],
        "psnc:chat": [{
            "componentId": "Qwen3.8-27B",
            "componentType": "chat model",
            "status": "pass",
            "observedValue": 412,
            "observedUnit": "ms",
            "time": "2026-12-05T09:00:00+00:00",
        }],
    },
}


class ModelCheckRouteTests(TempDatabaseTestCase):
    """``POST /api/admin/model-check``: the owner alone, audited, in the draft's field names."""

    def setUp(self) -> None:
        super().setUp()
        self.store.init()

    def audited(self) -> List[Dict[str, Any]]:
        return self.rows("SELECT action, status_code, response_payload FROM audit_events WHERE action = 'admin.model_checked'")

    def test_the_owner_runs_the_check_and_the_run_is_audited(self):
        code, out = run_cli("owner", "bind", "--username", "admin")
        self.assertEqual(code, 0, out)
        client = self.client()
        self.login(client, "admin", "admin-password")
        with patch.object(admin_router, "run_model_check", return_value=RESULT) as check:
            response = client.post("/api/admin/model-check")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json(), RESULT)  # the draft's names, and no output where a check passed
        check.assert_called_once_with()
        [event] = self.audited()
        self.assertEqual((event["status_code"], json.loads(event["response_payload"])), (200, RESULT))

    def test_an_admin_who_is_not_the_owner_is_refused_before_any_provider_is_asked(self):
        client = self.client()
        self.login(client, "admin", "admin-password")
        with patch.object(admin_router, "run_model_check", side_effect=AssertionError("a provider was asked")) as check:
            response = client.post("/api/admin/model-check")
        self.assertEqual((response.status_code, response.json().get("reason")), (403, "owner_required"))
        check.assert_not_called()
        self.assertEqual(self.audited(), [])

    def test_a_get_is_not_a_check(self):
        code, out = run_cli("owner", "bind", "--username", "admin")
        self.assertEqual(code, 0, out)
        client = self.client()
        self.login(client, "admin", "admin-password")
        with patch.object(admin_router, "run_model_check", side_effect=AssertionError("a provider was asked")):
            self.assertEqual(client.get("/api/admin/model-check").status_code, 405)


if __name__ == "__main__":
    unittest.main()
