"""The admin dashboard's figures: its average latency follows recent actions, a failure counts once, and no payload is
read for them.

A plain mean over the last 5000 audit events hardly moves when the service gets slower or faster, so each event weighs
half as much as the one ``LATENCY_HALF_LIFE_ACTIONS`` newer. Fully offline.
"""

from __future__ import annotations

import tracemalloc

from app.auth import LATENCY_HALF_LIFE_ACTIONS, NOBODY, AuthStore, recency_weighted_average
from app.schemas.responses import AuditResponse
from database_support import BOOTSTRAP


def test_a_value_weighs_half_as_much_as_the_one_a_half_life_newer():
    assert recency_weighted_average([]) == 0
    assert recency_weighted_average([500] * 50) == 500
    assert recency_weighted_average([900, 300], half_life=1) == 700  # weights 1 and 1/2: (900 + 150) / 1.5


def test_the_last_half_life_of_actions_carries_half_the_weight():
    values = [30_000] * LATENCY_HALF_LIFE_ACTIONS + [100] * 4000  # newest first
    assert round(sum(values) / len(values)) < 300  # what a plain mean would show
    assert abs(recency_weighted_average(values) - 15_050) <= 5


def new_store(tmp_path, monkeypatch):
    for name, value in BOOTSTRAP.items():  # an empty database starts only with a first admin
        monkeypatch.setenv(name, value)
    store = AuthStore(db_path=tmp_path / "auth.db", enabled=True, session_secret="x", cookie_secure=False)
    store.init()
    return store


def dashboard_average(tmp_path, monkeypatch, latencies_oldest_first):
    store = new_store(tmp_path, monkeypatch)
    for latency in latencies_oldest_first:
        store.audit_event(action="decompose", user=NOBODY, status_code=200, latency_ms=latency)
    stats = store.stats()
    assert stats["event_count_30d"] == len(latencies_oldest_first)
    return stats["average_latency_ms_30d"]


def test_the_dashboard_figure_follows_the_newest_events(tmp_path, monkeypatch):
    plain_mean = round((3 * 30_000 + 30 * 100) / 33)
    slow_lately = dashboard_average(tmp_path / "a", monkeypatch, [100] * 30 + [30_000] * 3)
    fast_lately = dashboard_average(tmp_path / "b", monkeypatch, [30_000] * 3 + [100] * 30)
    assert slow_lately > plain_mean > fast_lately


def test_a_failure_counts_once_however_it_is_stored(tmp_path, monkeypatch):
    store = new_store(tmp_path, monkeypatch)
    store.audit_event(action="decompose", user=NOBODY, status_code=500, error="No answer.")
    store.audit_event(action="decompose", user=NOBODY, status_code=400)
    store.audit_event(action="decompose", user=NOBODY, error="No answer.")
    store.audit_event(action="decompose", user=NOBODY, status_code=200)
    assert store.stats()["failures_30d"] == 3


def test_the_figures_stand_whatever_an_event_names_as_its_model(tmp_path, monkeypatch):
    """Any signed-in account can post an event with any metadata."""
    store = new_store(tmp_path, monkeypatch)
    store.audit_event(action="frontend.visualize", user=NOBODY, status_code=200, metadata={"model_provider": 5})
    assert store.stats()["model_usage_30d"] == {"5": 1}


def test_an_event_nested_too_deep_for_an_answer_does_not_take_the_activity_list_down(tmp_path, monkeypatch):
    deep: dict = {}
    for _ in range(300):
        deep = {"a": deep}
    store = new_store(tmp_path, monkeypatch)
    store.audit_event(action="frontend.visualize", user=NOBODY, status_code=200, metadata=deep)
    listed = AuditResponse(events=store.get_audit_events()).model_dump_json()
    assert '"action":"frontend.visualize"' in listed and '"metadata_json":{}' in listed


def test_the_figures_are_read_without_the_events_payloads(tmp_path, monkeypatch):
    store = new_store(tmp_path, monkeypatch)
    for _ in range(20):
        store.audit_event(action="frontend.visualize", user=NOBODY, status_code=200, request_payload="x" * 1_000_000)
    tracemalloc.start()
    try:
        assert store.stats()["events_by_action_30d"] == {"frontend.visualize": 20}
        assert tracemalloc.get_traced_memory()[1] < 1_000_000  # not one payload, let alone twenty
    finally:
        tracemalloc.stop()
