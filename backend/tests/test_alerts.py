"""Alerts to the team's chat (``services.alerts``): what is posted, when, and that the webhook's URL never shows.

Nothing reaches a real webhook: the chat is ``alerts_support``'s fake. Nothing reaches PSNC or OpenRouter either.
What a run tells the chat when it goes to the fallback is in ``test_fallback.py``; how the breaker tells when an
outage begins and ends is in ``test_provider_health.py``.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List

import pytest
import requests
from alerts_support import HOOK, HOST, URL, Webhook, heading, install
from increment1_support import TempDatabaseTestCase, run_cli

from app import pipeline
from app.core.config import settings
from app.core.provider_keys import REDACTED, without_keys
from app.services import alerts, provider_health
from app.services.provider_health import Change

BACKEND = Path(__file__).resolve().parents[1]
SINCE =datetime(2026, 12, 5, 13, 16, 2, tzinfo=timezone.utc)
PSNC_URL = "https://psnc.test/v1/chat/completions"
FELL_BACK = (f"⚠️ **A run went to the fallback**: PSNC gave no usable answer for a run on Qwen3.8-27B, so it went on "
             f"with qwen/qwen3.8-27b on OpenRouter (2026-12-05 14:03 UTC, `{HOST}`). Such runs are posted at most once "
             f"an hour; the admin page's model usage counts them all.")
FAILED = (f"🔴 **A run failed on the fallback**: qwen/qwen3.8-27b on OpenRouter gave no usable answer, so the user got "
          f"an error (2026-12-05 14:03 UTC, `{HOST}`). Such failures are posted at most once an hour.")


@pytest.fixture
def fallback_set(monkeypatch: pytest.MonkeyPatch) -> None:
    """Runs on PSNC's own model have the fallback the owner chose."""
    for name, value in {"use_measured_configuration": True, "psnc_model_name": "Qwen3.8-27B",
                        "fallback_model_name": "qwen/qwen3.8-27b", "openrouter_api_key": "test-openrouter-key"}.items():
        monkeypatch.setattr(settings, name, value)


# ------------------------------------------------------------------------------------------------
# Posting
# ------------------------------------------------------------------------------------------------


def test_an_alert_goes_to_the_webhook_as_mattermost_takes_it(monkeypatch):
    chat = install(monkeypatch)
    alerts.tell("PSNC is **down**")
    assert chat.texts() == ["PSNC is **down**"]
    assert chat.posts == [
        {"url": URL, "json": {"text": "PSNC is **down**"}, "timeout": alerts.POST_TIMEOUT_S, "allow_redirects": False}
    ]


def test_a_webhook_that_redirects_counts_as_failed(monkeypatch):
    """A redirected POST goes on as a GET without its text, which a chat may answer with 200: the alert would be lost
    while the test alert said it was sent. The new address is not told, since it may hold the hook's id."""
    chat = install(monkeypatch, SimpleNamespace(status_code=301), SimpleNamespace(status_code=308))
    for status in (301, 308):
        assert alerts.send("taken?") == (f"The webhook answered HTTP {status}, a redirect, which is not followed: set "
                                         "ALERT_WEBHOOK_URL to the address it points to.")
    assert [post["allow_redirects"] for post in chat.posts] == [False, False]


def test_the_webhooks_path_is_taken_out_of_every_text_the_service_logs_or_shows(monkeypatch):
    """The path names the hook, and the HTTP library's debug lines name a request by its path alone; the host stays."""
    line = f'https://chat.example.org:443 "POST /hooks/{HOOK} HTTP/1.1" 200 2'
    monkeypatch.setattr(settings, "alert_webhook_url", f" {URL} ")
    assert without_keys(line) == f'https://chat.example.org:443 "POST {REDACTED} HTTP/1.1" 200 2'
    assert without_keys(f"{URL}, the hook {HOOK}") == f"https://chat.example.org{REDACTED}, the hook {REDACTED}"
    assert without_keys("the hooks of chat.example.org") == "the hooks of chat.example.org"
    monkeypatch.setattr(settings, "alert_webhook_url", f"https://chat.example.org/hooks/{HOOK}?channel=alerts")
    assert without_keys(f"POST /hooks/{HOOK}?channel=alerts") == f"POST {REDACTED}"
    monkeypatch.setattr(settings, "alert_webhook_url", "")
    assert without_keys(line) == line


