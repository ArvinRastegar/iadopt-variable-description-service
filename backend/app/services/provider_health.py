"""Whether PSNC can be reached: the circuit breaker in front of the backend's requests to it.

Every request to PSNC goes through :func:`post`, which reports how it went. After ``FAILURES_TO_PAUSE`` requests in a
row could not reach PSNC (no connection, or a TLS handshake that did not finish), PSNC is paused for ``PAUSE_S``
seconds. While it is paused, :meth:`Breaker.before_request` raises :class:`PsncPaused` and nothing is sent, so a run
stops waiting out timeouts one by one and new runs go to the fallback model (``pipeline``). When the pause ends,
requests go out again: any answer ends the streak, and one more request that cannot reach PSNC pauses it again. This
is the circuit breaker of Nygard's *Release It!* (closed, open, half-open). It lives in memory, one per process, so a
restart forgets it.

The monitor holds PSNC back too (:meth:`Breaker.monitored`): while Gatus's own check of PSNC from the cluster fails,
requests are held back as in a pause, and none goes out to test PSNC, since Gatus tests it every minute (the owner,
2026-12-12: runs go to OpenRouter "without trying the faulty one"). ``services.monitor`` reads that check every 30
seconds; a check it cannot read lifts the hold, and the breaker decides alone again.

Only an unreachable PSNC pauses it. An answer of any status means PSNC was reached: a refused key, a limit or a
server error comes back at once, so there is no wait to save, and a slow answer is no outage. A run such answers
fail is retried on the fallback model all the same (``pipeline``).

The breaker also tells its listener (:attr:`Breaker.on_change`, set by ``pipeline`` for the backend's log) when an
outage begins and ends, once each (:class:`Change`).

Every request also connects within ``CONNECT_TIMEOUT_S``. urllib3 times the TLS handshake with the connect timeout but
names its expiry a read timeout ("Read timed out. (read timeout=<connect timeout>)", measured 2026-12-05 with requests
2.32.5 and urllib3 2.6.3), so a read timeout that came before the read timeout could have passed is a handshake that
did not finish: the failure of 2026-12-04, which held every request for its whole 120 seconds and was logged as a read
timeout. :func:`post` raises it as the :class:`requests.ConnectTimeout` it is, saying so.

Depends only on ``requests``.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional, Tuple, Union
from urllib.parse import urlsplit

import requests

logger = logging.getLogger(__name__)

CONNECT_TIMEOUT_S = 5
"""Seconds to connect to PSNC, TLS handshake included."""

FAILURES_TO_PAUSE = 2
"""Requests in a row that cannot reach PSNC and pause it."""

PAUSE_S = 120
"""How long a pause lasts, in seconds."""

HANDSHAKE_TIMED_OUT = "TLS handshake timed out"
"""Why a request could not reach PSNC when its TLS handshake did not finish."""

Timeout = Union[float, Tuple[float, float]]


def timeout(read_s: float) -> Tuple[float, float]:
    """A request's timeout: connect within ``CONNECT_TIMEOUT_S``, TLS handshake included, then wait ``read_s``."""
    return (CONNECT_TIMEOUT_S, read_s)


def unreachable(error: BaseException, *, elapsed_s: float, limit: Timeout) -> Optional[str]:
    """Why a request could not reach PSNC, when what it raised says so; ``None`` otherwise.

    Args:
        error: What sending the request raised.
        elapsed_s: How long sending it took.
        limit: Its timeout, as given to ``requests``.

    Returns:
        The error's class name for a connection that failed (refused, unresolved, reset, timed out),
        ``HANDSHAKE_TIMED_OUT`` for a read timeout before the read timeout could have passed, else ``None``.
    """
    if isinstance(error, requests.ConnectionError):  # ConnectTimeout and SSLError are ConnectionErrors too
        return type(error).__name__
    connect_s, read_s = limit if isinstance(limit, tuple) else (limit, limit)
    if isinstance(error, requests.ReadTimeout) and connect_s < read_s and elapsed_s < read_s:
        return HANDSHAKE_TIMED_OUT
    return None


