"""A fake team chat for the alerts' tests: nothing reaches a real webhook (``services.alerts``).

``conftest.py`` blanks ``ALERT_WEBHOOK_URL`` for every test. A test that checks what the chat is told calls
:func:`install`: it sets a webhook URL that is no secret, puts a :class:`Webhook` in place of the alerts' HTTP session
and fixes the host and the time the posts name. Install it after a fake that replaces the HTTP session of every module
(``test_fallback.py``'s ``network``), or that fake gets the posts. Posts go out from a background thread, which
:meth:`Webhook.texts` waits for.
"""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest

from app.core.config import settings
from app.services import alerts

HOOK = "no-secret-hook-0123456789"
"""The part of a webhook's URL that is the secret."""

URL = f"https://chat.example.org/hooks/{HOOK}"
HOST = "iadopt-backend-5c9d7-x2k9q"
NOW = datetime(2026, 12, 5, 14, 3, 27, tzinfo=timezone.utc)


class Webhook:
    """The fake chat: answers each post as scripted, HTTP 200 once the script is spent, and keeps what each carried."""

    def __init__(self, *answers: Any) -> None:
        self.answers = list(answers)
        self.posts: List[Dict[str, Any]] = []

    def post(self, url: str, **kwargs: Any) -> Any:
        self.posts.append({"url": url, **kwargs})
        outcome = self.answers.pop(0) if self.answers else SimpleNamespace(status_code=200)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def texts(self) -> List[str]:
        """What the chat was told, once every alert told so far went out."""
        alerts.flush()
        return [post["json"]["text"] for post in self.posts]


def install(monkeypatch: pytest.MonkeyPatch, *answers: Any, chat: Optional[Webhook] = None) -> Webhook:
    """Switch alerts on with a fake chat, which answers as scripted (:class:`Webhook`); ``chat`` keeps an earlier one."""
    fake = chat if chat is not None else Webhook(*answers)
    monkeypatch.setattr(settings, "alert_webhook_url", URL)
    monkeypatch.setattr(alerts, "get_http_session", lambda: fake)
    monkeypatch.setattr(alerts, "_host", lambda: HOST)
    monkeypatch.setattr(alerts, "_now", lambda: NOW)
    return fake


def heading(text: str) -> str:
    """An alert's bold heading, such as ``PSNC can't be reached``."""
    return text.split("**")[1]