def test_at_debug_the_servers_log_holds_no_part_of_the_webhooks_path():
    """As the server runs at ``IADOPT_LOG_LEVEL=DEBUG``: the HTTP library logs each request's path. One post to a chat
    on this machine is taken, one cannot connect; no part of the path reaches the log, nor anything else written."""
    code = f"""
import http.server, os, socket, threading

class Chat(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"ok")

    def log_message(self, *args):
        pass

chat = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Chat)
threading.Thread(target=chat.serve_forever, daemon=True).start()
closed = socket.socket()
closed.bind(("127.0.0.1", 0))
closed_port = closed.getsockname()[1]
closed.close()
os.environ["ALERT_WEBHOOK_URL"] = f"http://127.0.0.1:{{chat.server_port}}/hooks/{HOOK}"
from uvicorn.config import Config
Config("app.main:app")
import app.main
from app.core.config import settings
from app.services import alerts
print(alerts.send("taken"))
settings.alert_webhook_url = f"http://127.0.0.1:{{closed_port}}/hooks/{HOOK}"
alerts.tell("not taken")
alerts.flush()
"""
    env = {**os.environ, "ALERT_WEBHOOK_URL": "", "PSNC_API_KEY": "", "OPENROUTER_API_KEY": "",
           "IADOPT_LOG_LEVEL": "DEBUG", "PYTHONPATH": str(BACKEND)}
    done = subprocess.run([sys.executable, "-W", "ignore", "-c", code], env=env, cwd=BACKEND, capture_output=True,
                          text=True, timeout=120)
    assert done.returncode == 0, done.stderr
    assert done.stdout == "None\n"
    assert HOOK not in done.stdout + done.stderr
    assert f'"POST {REDACTED} HTTP/1.' in done.stderr, done.stderr  # the HTTP library's line for the post taken
    assert "The alert was not posted: The webhook could not be reached (ConnectionError)." in done.stderr


def test_with_alerts_off_nothing_is_posted_and_the_alert_is_still_logged(monkeypatch, caplog):
    chat = Webhook()
    monkeypatch.setattr(alerts, "get_http_session", lambda: chat)
    assert not alerts.configured()
    with caplog.at_level(logging.WARNING, logger="app.services.alerts"):
        assert alerts.tell("PSNC is down") is None
    assert chat.texts() == []
    assert [record.getMessage() for record in caplog.records] == ["Alert: PSNC is down"]
    assert alerts.send("PSNC is down") == alerts.NOT_SET == "ALERT_WEBHOOK_URL is not set."
    assert alerts.send_test() == alerts.NOT_SET and chat.posts == []


def test_a_post_that_fails_is_logged_without_any_part_of_the_url(monkeypatch, caplog):
    """A refused or unreachable webhook is named by the HTTP status or the error's class: an error's message, as
    requests writes it, quotes the URL, and whoever has the URL can post to the channel."""
    leaky = requests.ConnectionError(
        f"HTTPSConnectionPool(host='chat.example.org', port=443): Max retries exceeded with url: /hooks/{HOOK}")
    chat = install(monkeypatch, SimpleNamespace(status_code=404), leaky)
    with caplog.at_level(logging.WARNING, logger="app.services.alerts"):
        alerts.tell("first")
        alerts.tell("second")
        assert chat.texts() == ["first", "second"]
    assert [record.getMessage() for record in caplog.records if "not posted" in record.getMessage()] == [
        "The alert was not posted: The webhook answered HTTP 404.",
        "The alert was not posted: The webhook could not be reached (ConnectionError).",
    ]
    assert HOOK not in caplog.text and "chat.example.org" not in caplog.text
    chat.answers = [requests.exceptions.InvalidURL(f"Invalid URL {URL!r}")]
    assert alerts.send("third") == "The webhook could not be reached (InvalidURL)."


