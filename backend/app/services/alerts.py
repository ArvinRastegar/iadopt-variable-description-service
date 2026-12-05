"""Alerts to the team's chat: what changed in the backend's health, posted to an incoming webhook.

``ALERT_WEBHOOK_URL`` names a Mattermost incoming webhook; Slack's takes the same body. A POST of ``{"text": ...}``
posts the text, Markdown allowed, to the channel the webhook belongs to. The URL is a secret, since whoever has it can
post there: it is never logged, returned or shown, and a post that fails is named by the error's class or the HTTP
status alone. The HTTP library's own debug lines name each request's path, which holds the hook's id; the log's
filter takes that path out (``core.provider_keys.without_keys``). Empty switches alerts off; what would have been
posted is still logged.

What is posted, and when (the callers decide, ``pipeline``):

* PSNC can't be reached: once an outage, when the breaker first pauses PSNC (``provider_health``);
* PSNC answers again: once, with how long it was out;
* a run went to the fallback because PSNC gave no usable answer, and a run failed on the fallback: each at most once
  per ``REPEAT_AFTER_S``, and only that it happened, never what the run was about;
* the owner's test alert (``routers.admin``).

Posts go out one by one from a background thread, with one try (``POST_TIMEOUT_S``): a run never waits for one, and
one that fails is logged and dropped. A redirect is not followed, since it would send the post on as a GET without
its text, which a chat may answer with 200: it counts as a post that failed. What was posted is kept in memory, one per process, so a restart forgets
it: an outage that a restart interrupts can end without its "answers again". Each post names the host it came from,
which on the cluster is the pod's name.

Depends on ``core.config`` and ``clients.http``.
"""

from __future__ import annotations

import logging
import socket
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Callable, Dict, Optional

from ..clients.http import get_http_session
from ..core.config import settings

logger = logging.getLogger(__name__)

POST_TIMEOUT_S = 5
"""Seconds a post may take to connect, TLS included, and again for each read of the answer. The name lookup is not
counted and an answer that trickles in is not cut off, so a post can take longer; no run waits for one."""

REPEAT_AFTER_S = 3600
"""How long an alert about runs waits after one of its kind was posted."""

NOT_SET = "ALERT_WEBHOOK_URL is not set."
"""Why nothing was posted when alerts are off."""

_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="alerts")


class Throttle:
    """At most one alert of a kind in each ``every_s`` seconds; thread-safe.

    Args:
        every_s: How long a kind waits after one of its alerts.
        clock: Gives monotonic seconds; tests set their own.
    """

    def __init__(self, every_s: float, clock: Callable[[], float] = time.monotonic) -> None:
        """Start with no kind waiting."""
        self.every_s = every_s
        self.clock = clock
        self._lock = threading.Lock()
        self._last: Dict[str, float] = {}

    def allow(self, kind: str) -> bool:
        """Whether an alert of this kind may go out now; one that may is counted from now."""
        with self._lock:
            now = self.clock()
            last = self._last.get(kind)
            if last is not None and now - last < self.every_s:
                return False
            self._last[kind] = now
            return True

    def reset(self) -> None:
        """Let every kind go out again."""
        with self._lock:
            self._last.clear()


THROTTLE = Throttle(REPEAT_AFTER_S)
"""How often the alerts about runs go out."""


def configured() -> bool:
    """Whether alerts are on: ``ALERT_WEBHOOK_URL`` is set."""
    return bool(_url())


def _url() -> str:
    return (settings.alert_webhook_url or "").strip()


def send(text: str) -> Optional[str]:
    """Post one alert now and wait for the webhook's answer.

    Args:
        text: The alert, Markdown allowed.

    Returns:
        ``None`` once the webhook took it; else what went wrong, which never holds the URL.
    """
    url = _url()
    if not url:
        return NOT_SET
    try:
        response = get_http_session().post(url, json={"text": text}, timeout=POST_TIMEOUT_S, allow_redirects=False)
    except Exception as error:  # its message may quote the URL, so only its class is told
        return f"The webhook could not be reached ({type(error).__name__})."
    status = response.status_code
    if 300 <= status < 400:  # its Location may hold the hook's id, so it is not told
        return (
            f"The webhook answered HTTP {status}, a redirect, which is not followed: set ALERT_WEBHOOK_URL to the "
            "address it points to."
        )
    if not 200 <= status < 300:
        return f"The webhook answered HTTP {status}."
    return None


def _post(text: str) -> None:
    problem = send(text)
    if problem is not None:
        logger.warning("The alert was not posted: %s", problem)


