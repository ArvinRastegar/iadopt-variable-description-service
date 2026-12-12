"""Gatus, the one monitoring system (``services.monitor``): what the backend pushes, what the admin page reads from it,
and that the token never shows.

Nothing reaches a real Gatus: it is ``monitor_support``'s fake. Nothing reaches PSNC or OpenRouter either. What runs
push when they finish, fail or go to the fallback is in ``test_fallback.py``; how the breaker tells when an outage of
PSNC begins and ends is in ``test_provider_health.py``.
"""

from __future__ import annotations

import json
import logging
import threading
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any, Dict, List

import pytest
import requests
from increment1_support import TempDatabaseTestCase, run_cli
from monitor_support import TOKEN, URL, Gatus, install, response

from app.core.config import settings
from app.core.provider_keys import REDACTED, without_keys
from app.services import monitor, provider_health

PSNC_URL = "https://psnc.test/v1/chat/completions"
TEST_PUSHES = [(monitor.TEST, False, "A test alert, sent from the admin page."), (monitor.TEST, True, None)]


def status(key: str, group: str, name: str, results: List[Dict[str, Any]], *changes: Dict[str, str]) -> Dict[str, Any]:
    """Gatus's status of one endpoint: its results, the oldest first, and its events, which begin with START."""
    return {"key": key, "group": group, "name": name, "results": results,
            "events": [{"type": "START", "timestamp": "2026-12-06T15:35:48Z"}, *changes]}


SITE = status("i-adopt-service_site", "I-ADOPT service", "Site",
              [{"success": True, "timestamp": "2026-12-08T13:25:47.544810176Z", "duration": 139087334, "errors": None,
                "conditionResults": [{"condition": "[STATUS] == 200", "success": True}]}],
              {"type": "HEALTHY", "timestamp": "2026-12-06T15:35:49.1Z"})
PSNC = status("outside-services_psnc-model-api", "Outside services", "PSNC model API",
              [{"success": True, "timestamp": "2026-12-06T15:35:49.003102969Z", "duration": 1151959167},
               {"success": False, "timestamp": "2026-12-08T13:25:49.003102969Z", "duration": 10003000000,
                "errors": ['Get "https://llm.hpc.psnc.pl/v1/models": context deadline exceeded'],
                "conditionResults": [{"condition": "[CONNECTED] (false) == true", "success": False},
                                     {"condition": "[STATUS] (0) < 500", "success": True}]}],
              {"type": "HEALTHY", "timestamp": "2026-12-06T15:35:49.003102969Z"},
              {"type": "UNHEALTHY", "timestamp": "2026-12-06T15:36:49.5Z"})
RUNS = status(monitor.RUNS_FINISH, "Runs", "Runs finish",
              [{"success": True, "timestamp": "2026-12-08T09:12:03.000000001Z", "duration": 0}],
              {"type": "HEALTHY", "timestamp": "2026-12-08T09:12:03.000000001Z"})
TEST = status(monitor.TEST, "Test", "Alert test",
              [{"success": True, "timestamp": "2026-12-08T10:00:00Z", "duration": 0}],
              {"type": "HEALTHY", "timestamp": "2026-12-08T10:00:00Z"})