def test_a_run_never_waits_for_its_alert(monkeypatch):
    release = threading.Event()

    class SlowWebhook(Webhook):
        def post(self, url: str, **kwargs: Any) -> Any:
            assert release.wait(5), "the test never let the post finish"
            return super().post(url, **kwargs)

    chat = install(monkeypatch, chat=SlowWebhook())
    sent = alerts.tell("PSNC is down")
    assert sent is not None and not sent.done()  # told, while the post still waits for the webhook
    release.set()
    assert chat.texts() == ["PSNC is down"]


def test_alerts_about_runs_go_out_once_an_hour_at_most_each_kind_on_its_own(monkeypatch):
    chat = install(monkeypatch)
    clock = [0.0]
    monkeypatch.setattr(alerts.THROTTLE, "clock", lambda: clock[0])
    alerts.fell_back(psnc_model="Qwen3.8-27B", fallback_model="qwen/qwen3.8-27b")
    clock[0] = 3599
    alerts.fell_back(psnc_model="Qwen3.8-27B", fallback_model="qwen/qwen3.8-27b")  # within the hour
    alerts.fallback_failed(fallback_model="qwen/qwen3.8-27b")  # the first of its kind
    clock[0] = 3600
    alerts.fell_back(psnc_model="Qwen3.8-27B", fallback_model="qwen/qwen3.8-27b")
    alerts.fallback_failed(fallback_model="qwen/qwen3.8-27b")  # its hour is not over
    assert chat.texts() == [FELL_BACK, FAILED, FELL_BACK]


@pytest.mark.parametrize("seconds, written", [
    (1, "1 min"), (89, "1 min"), (120, "2 min"), (3599, "1 h"), (7500, "2 h 5 min"), (86400, "1 d"), (93600, "1 d 2 h"),
])
def test_durations_are_written_to_the_minute(seconds, written):
    assert alerts.duration(seconds) == written


# ------------------------------------------------------------------------------------------------
# PSNC's outages
# ------------------------------------------------------------------------------------------------


def test_an_outage_of_psnc_says_since_when_why_and_what_runs_do_meanwhile(monkeypatch, fallback_set):
    chat = install(monkeypatch)
    pipeline._psnc_changed(Change("PSNC", False, SINCE, "TLS handshake timed out", 120))
    assert chat.texts() == [
        f"🔴 **PSNC can't be reached** from the I-ADOPT backend (`{HOST}`) since 2026-12-05 13:16 UTC; the last "
        "request: TLS handshake timed out. The backend tries again every 2 min. Runs on Qwen3.8-27B go to "
        "qwen/qwen3.8-27b on OpenRouter meanwhile; runs on PSNC's other models fail."
    ]


def test_without_a_fallback_the_outage_says_that_runs_on_psnc_fail(monkeypatch, fallback_set):
    monkeypatch.setattr(settings, "fallback_model_name", "")
    chat = install(monkeypatch)
    pipeline._psnc_changed(Change("PSNC", False, SINCE, "ConnectionError", 120))
    [text] = chat.texts()
    assert text.endswith(
        "The backend tries again every 2 min. Runs on PSNC fail meanwhile: there is no fallback (FALLBACK_MODEL_NAME, "
        "OPENROUTER_API_KEY).")


def test_the_end_of_an_outage_says_how_long_it_lasted(monkeypatch):
    chat = install(monkeypatch)
    pipeline._psnc_changed(Change("PSNC", True, SINCE, "ConnectionError", 120, lasted_s=47 * 60 + 25))
    assert chat.texts() == [
        f"🟢 **PSNC answers again**: the I-ADOPT backend (`{HOST}`) reached it at 2026-12-05 14:03 UTC, after 47 min "
        "out (since 2026-12-05 13:16 UTC)."
    ]


class Refused:
    """A PSNC that cannot be reached."""

    def post(self, url: str, **kwargs: Any) -> Any:
        raise requests.ConnectionError("refused")


class Answers:
    def post(self, url: str, **kwargs: Any) -> Any:
        return SimpleNamespace(status_code=200)


