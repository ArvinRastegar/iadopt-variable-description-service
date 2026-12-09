"""A fake Gatus for the monitor's tests: nothing reaches a real one (``services.monitor``).

``conftest.py`` blanks ``MONITOR_URL`` and ``MONITOR_TOKEN`` for every test. A test that checks what Gatus is told, or
what the admin page reads from it, calls :func:`install`: it sets an address and a token that are no secrets and puts
a :class:`Gatus` in place of the monitor's HTTP session. Install it after a fake that replaces the HTTP session of every
module (``test_fallback.py``'s ``network``), or that fake gets the requests. Pushes go out from a background thread,
which :meth:`Gatus.pushed` waits for.
"""

from __future__ import annotations

import json
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import unquote

import pytest
import requests

from app.core.config import settings
from app.services import monitor

URL = "http://gatus.test:8080"
TOKEN = "no-secret-monitor-token-0123456789"


def response(status: int = 200, body: Any = None, *, text: Optional[str] = None) -> requests.Response:
    """A real ``requests`` answer, so that ``raise_for_status`` and ``json`` behave as they do."""
    answer = requests.Response()
    answer.status_code = status
    answer._content = (text if text is not None else json.dumps(body)).encode()
    answer.url = URL
    return answer


class Gatus:
    """The fake Gatus: answers each request as scripted, then a push with HTTP 200 and a read from :attr:`statuses`.

    Args:
        *answers: What the first requests get, in order: a response, or an exception to raise.
        statuses: Gatus's status of each endpoint by key, with its results and events, as its API gives them.
    """

    def __init__(self, *answers: Any, statuses: Optional[Dict[str, Dict[str, Any]]] = None) -> None:
        self.answers = list(answers)
        self.statuses = statuses or {}
        self.requests: List[Dict[str, Any]] = []

    def _answer(self, default: Callable[[], requests.Response]) -> requests.Response:
        outcome = self.answers.pop(0) if self.answers else default()
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def post(self, url: str, **kwargs: Any) -> requests.Response:
        self.requests.append({"method": "POST", "url": url, **kwargs})
        return self._answer(lambda: response(200, text=""))

    def get(self, url: str, **kwargs: Any) -> requests.Response:
        self.requests.append({"method": "GET", "url": url, **kwargs})
        path = url.removeprefix(URL)
        if path == "/api/v1/endpoints/statuses":  # the list has no events
            return self._answer(lambda: response(200, [{name: value for name, value in status.items() if name != "events"}
                                                       for status in self.statuses.values()]))
        return self._answer(lambda: response(200, self.statuses[unquote(path.split("/")[4])]))

    def pushed(self) -> List[Tuple[str, bool, Optional[str]]]:
        """Every push as (key, whether it passed, its error), once every result reported so far went out."""
        monitor.flush()
        return [(unquote(request["url"].split("/")[-2]), request["params"]["success"] == "true",
                 request["params"].get("error")) for request in self.requests if request["method"] == "POST"]


def install(monkeypatch: pytest.MonkeyPatch, *answers: Any, gatus: Optional[Gatus] = None,
            statuses: Optional[Dict[str, Dict[str, Any]]] = None) -> Gatus:
    """Set the monitor up with a fake Gatus, which answers as scripted (:class:`Gatus`); ``gatus`` keeps an earlier one."""
    fake = gatus if gatus is not None else Gatus(*answers, statuses=statuses)
    monkeypatch.setattr(settings, "monitor_url", URL)
    monkeypatch.setattr(settings, "monitor_token", TOKEN)
    monkeypatch.setattr(monitor, "get_http_session", lambda: fake)
    return fake
