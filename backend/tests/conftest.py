"""Keep every test away from the developer's own database and sign-in settings.

``Settings.auth_db_path`` defaults to ``backend/state/iadopt.sqlite3``, the local stack's real
database. Before any test module imports the application, point ``IADOPT_DB_PATH`` at a file in a
temporary directory for the whole session, so that code reaching the default path (a fresh
``Settings()``, a store built from settings, a subprocess that inherits the environment) touches
that file and never the real one. Tests still set their own database as before. Added at the
increment-1 tests gate (G-018), whose commands write to the database (migrations, backups,
``legacy purge-passwords``).

The sign-in, first-admin, request-guard and daily-limit settings are set for the whole session too,
empty, which counts as unset: the application never overrides a variable that is set, so nothing in a
developer's ``.env`` reaches a test, and no test reaches an identity provider but the fake one it
starts itself. A test that needs a first admin sets ``increment1_support.BOOTSTRAP`` itself, as CI
has no ``.env``. The OpenRouter fallback is switched off the same way (``FALLBACK_MODEL_NAME``): a developer's
``.env`` holds a real OpenRouter key, and a test whose PSNC fails would otherwise send its run there. The fallback's
own tests switch it on with a fake OpenRouter (``test_fallback.py``). So are alerts (``ALERT_WEBHOOK_URL``): a test
that pauses PSNC would otherwise post to the team's real chat. The alerts' own tests give them a fake webhook
(``test_alerts.py``), and every test starts with no alert kind waiting and ends once its alerts went out.

The best pipeline's extra requests (the examples' embedding, the matrix finder, two more fill answers) are switched
off in every test module but ``test_best_pipeline.py``, which tests them, and ``test_fallback.py``
(``retrieval_support.py``): the modules written before them script one decomposition answer at a time.

The nanopub network is a fake in every test (``network_support.py``, D-059): it knows nothing until a test tells it,
and no test reaches the real query service or registry.
"""

from __future__ import annotations

import atexit
import os
import pathlib
import shutil
import tempfile
from typing import Iterator

import pytest

_SESSION_DIR = pathlib.Path(tempfile.mkdtemp(prefix="iadopt-tests-"))
atexit.register(shutil.rmtree, _SESSION_DIR, ignore_errors=True)
os.environ["IADOPT_DB_PATH"] = str(_SESSION_DIR / "iadopt.sqlite3")
for _name in (
    "IADOPT_ENVIRONMENT", "IADOPT_AUTH_MODE", "IADOPT_OIDC_ISSUER", "IADOPT_OIDC_CLIENT_ID", "IADOPT_PUBLIC_URL",
    "IADOPT_OIDC_POST_LOGOUT", "IADOPT_TRUSTED_PROXY_HOPS", "IADOPT_SIGN_IN_LIMIT", "IADOPT_DAILY_DECOMPOSITIONS",
    "IADOPT_BOOTSTRAP_ADMIN_USERNAME", "IADOPT_BOOTSTRAP_ADMIN_PASSWORD", "IADOPT_BOOTSTRAP_ADMIN_DISPLAY_NAME",
    "IADOPT_BOOTSTRAP_ADMIN_EMAIL", "FALLBACK_MODEL_NAME", "ALERT_WEBHOOK_URL",
):
    os.environ[_name] = ""


@pytest.fixture(autouse=True)
def _cheap_password_hashes(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """New password hashes take 1,000 PBKDF2 rounds instead of 390,000 (about 0.09 s each).

    Verification still reads the rounds from the stored hash, so the algorithm under test is the same. The owner's
    sign-in tests keep the real count: they check that a refusal does the same work as a sign-in.
    """
    if request.module.__name__.rsplit(".", 1)[-1] != "test_owner_sign_in":
        from app import auth

        monkeypatch.setattr(auth, "PASSWORD_ITERATIONS", 1_000)
    yield


@pytest.fixture(autouse=True)
def _fake_nanopub_network(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Every test talks to a fake nanopub network that knows nothing until the test tells it (``network_support``).

    Nothing reaches the real query service or registry; publishing itself is mocked by the tests that publish. The
    catalogue lookup starts with nothing cached, and its embedding requests are refused unless a test gives it a fake
    PSNC (``test_catalogue_lookup.py``).
    """
    import network_support
    from retrieval_support import _NoNetwork

    from app.services import catalogue_lookup, nanopub_network

    fake = network_support.install()
    nanopub_network.clear_cache()
    catalogue_lookup.clear_cache()
    monkeypatch.setattr(nanopub_network, "get_http_session", lambda: fake)
    monkeypatch.setattr(catalogue_lookup, "get_http_session", lambda: _NoNetwork())
    yield
    nanopub_network.clear_cache()
    catalogue_lookup.clear_cache()


@pytest.fixture(autouse=True)
def _psnc_breaker_closed() -> Iterator[None]:
    """Every test starts with PSNC's circuit breaker closed and as configured: it is process-wide state
    (``services.provider_health``), which the quality gate's ``main`` changes too."""
    from app.services import provider_health

    breaker = provider_health.PSNC
    breaker.reset()
    yield
    breaker.failures_to_pause, breaker.pause_s = provider_health.FAILURES_TO_PAUSE, provider_health.PAUSE_S
    breaker.reset()


@pytest.fixture(autouse=True)
def _alerts_quiet() -> Iterator[None]:
    """Every test starts with no alert kind waiting and ends once the alerts it told went out (``services.alerts``)."""
    from app.services import alerts

    alerts.reset()
    yield
    alerts.flush()
    alerts.reset()


@pytest.fixture(autouse=True)
def _best_pipeline_off(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Today's prompt and one fill answer, without the best pipeline's extra requests, outside its own tests."""
    from retrieval_support import BEST_PIPELINE_TESTS, switch_best_pipeline_off

    if request.module.__name__.rsplit(".", 1)[-1] not in BEST_PIPELINE_TESTS:
        switch_best_pipeline_off(monkeypatch)
    yield