class PsncPaused(RuntimeError):
    """A request to PSNC that was not sent: PSNC is paused after requests that could not reach it."""


@dataclass(frozen=True)
class Health:
    """What the breaker knows about PSNC.

    Attributes:
        paused: Whether requests to PSNC are held back now.
        failures: Requests in a row that could not reach it.
        reason: Why the last of them could not, or ``None``.
        paused_until: When the pause ends (UTC, ISO 8601), or ``None``.
    """

    paused: bool
    failures: int
    reason: Optional[str]
    paused_until: Optional[str]


@dataclass(frozen=True)
class Change:
    """A change in whether a provider can be reached, as the backend's log tells it (``pipeline``).

    An outage begins when the provider is first paused after it had answered, and ends with the first answer to a
    request sent after it began: an answer to a request sent before says nothing about now. The pauses and tries in
    between belong to the same outage.

    Attributes:
        name: The provider's name.
        reachable: ``False`` when an outage begins, ``True`` when it ends.
        since: When the outage began, UTC.
        reason: Why the request that began it could not reach the provider.
        pause_s: How long each pause lasts.
        lasted_s: How long the outage lasted, once it ended; ``None`` when it begins.
    """

    name: str
    reachable: bool
    since: datetime
    reason: str
    pause_s: float
    lasted_s: Optional[float] = None