def test_the_breaker_in_front_of_psnc_tells_the_chat_when_an_outage_begins_and_when_it_ends(monkeypatch, fallback_set):
    """Requests to PSNC that cannot reach it, as on 2026-12-04: one post when the outage begins, none for the tries
    after each pause, one when PSNC answers again."""
    chat = install(monkeypatch)
    clock = [1000.0]
    monkeypatch.setattr(provider_health.PSNC, "_clock", lambda: clock[0])
    for _ in range(3):  # the second pauses PSNC; the third, once the pause is over, belongs to the same outage
        with pytest.raises(requests.ConnectionError):
            provider_health.post(Refused(), PSNC_URL, timeout=(5, 20))
        clock[0] += provider_health.PAUSE_S
    provider_health.post(Answers(), PSNC_URL, timeout=(5, 20))
    began, ended = chat.texts()
    assert (heading(began), heading(ended)) == ("PSNC can't be reached", "PSNC answers again")
    assert "the last request: ConnectionError." in began and "after 4 min out" in ended


# ------------------------------------------------------------------------------------------------
# The owner's admin page
# ------------------------------------------------------------------------------------------------


class AlertRouteTests(TempDatabaseTestCase):
    """``GET /api/admin/alerts`` and ``POST /api/admin/alerts/test``: the owner alone, and never the URL."""

    def setUp(self) -> None:
        super().setUp()
        self.store.init()
        self.monkeypatch = pytest.MonkeyPatch()
        self.addCleanup(self.monkeypatch.undo)

    def owner(self) -> Any:
        code, out = run_cli("owner", "bind", "--username", "admin")
        self.assertEqual(code, 0, out)
        client = self.client()
        self.login(client, "admin", "admin-password")
        return client

    def audited(self) -> List[Dict[str, Any]]:
        return self.rows("SELECT status_code, response_payload FROM audit_events WHERE action = 'admin.alert_tested'")

    def test_the_owner_sees_whether_alerts_are_on_and_never_the_url(self):
        client = self.owner()
        self.assertEqual(client.get("/api/admin/alerts").json(), {"configured": False})
        install(self.monkeypatch)
        response = client.get("/api/admin/alerts")
        self.assertEqual(response.json(), {"configured": True})
        self.assertNotIn(HOOK, response.text)

    def test_the_owners_test_alert_is_posted_now_and_audited(self):
        client = self.owner()
        chat = install(self.monkeypatch)
        response = client.post("/api/admin/alerts/test")
        self.assertEqual((response.status_code, response.json()), (200, {"sent": True}))
        self.assertEqual(chat.posts[0]["json"]["text"],
                         f"✅ **Test alert** from the I-ADOPT backend (`{HOST}`), sent from the admin page at "
                         "2026-12-05 14:03 UTC.")
        [event] = self.audited()
        self.assertEqual((event["status_code"], json.loads(event["response_payload"])), (200, {"sent": True, "detail": None}))

    def test_a_test_alert_that_did_not_arrive_says_why_without_the_url(self):
        client = self.owner()
        self.assertEqual(client.post("/api/admin/alerts/test").json(),
                         {"sent": False, "detail": "ALERT_WEBHOOK_URL is not set."})
        install(self.monkeypatch, requests.ConnectionError(f"Max retries exceeded with url: /hooks/{HOOK}"))
        response = client.post("/api/admin/alerts/test")
        self.assertEqual(response.json(), {"sent": False, "detail": "The webhook could not be reached (ConnectionError)."})
        self.assertNotIn(HOOK, json.dumps(self.audited()))

    def test_an_admin_who_is_not_the_owner_is_refused_and_nothing_is_posted(self):
        chat = install(self.monkeypatch)
        client = self.client()
        self.login(client, "admin", "admin-password")
        for response in (client.get("/api/admin/alerts"), client.post("/api/admin/alerts/test")):
            self.assertEqual((response.status_code, response.json().get("reason")), (403, "owner_required"))
        self.assertEqual((chat.posts, self.audited()), ([], []))
