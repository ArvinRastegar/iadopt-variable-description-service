"""Gatus, the one monitoring system: what the backend pushes to it, and what the admin page reads from it (D-062).

Gatus runs beside the backend (``MONITOR_URL``), with its checks in its own configuration. It checks
the site, the backend and the outside services itself, keeps their history, and alone posts to the team's chat: when a
check fails, and again when it passes. Two things only the backend sees reach it as results the backend pushes, each
to a check of its own (Gatus's external endpoints, with ``MONITOR_TOKEN`` as bearer token):

* :data:`PSNC_ANSWERS` fails when PSNC answered a run with nothing usable, so the run went on with the fallback, and
  passes when a run that could have gone there got its result from PSNC. A run while PSNC is paused pushes nothing:
  Gatus's own PSNC check sees that outage.
* :data:`RUNS_FINISH` fails when a run failed on the fallback, so its user got an error, and passes when a run finished.

Gatus posts at a pushed failure and "resolved" at the next pass. A failure names the models, never what the run was
about. Pushes go out one by one from a background thread, with one try (:data:`TIMEOUT_S`): a run never waits for one,
and one that fails is logged and dropped. Gatus answers a push once it has posted, so the owner's test alert
(:func:`send_test`) learns that Gatus took it, not that the chat did.

The admin page's Monitoring card reads every check, with its latest result, from Gatus's read-only API (:func:`checks`).
And every :data:`WATCH_S` seconds the backend reads Gatus's own check of PSNC (:func:`watch_psnc`): while it fails, PSNC's
breaker holds requests back, so runs go to the fallback without trying PSNC (``provider_health``, the owner,
2026-12-12).

Depends on ``core.config`` and ``clients.http``.
"""

from __future__ import annotations

import logging
import re
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import requests

from ..clients.http import get_http_session
from ..core.config import settings
from . import provider_health

logger = logging.getLogger(__name__)

TIMEOUT_S = (3, 15)
"""Seconds to connect to Gatus, and for each read of its answer to a push: Gatus answers a push once it has posted."""

READ_TIMEOUT_S = (3, 5)
"""The same for each read of the checks, which Gatus answers from its store while the admin page's card waits."""

PSNC_ANSWERS = "runs_psnc-answers-runs"
"""The check that PSNC answers the runs that could go to the fallback."""

RUNS_FINISH = "runs_runs-finish"
"""The check that runs finish, failed when one failed on the fallback."""

TEST = "test_alert-test"
"""The check the owner's test alert fails and passes again; the admin page leaves it out."""

PSNC_CHECK = "outside-services_psnc-model-api"
"""Gatus's own check of PSNC from the cluster, every minute ("PSNC model API" in the group "Outside services")."""

WATCH_S = 30
"""How often the backend reads :data:`PSNC_CHECK` (:func:`watch_psnc`)."""

FRESH_S = 180
"""How old the check's latest result may be to count: three of Gatus's one-minute rounds."""

HOLD_S = 2 * WATCH_S + 5
"""How long a failing result holds PSNC back unless the next read renews or lifts it: a watcher that stopped lifts
the hold within about a minute."""

PUSHED: Dict[str, Tuple[str, str]] = {PSNC_ANSWERS: ("Runs", "PSNC answers runs"), RUNS_FINISH: ("Runs", "Runs finish")}
"""Group and name of the checks runs push to, as Gatus's configuration has them. Gatus lists one only after its
first result, so the admin page lists them from here until then. A key is ``<group>_<name>`` as Gatus writes it."""

NOT_SET = "MONITOR_URL is not set."
"""Why nothing was pushed or read when the monitor is not set up."""

NO_TOKEN = "MONITOR_TOKEN is not set."
"""Why nothing was pushed without a token."""

_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="monitor")


def configured() -> bool:
    """Whether the monitor is set up: ``MONITOR_URL`` is set."""
    return bool(_url())


def _url() -> str:
    return settings.monitor_url.strip().rstrip("/")


def _token() -> str:
    return (settings.monitor_token or "").strip()