def by_key(*statuses: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
    return {each["key"]: each for each in statuses}


@pytest.fixture
def fallback_set(monkeypatch: pytest.MonkeyPatch) -> None:
    """Runs on PSNC's own model have the fallback the owner chose."""
    for name, value in {"use_measured_configuration": True, "psnc_model_name": "Qwen3.8-27B",
                        "fallback_model_name": "qwen/qwen3.8-27b", "openrouter_api_key": "test-openrouter-key"}.items():
        monkeypatch.setattr(settings, name, value)


# ------------------------------------------------------------------------------------------------
# Pushing
# ------------------------------------------------------------------------------------------------


def test_a_result_goes_to_gatus_as_its_external_endpoints_take_it(monkeypatch):
    gatus = install(monkeypatch)
    assert monitor.push(monitor.RUNS_FINISH, False, "A run failed.") is None
    assert monitor.push(monitor.RUNS_FINISH, True, "not sent with a pass") is None
    failed, passed = gatus.requests
    assert failed["url"] == f"{URL}/api/v1/endpoints/runs_runs-finish/external"
    assert (failed["params"], passed["params"]) == ({"success": "false", "error": "A run failed."}, {"success": "true"})
    assert failed["headers"] == {"Authorization": f"Bearer {TOKEN}"} and failed["allow_redirects"] is False


@pytest.mark.parametrize(("answer", "said"), [
    (response(401, text="invalid token"), "Gatus refused the token: MONITOR_TOKEN is not the token Gatus has."),
    (response(404, text="not found"), "Gatus has no check runs_runs-finish: its configuration must list it."),
    (response(302, text=""), "Gatus answered HTTP 302."),
    (requests.ConnectionError(f"Authorization: Bearer {TOKEN} refused"), "Gatus could not be reached (ConnectionError)."),
])
def test_a_push_gatus_did_not_take_says_why_without_the_token(monkeypatch, answer, said):
    install(monkeypatch, answer)
    assert monitor.push(monitor.RUNS_FINISH, True) == said


def test_without_a_monitor_nothing_is_pushed_and_a_failure_is_still_logged(monkeypatch, caplog):
    gatus = Gatus()
    monkeypatch.setattr(monitor, "get_http_session", lambda: gatus)
    with caplog.at_level(logging.WARNING, logger="app.services.monitor"):
        assert monitor.report(monitor.RUNS_FINISH, False, "A run failed.") is None
    assert [record.getMessage() for record in caplog.records] == ["Run check runs_runs-finish failed: A run failed."]
    assert monitor.push(monitor.RUNS_FINISH, True) == monitor.NOT_SET == "MONITOR_URL is not set."
    monkeypatch.setattr(settings, "monitor_url", URL)  # an address alone pushes nothing
    assert monitor.report(monitor.RUNS_FINISH, True) is None
    assert monitor.push(monitor.RUNS_FINISH, True) == monitor.NO_TOKEN == "MONITOR_TOKEN is not set."
    assert gatus.requests == []


def test_a_run_never_waits_for_gatus(monkeypatch):
    release = threading.Event()

    class SlowGatus(Gatus):
        def post(self, url: str, **kwargs: Any) -> Any:
            assert release.wait(5), "the test never let the push finish"
            return super().post(url, **kwargs)

    gatus = install(monkeypatch, gatus=SlowGatus())
    pushed = monitor.report(monitor.RUNS_FINISH, True)
    assert pushed is not None and not pushed.done()  # reported, while the push still waits for Gatus
    release.set()
    assert gatus.pushed() == [(monitor.RUNS_FINISH, True, None)]


@pytest.mark.parametrize(("answer", "said"), [
    (response(401, text="invalid token"), "Gatus refused the token: MONITOR_TOKEN is not the token Gatus has."),
    (UnicodeEncodeError("latin-1", "token\u2019", 5, 6, "ordinal not in range(256)"),
     "UnicodeEncodeError: 'latin-1' codec can't encode character '\\u2019' in position 5: ordinal not in range(256)"),
])
def test_a_push_that_fails_is_logged_and_dropped(monkeypatch, caplog, answer, said):
    gatus = install(monkeypatch, answer)
    with caplog.at_level(logging.WARNING, logger="app.services.monitor"):
        monitor.report(monitor.PSNC_ANSWERS, True)
        assert gatus.pushed() == [(monitor.PSNC_ANSWERS, True, None)]  # one try
    assert [record.getMessage() for record in caplog.records] == [
        f"A run's result for runs_psnc-answers-runs did not reach Gatus: {said}"
    ]


def test_the_monitors_token_is_taken_out_of_every_text(monkeypatch):
    monkeypatch.setattr(settings, "monitor_token", TOKEN)
    assert without_keys(f"token={TOKEN}") == f"token={REDACTED}"


def test_the_owners_test_alert_fails_gatus_test_check_and_passes_it_again(monkeypatch):
    gatus = install(monkeypatch)
    assert monitor.send_test() is None
    assert gatus.pushed() == TEST_PUSHES


# ------------------------------------------------------------------------------------------------
# What the admin page reads
# ------------------------------------------------------------------------------------------------


def test_the_admin_page_reads_each_check_with_its_latest_result_and_when_it_last_changed(monkeypatch):
    gatus = install(monkeypatch, statuses=by_key(SITE, PSNC, TEST, RUNS))
    answer = monitor.checks()
    assert (answer["configured"], answer["problem"]) == (True, None)
    # Gatus's order, without the owner's test check; the run check that no run has pushed to yet comes last.
    assert [check["key"] for check in answer["checks"]] == [SITE["key"], PSNC["key"], RUNS["key"], monitor.PSNC_ANSWERS]
    site, psnc, runs, psnc_answers = answer["checks"]
    assert psnc == {
        "key": PSNC["key"], "group": "Outside services", "name": "PSNC model API", "up": False,
        "since": "2026-12-06T15:36:49+00:00", "checked": "2026-12-08T13:25:49+00:00", "duration_ms": 10003,
        "errors": ['Get "https://llm.hpc.psnc.pl/v1/models": context deadline exceeded'],
        "failed_conditions": ["[CONNECTED] (false) == true"],
    }
    assert (site["up"], site["since"], site["errors"], site["failed_conditions"]) == (True, "2026-12-06T15:35:49+00:00",
                                                                                     [], [])
    assert (runs["up"], runs["checked"], runs["duration_ms"]) == (True, "2026-12-08T09:12:03+00:00", None)
    assert psnc_answers == {"key": monitor.PSNC_ANSWERS, "group": "Runs", "name": "PSNC answers runs", "up": None,
                            "since": None, "checked": None, "duration_ms": None, "errors": [], "failed_conditions": []}
    asked = [(request["url"].removeprefix(URL), request["params"]) for request in gatus.requests]
    assert asked == [("/api/v1/endpoints/statuses", {"page": 1, "pageSize": 1})] + [
        (f"/api/v1/endpoints/{key}/statuses", {"page": 1, "pageSize": 1}) for key in (SITE["key"], PSNC["key"], RUNS["key"])
    ]


def test_without_a_monitor_the_admin_page_says_it_is_not_set_up(monkeypatch):
    assert monitor.checks() == {"configured": False, "problem": None, "checks": []}


@pytest.mark.parametrize(("answers", "said"), [
    ((requests.ConnectTimeout("no answer"),), "Gatus could not be read (ConnectTimeout)."),
    ((response(503, text="down"),), "Gatus answered HTTP 503."),
    ((response(200, text="<html>a proxy's page</html>"),), "Gatus could not be read (JSONDecodeError)."),
    ((response(200, [{"name": "no key"}]),), "Gatus answered in an unknown shape (KeyError)."),
    ((response(200, [{"key": "runs_runs-finish"}]), response(200, ["not a status"])),
     "Gatus answered in an unknown shape (AttributeError)."),
])
def test_checks_gatus_cannot_give_say_why(monkeypatch, answers, said):
    install(monkeypatch, *answers)
    assert monitor.checks() == {"configured": True, "problem": said, "checks": []}


# ------------------------------------------------------------------------------------------------
# An outage of PSNC
# ------------------------------------------------------------------------------------------------


class Refused:
    """A PSNC that cannot be reached."""

    def post(self, url: str, **kwargs: Any) -> Any:
        raise requests.ConnectionError("refused")


class Answers:
    def post(self, url: str, **kwargs: Any) -> Any:
        return SimpleNamespace(status_code=200)


def test_an_outage_of_psnc_is_logged_as_it_begins_and_ends_and_pushes_nothing(monkeypatch, caplog, fallback_set):
    """Requests to PSNC that cannot reach it, as on 2026-12-04: Gatus's own PSNC check posts the outage, so the backend
    only logs it, once as it begins and once as it ends."""
    gatus = install(monkeypatch)
    clock = [1000.0]
    monkeypatch.setattr(provider_health.PSNC, "_clock", lambda: clock[0])
    with caplog.at_level(logging.WARNING, logger="app.pipeline"):
        for _ in range(3):  # the second pauses PSNC; the third, once the pause is over, belongs to the same outage
            with pytest.raises(requests.ConnectionError):
                provider_health.post(Refused(), PSNC_URL, timeout=(5, 20))
            clock[0] += provider_health.PAUSE_S
        provider_health.post(Answers(), PSNC_URL, timeout=(5, 20))
    began, ended = [record.getMessage() for record in caplog.records if record.name == "app.pipeline"]
    assert began.startswith("PSNC can't be reached since ") and began.endswith(
        f"(ConnectionError); it is paused {provider_health.PAUSE_S:g} s at a time, and runs on Qwen3.8-27B go to "
        "qwen/qwen3.8-27b on OpenRouter meanwhile.")
    assert ended.startswith("PSNC answers again, after 4 min out (since ")
    assert gatus.pushed() == []


# ------------------------------------------------------------------------------------------------
# The admin page's routes
# ------------------------------------------------------------------------------------------------


class MonitoringRouteTests(TempDatabaseTestCase):
    """``GET /api/admin/monitoring`` for admins, ``POST /api/admin/alerts/test`` for the owner alone; never the token."""

    def setUp(self) -> None:
        super().setUp()
        self.store.init()
        self.monkeypatch = pytest.MonkeyPatch()
        self.addCleanup(self.monkeypatch.undo)

    def admin(self) -> Any:
        client = self.client()
        self.login(client, "admin", "admin-password")
        return client

    def owner(self) -> Any:
        code, out = run_cli("owner", "bind", "--username", "admin")
        self.assertEqual(code, 0, out)
        return self.admin()

    def audited(self) -> List[Dict[str, Any]]:
        return self.rows("SELECT status_code, response_payload FROM audit_events WHERE action = 'admin.alert_tested'")

    def test_an_admin_who_is_not_the_owner_reads_gatus_checks(self):
        client = self.admin()
        self.assertEqual(client.get("/api/admin/monitoring").json(), {"configured": False, "problem": None, "checks": []})
        install(self.monkeypatch, statuses=by_key(SITE))
        response = client.get("/api/admin/monitoring")
        self.assertEqual(response.status_code, 200)
        self.assertEqual([check["name"] for check in response.json()["checks"]],
                         ["Site", "PSNC answers runs", "Runs finish"])
        self.assertNotIn(TOKEN, response.text)

    def test_the_owners_test_alert_goes_through_gatus_and_is_audited(self):
        client = self.owner()
        gatus = install(self.monkeypatch)
        response = client.post("/api/admin/alerts/test")
        self.assertEqual((response.status_code, response.json()), (200, {"sent": True}))
        self.assertEqual(gatus.pushed(), TEST_PUSHES)
        [event] = self.audited()
        self.assertEqual((event["status_code"], json.loads(event["response_payload"])), (200, {"sent": True, "detail": None}))

    def test_a_test_alert_gatus_did_not_take_says_why_without_the_token(self):
        client = self.owner()
        self.assertEqual(client.post("/api/admin/alerts/test").json(), {"sent": False, "detail": "MONITOR_URL is not set."})
        gatus = install(self.monkeypatch, response(401, text="invalid token"))
        self.assertEqual(client.post("/api/admin/alerts/test").json(),
                         {"sent": False, "detail": "Gatus refused the token: MONITOR_TOKEN is not the token Gatus has."})
        self.assertEqual(len(gatus.requests), 1)  # the test check is not passed again
        self.assertNotIn(TOKEN, json.dumps(self.audited()))

    def test_an_admin_who_is_not_the_owner_cannot_send_a_test_alert(self):
        gatus = install(self.monkeypatch)
        response = self.admin().post("/api/admin/alerts/test")
        self.assertEqual((response.status_code, response.json().get("reason")), (403, "owner_required"))
        self.assertEqual((gatus.requests, self.audited()), ([], []))


# ------------------------------------------------------------------------------------------------
# Gatus's own check of PSNC holds PSNC back (the owner, 2026-12-12)
# ------------------------------------------------------------------------------------------------


def psnc_check(success: bool, seconds_ago: float) -> Dict[str, Any]:
    """Gatus's status of its check of PSNC, with one result this many seconds old, its time in nanoseconds."""
    moment = (datetime.now(timezone.utc) - timedelta(seconds=seconds_ago)).strftime("%Y-%m-%dT%H:%M:%S.%f")
    result: Dict[str, Any] = {"success": success, "timestamp": f"{moment}123Z", "duration": 10003000000}
    if not success:
        result.update(errors=['Get "https://llm.hpc.psnc.pl/v1/models": context deadline exceeded'],
                      conditionResults=[{"condition": "[CONNECTED] (false) == true", "success": False}])
    return status(monitor.PSNC_CHECK, "Outside services", "PSNC model API", [result])


@pytest.fixture
def watched_up(monkeypatch: pytest.MonkeyPatch) -> None:
    """The last read found PSNC's check passing, as at the start."""
    monkeypatch.setattr(monitor, "_watched", "up")


def test_a_fresh_failure_of_gatus_check_holds_psnc_back_and_is_logged_once(monkeypatch, caplog, watched_up):
    gatus = install(monkeypatch, statuses=by_key(psnc_check(False, 30)))
    with caplog.at_level(logging.INFO, logger="app.services.monitor"):
        monitor.read_psnc()
        monitor.read_psnc()
    assert provider_health.PSNC.paused()
    reason = provider_health.PSNC.health().reason
    assert reason.startswith("Gatus's check of PSNC failed at ") and reason.endswith(
        ': Get "https://llm.hpc.psnc.pl/v1/models": context deadline exceeded.')
    assert [record.getMessage() for record in caplog.records] == [
        f"{reason} Requests go to the fallback without trying PSNC until the check passes."]
    assert [request["url"].removeprefix(URL) for request in gatus.requests] == [
        f"/api/v1/endpoints/{monitor.PSNC_CHECK}/statuses"] * 2


def test_a_passing_check_lifts_the_hold_and_says_so(monkeypatch, caplog, watched_up):
    gatus = install(monkeypatch, statuses=by_key(psnc_check(False, 30)))
    monitor.read_psnc()
    gatus.statuses = by_key(psnc_check(True, 10))
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.services.monitor"):
        monitor.read_psnc()
    assert not provider_health.PSNC.paused()
    assert [record.getMessage() for record in caplog.records] == ["Gatus's check of PSNC passes again: requests go to PSNC."]


def test_a_failure_older_than_three_rounds_holds_nothing(monkeypatch, watched_up):
    install(monkeypatch, statuses=by_key(psnc_check(False, monitor.FRESH_S + 5)))
    monitor.read_psnc()
    assert not provider_health.PSNC.paused()


def test_a_check_that_cannot_be_read_lifts_the_hold_and_the_breaker_decides(monkeypatch, caplog, watched_up):
    gatus = install(monkeypatch, statuses=by_key(psnc_check(False, 30)))
    monitor.read_psnc()
    gatus.answers = [requests.ConnectTimeout("no answer")]
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="app.services.monitor"):
        monitor.read_psnc()
    assert not provider_health.PSNC.paused()
    assert [record.getMessage() for record in caplog.records] == [
        "Gatus's check of PSNC could not be read (ConnectTimeout): PSNC's breaker decides alone."]


def test_without_a_monitor_nothing_watches_psnc(monkeypatch):
    monkeypatch.setattr(monitor, "_watcher", None)
    monitor.watch_psnc()
    assert monitor._watcher is None


def test_the_watcher_reads_at_once_and_stopping_it_lifts_the_hold(monkeypatch):
    gatus = install(monkeypatch, statuses=by_key(psnc_check(False, 30)))
    monkeypatch.setattr(monitor, "_watcher", None)
    read = threading.Event()
    real_read = monitor.read_psnc

    def read_and_tell() -> None:
        real_read()
        read.set()

    monkeypatch.setattr(monitor, "read_psnc", read_and_tell)
    monitor.watch_psnc()
    try:
        assert read.wait(5)
        assert provider_health.PSNC.paused()
    finally:
        monitor.stop_watching()
    assert not provider_health.PSNC.paused()
    assert not monitor._watcher.is_alive()
    assert len(gatus.requests) == 1