class Breaker:
    """The circuit breaker of one provider; thread-safe.

    Args:
        name: The provider's name in messages.
        failures_to_pause: Requests in a row that cannot reach it and pause it.
        pause_s: How long a pause lasts.
        clock: Gives monotonic seconds; tests pass their own.

    Attributes:
        on_change: Told when an outage begins and when it ends (:class:`Change`), outside the lock; ``None`` tells
            nobody. A listener that fails is logged and never fails a request.
    """

    def __init__(
        self,
        name: str,
        *,
        failures_to_pause: int = FAILURES_TO_PAUSE,
        pause_s: float = PAUSE_S,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        """Start closed: requests go out."""
        self.name = name
        self.failures_to_pause = failures_to_pause
        self.pause_s = pause_s
        self._clock = clock
        self._lock = threading.Lock()
        self._failures = 0
        self._reason: Optional[str] = None
        self._paused_until = 0.0
        self._paused_until_utc: Optional[str] = None
        self._outage: Optional[Tuple[float, datetime, str]] = None  # began on the clock, began in UTC, why
        self._held: Optional[str] = None  # why the monitor's check of the provider fails
        self._held_until = 0.0
        self.on_change: Optional[Callable[[Change], None]] = None

    def reset(self) -> None:
        """Forget every failure, the outage and the monitor's verdict, telling nobody: requests go out."""
        with self._lock:
            self._close()
            self._outage = None
            self._held, self._held_until = None, 0.0

    def monitored(self, reason: Optional[str], *, valid_s: float) -> None:
        """Take the monitor's latest verdict on the provider: why its own check of it fails, or ``None``.

        A failing verdict holds requests back as a pause does, for ``valid_s`` seconds unless the next verdict renews
        or lifts it; no request goes out to test the provider meanwhile, since the monitor tests it. ``None`` lifts the
        hold; a pause of the breaker's own runs on.
        """
        with self._lock:
            self._held = reason
            self._held_until = self._clock() + valid_s if reason else 0.0

    def _close(self) -> None:
        """End the streak and the pause; the caller holds the lock."""
        self._failures = 0
        self._reason = None
        self._paused_until = 0.0
        self._paused_until_utc = None

    def paused(self) -> bool:
        """Whether requests are held back now: by the breaker's own pause, or by the monitor's verdict."""
        with self._lock:
            now = self._clock()
            return now < self._paused_until or now < self._held_until

    def health(self) -> Health:
        """What the breaker knows now."""
        with self._lock:
            now = self._clock()
            held, paused = now < self._held_until, now < self._paused_until
            return Health(held or paused, self._failures, self._held if held else self._reason,
                          self._paused_until_utc if paused else None)

    def before_request(self) -> float:
        """Let a request go out, unless the provider is paused.

        Returns:
            When it goes out, on the breaker's clock, for :meth:`reached`.

        Raises:
            PsncPaused: While it is paused or held back; nothing is sent then.
        """
        with self._lock:
            now = self._clock()
            if now < self._held_until:
                # Fixed words: this message reaches the browser and the call logs; the monitor's own words, which
                # may carry addresses and answers, stay in its log line.
                raise PsncPaused(f"{self.name} is held back while the monitor's check of it fails.")
            if now < self._paused_until:
                raise PsncPaused(
                    f"{self.name} is paused until {self._paused_until_utc} after {self._failures} requests that could "
                    f"not reach it; the last: {self._reason}."
                )
            return now

    def reached(self, sent_at: Optional[float] = None) -> None:
        """Note an answer of any status: the provider was reached, so the streak ends.

        It ends the outage too, and tells so, when the request went out after the outage began (:class:`Change`).

        Args:
            sent_at: When the request went out (:meth:`before_request`); ``None`` for now.
        """
        change = None
        with self._lock:
            if self._outage is not None and (sent_at is None or sent_at >= self._outage[0]):
                began, since, reason = self._outage
                change = Change(self.name, True, since, reason, self.pause_s, lasted_s=self._clock() - began)
                self._outage = None
            self._close()
        self._tell(change)

    def not_reached(self, reason: str) -> None:
        """Count a request that could not reach the provider; at ``failures_to_pause`` in a row, and after, pause.

        The first pause since the provider answered begins an outage, and tells so (:class:`Change`).
        """
        change = None
        with self._lock:
            self._failures += 1
            self._reason = reason
            if self._failures >= self.failures_to_pause:
                now, moment = self._clock(), datetime.now(timezone.utc)
                self._paused_until = now + self.pause_s
                self._paused_until_utc = (moment + timedelta(seconds=self.pause_s)).isoformat(timespec="seconds")
                if self._outage is None:
                    self._outage = (now, moment, reason)
                    change = Change(self.name, False, moment, reason, self.pause_s)
        self._tell(change)

    def _tell(self, change: Optional[Change]) -> None:
        """Hand a change to the listener; one that fails is logged and fails no request."""
        listener = self.on_change
        if change is None or listener is None:
            return
        try:
            listener(change)
        except Exception as error:  # the change goes untold, the request goes on
            logger.warning("%s's listener failed on a change: %s", self.name, type(error).__name__)


PSNC = Breaker("PSNC")
"""The breaker in front of every request to PSNC."""


def post(session: requests.Session, url: str, *, timeout: Timeout, **kwargs: Any) -> requests.Response:
    """Send one request to PSNC past the breaker and report how it went.

    While PSNC is paused, :meth:`Breaker.before_request` raises :class:`PsncPaused` and nothing is sent. Whatever
    else sending the request raises comes through unchanged, but for the handshake below.

    Args:
        session: The session to send it with.
        url: Where to send it.
        timeout: Its timeout, as ``requests`` takes it.
        **kwargs: The rest of ``session.post``'s arguments.

    Returns:
        PSNC's answer, whatever its status.

    Raises:
        requests.ConnectTimeout: When the TLS handshake did not finish, which ``requests`` raises as a read timeout.
    """
    sent_at = PSNC.before_request()
    start = time.monotonic()
    try:
        response = session.post(url, timeout=timeout, **kwargs)
    except Exception as error:
        reason = unreachable(error, elapsed_s=time.monotonic() - start, limit=timeout)
        if reason is None:
            raise
        PSNC.not_reached(reason)
        if reason == HANDSHAKE_TIMED_OUT:
            connect_s = timeout[0] if isinstance(timeout, tuple) else timeout
            raise requests.ConnectTimeout(
                f"The TLS handshake with {urlsplit(url).hostname} did not finish within {connect_s:g} s.",
                request=getattr(error, "request", None),
                response=getattr(error, "response", None),
            ) from error
        raise
    PSNC.reached(sent_at)
    return response