def push(key: str, ok: bool, error: str = "") -> Optional[str]:
    """Push one result to a check of Gatus now and wait for its answer.

    Args:
        key: The check, such as :data:`RUNS_FINISH`.
        ok: Whether it passed.
        error: What went wrong, when it failed.

    Returns:
        ``None`` once Gatus took it; else what went wrong, which never holds the token.
    """
    if not _url():
        return NOT_SET
    if not _token():
        return NO_TOKEN
    params = {"success": "true" if ok else "false", **({"error": error} if not ok and error else {})}
    try:
        response = get_http_session().post(
            f"{_url()}/api/v1/endpoints/{quote(key)}/external",
            params=params,
            headers={"Authorization": f"Bearer {_token()}"},
            timeout=TIMEOUT_S,
            allow_redirects=False,
        )
    except requests.RequestException as problem:
        return f"Gatus could not be reached ({type(problem).__name__})."
    status = response.status_code
    if status == 401:
        return "Gatus refused the token: MONITOR_TOKEN is not the token Gatus has."
    if status == 404:
        return f"Gatus has no check {key}: its configuration must list it."
    if not 200 <= status < 300:
        return f"Gatus answered HTTP {status}."
    return None


def _push_logged(key: str, ok: bool, error: str) -> None:
    try:
        problem = push(key, ok, error)
    except Exception as unexpected:  # the background thread's end, where nothing else would see it
        problem = f"{type(unexpected).__name__}: {unexpected}"
    if problem is not None:
        logger.warning("A run's result for %s did not reach Gatus: %s", key, problem)


def report(key: str, ok: bool, error: str = "") -> Optional[Future[None]]:
    """Push a run's result to a check of Gatus in the background, and log a failure; without a monitor, only log it.

    Args:
        key: :data:`PSNC_ANSWERS` or :data:`RUNS_FINISH`.
        ok: Whether it passed.
        error: What went wrong, when it failed; it names models, never what the run was about.

    Returns:
        What finishes once it was pushed or dropped; ``None`` when nothing is pushed.
    """
    if not ok:
        logger.warning("Run check %s failed: %s", key, error)
    if not (_url() and _token()):
        return None
    return _executor.submit(_push_logged, key, ok, error)


def flush(timeout_s: float = 2 * sum(TIMEOUT_S)) -> None:
    """Wait until every result reported so far was pushed or dropped: they go out in order, one by one."""
    _executor.submit(lambda: None).result(timeout=timeout_s)


def send_test() -> Optional[str]:
    """Fail Gatus's test check and pass it again now, so that it posts twice to the team's chat; wait for Gatus.

    Returns:
        ``None`` once Gatus took both; else what went wrong, which never holds the token.
    """
    problem = push(TEST, False, "A test alert, sent from the admin page.")
    return problem if problem is not None else push(TEST, True)


def checks() -> Dict[str, Any]:
    """Read every check of Gatus with its latest result, for the admin page (``GET /api/admin/monitoring``).

    Returns:
        The ``MonitoringResponse``-shaped dict: whether the monitor is set up, why the checks could not be read, and
        the checks in Gatus's order, the owner's test check left out.
    """
    if not _url():
        return {"configured": False, "problem": None, "checks": []}
    try:
        keys = [status["key"] for status in _get("/api/v1/endpoints/statuses", page=1, pageSize=1)]
        shown = [_check(_get(f"/api/v1/endpoints/{quote(key)}/statuses", page=1, pageSize=1)) for key in keys
                 if key != TEST]
    except requests.HTTPError as problem:
        status = problem.response.status_code if problem.response is not None else "?"
        return {"configured": True, "problem": f"Gatus answered HTTP {status}.", "checks": []}
    except requests.RequestException as problem:  # JSONDecodeError too
        return {"configured": True, "problem": f"Gatus could not be read ({type(problem).__name__}).", "checks": []}
    except (AttributeError, KeyError, TypeError, ValueError) as problem:
        return {"configured": True, "problem": f"Gatus answered in an unknown shape ({type(problem).__name__}).",
                "checks": []}
    listed = set(keys)
    shown += [_no_result(key) for key in PUSHED if key not in listed]
    return {"configured": True, "problem": None, "checks": shown}


def psnc_verdict(now: Optional[datetime] = None) -> Optional[str]:
    """Why Gatus's latest check of PSNC failed, when it failed at most :data:`FRESH_S` seconds ago; else ``None``.

    A Gatus that cannot be read raises ``requests.RequestException`` (``JSONDecodeError`` too), one that answers in an
    unknown shape ``AttributeError``, ``KeyError``, ``TypeError`` or ``ValueError``, as in :func:`checks`.

    Args:
        now: The time to judge the result's age by; ``None`` for now.
    """
    status = _get(f"/api/v1/endpoints/{quote(PSNC_CHECK)}/statuses", page=1, pageSize=1)
    results: List[Dict[str, Any]] = status.get("results") or []
    latest = results[-1] if results else None  # Gatus lists the oldest first
    if latest is None or latest["success"]:
        return None
    checked = _moment(latest["timestamp"])
    if ((now or datetime.now(timezone.utc)) - datetime.fromisoformat(checked)).total_seconds() > FRESH_S:
        return None
    failed = list(latest.get("errors") or []) or [c["condition"] for c in latest.get("conditionResults") or []
                                                   if not c["success"]]
    return f"Gatus's check of PSNC failed at {checked}: {'; '.join(failed) or 'no reason given'}."