def tell(text: str, *, kind: Optional[str] = None) -> Optional[Future[None]]:
    """Log an alert and post it in the background; one of a throttled kind only once in each ``REPEAT_AFTER_S``.

    Args:
        text: The alert, Markdown allowed.
        kind: The kind it belongs to, when alerts of that kind are throttled (:data:`THROTTLE`).

    Returns:
        What finishes once it was posted or dropped; ``None`` when nothing is posted.
    """
    if kind is not None and not THROTTLE.allow(kind):
        return None
    logger.warning("Alert: %s", text)
    if not configured():
        return None
    return _executor.submit(_post, text)


def flush(timeout_s: float = 2 * POST_TIMEOUT_S) -> None:
    """Wait until every alert told so far was posted or dropped: posts go out in order, one by one."""
    _executor.submit(lambda: None).result(timeout=timeout_s)


def reset() -> None:
    """Let every throttled kind go out again (tests)."""
    THROTTLE.reset()


# ------------------------------------------------------------------------------------------------
# What is posted
# ------------------------------------------------------------------------------------------------


def _host() -> str:
    """Where the backend runs: the pod's name on the cluster."""
    return socket.gethostname() or "an unknown host"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _at(moment: datetime) -> str:
    """A moment as the posts write it: ``2026-12-05 14:03 UTC``."""
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def duration(seconds: float) -> str:
    """A duration as the posts write it, to the minute: ``1 min``, ``2 h 5 min``, ``1 d 3 h``."""
    minutes = max(1, round(seconds / 60))
    if minutes < 60:
        return f"{minutes} min"
    hours, minutes = divmod(minutes, 60)
    if hours < 24:
        return f"{hours} h {minutes} min" if minutes else f"{hours} h"
    days, hours = divmod(hours, 24)
    return f"{days} d {hours} h" if hours else f"{days} d"


def psnc_unreachable(
    *, since: datetime, reason: str, pause_s: float, psnc_model: str, fallback_model: Optional[str]
) -> None:
    """Tell that an outage of PSNC began: the breaker paused it for the first time since it answered.

    Args:
        since: When the outage began, UTC.
        reason: Why the request that began it could not reach PSNC: an error's class name, or a timed-out handshake.
        pause_s: How long each pause lasts.
        psnc_model: PSNC's own model (``PSNC_MODEL_NAME``).
        fallback_model: The model runs on it go to meanwhile (``pipeline.fallback_route``), or ``None``.
    """
    runs = (
        f"Runs on {psnc_model} go to {fallback_model} on OpenRouter meanwhile; runs on PSNC's other models fail."
        if fallback_model
        else "Runs on PSNC fail meanwhile: there is no fallback (FALLBACK_MODEL_NAME, OPENROUTER_API_KEY)."
    )
    tell(
        f"🔴 **PSNC can't be reached** from the I-ADOPT backend (`{_host()}`) since {_at(since)}; the last request: "
        f"{reason}. The backend tries again every {duration(pause_s)}. {runs}"
    )


def psnc_answers_again(*, since: datetime, lasted_s: float) -> None:
    """Tell that the outage of PSNC ended: a request sent after it began was answered.

    Args:
        since: When the outage began, UTC.
        lasted_s: How long it lasted.
    """
    tell(
        f"🟢 **PSNC answers again**: the I-ADOPT backend (`{_host()}`) reached it at {_at(_now())}, after "
        f"{duration(lasted_s)} out (since {_at(since)})."
    )


def fell_back(*, psnc_model: str, fallback_model: str) -> None:
    """Tell that a run went to the fallback because PSNC answered, but nothing it gave could be used; hourly at most.

    Args:
        psnc_model: The model the run asked PSNC for.
        fallback_model: The model on OpenRouter the run goes on with; this is told before it answers.
    """
    tell(
        f"⚠️ **A run went to the fallback**: PSNC gave no usable answer for a run on {psnc_model}, so it went on "
        f"with {fallback_model} on OpenRouter ({_at(_now())}, `{_host()}`). Such runs are posted at most once an "
        f"hour; the admin page's model usage counts them all.",
        kind="fell_back",
    )


def fallback_failed(*, fallback_model: str) -> None:
    """Tell that a run failed on the fallback, so its user got an error; hourly at most.

    Args:
        fallback_model: The model on OpenRouter that gave no usable answer.
    """
    tell(
        f"🔴 **A run failed on the fallback**: {fallback_model} on OpenRouter gave no usable answer, so the user got "
        f"an error ({_at(_now())}, `{_host()}`). Such failures are posted at most once an hour.",
        kind="fallback_failed",
    )


def send_test() -> Optional[str]:
    """Post the owner's test alert now and wait for the webhook's answer.

    Returns:
        ``None`` once the webhook took it; else what went wrong, which never holds the URL.
    """
    text = f"✅ **Test alert** from the I-ADOPT backend (`{_host()}`), sent from the admin page at {_at(_now())}."
    logger.warning("Alert: %s", text)
    return send(text)