_watch_stop = threading.Event()
_watcher: Optional[threading.Thread] = None
_watched = "up"
"""What the last read found: ``up``, ``down`` or ``unread``, so the log tells only changes."""


def read_psnc() -> None:
    """Read Gatus's check of PSNC once and hand the verdict to PSNC's breaker; a check that cannot be read is none."""
    global _watched
    try:
        verdict = psnc_verdict()
        state, problem = ("down" if verdict else "up"), ""
    except (requests.RequestException, AttributeError, KeyError, TypeError, ValueError) as error:
        verdict, state, problem = None, "unread", type(error).__name__
    provider_health.PSNC.monitored(verdict, valid_s=HOLD_S)
    if state == _watched:
        return
    if state == "down":
        logger.warning("%s Requests go to the fallback without trying PSNC until the check passes.", verdict)
    elif state == "unread":
        logger.warning("Gatus's check of PSNC could not be read (%s): PSNC's breaker decides alone.", problem)
    else:
        logger.info("Gatus's check of PSNC passes again: requests go to PSNC.")
    _watched = state


def _watch() -> None:
    while True:
        try:
            read_psnc()
        except Exception as unexpected:  # the thread's end, where nothing else would see it
            logger.warning("Reading Gatus's check of PSNC failed: %s", type(unexpected).__name__)
        if _watch_stop.wait(WATCH_S):
            return


def watch_psnc() -> None:
    """Read Gatus's check of PSNC now and every :data:`WATCH_S` seconds, in a background thread.

    It reads until :func:`stop_watching`; without a monitor, nothing.
    """
    global _watcher
    if not _url() or (_watcher is not None and _watcher.is_alive()):
        return
    _watch_stop.clear()
    _watcher = threading.Thread(target=_watch, name="monitor-psnc", daemon=True)
    _watcher.start()


def stop_watching() -> None:
    """Stop reading Gatus's check of PSNC, and lift the hold it put on PSNC."""
    _watch_stop.set()
    if _watcher is not None:
        _watcher.join(timeout=sum(READ_TIMEOUT_S))
    provider_health.PSNC.monitored(None, valid_s=0)


def _get(path: str, **params: Any) -> Any:
    response = get_http_session().get(f"{_url()}{path}", params=params, timeout=READ_TIMEOUT_S, allow_redirects=False)
    response.raise_for_status()
    return response.json()


def _check(status: Dict[str, Any]) -> Dict[str, Any]:
    """One check as the admin page shows it, from Gatus's status of one endpoint: its latest result and its events."""
    results: List[Dict[str, Any]] = status.get("results") or []
    latest = results[-1] if results else None  # Gatus lists the oldest first
    changes = [event for event in status.get("events") or [] if event["type"] in ("HEALTHY", "UNHEALTHY")]
    check = _no_result(status["key"], group=status.get("group") or "", name=status["name"])
    if changes:
        check["since"] = _moment(changes[-1]["timestamp"])
    if latest is not None:
        check.update(
            up=bool(latest["success"]),
            checked=_moment(latest["timestamp"]),
            duration_ms=round(latest["duration"] / 1e6) if latest.get("duration") else None,  # Gatus counts in ns
            errors=list(latest.get("errors") or []),
            failed_conditions=[c["condition"] for c in latest.get("conditionResults") or [] if not c["success"]],
        )
    return check


def _no_result(key: str, *, group: Optional[str] = None, name: Optional[str] = None) -> Dict[str, Any]:
    """A check without a result: one that runs push to before the first run (:data:`PUSHED`), or one Gatus has not run.
    """
    group, name = (group, name) if name is not None else PUSHED[key]
    return {"key": key, "group": group, "name": name, "up": None, "since": None, "checked": None,
            "duration_ms": None, "errors": [], "failed_conditions": []}


def _moment(timestamp: str) -> str:
    """Gatus's RFC 3339 time, which has nanoseconds, as UTC ISO 8601 to the second."""
    moment = datetime.fromisoformat(re.sub(r"(\.\d{6})\d+", r"\1", timestamp).replace("Z", "+00:00"))
    return moment.astimezone(timezone.utc).isoformat(timespec="seconds")
