"""The owner's model check: one small request to each model service in use, and what came back.

Readiness (``/api/readyz``) says only that the keys are set and never asks a provider, so on 2026-12-04 it stayed
"ready" while no request from the cluster reached PSNC. This check asks for real. Per provider in use it opens a TCP
connection and a TLS handshake to the provider's host, the way an uptime probe times the phases of a request, so a
blocked network path shows apart from a refused key; then it sends each model the backend uses one small request, over
a connection of its own. OpenRouter is in use as PSNC's fallback too (``pipeline.fallback_route``), even when users are
not offered it: its fallback model is asked as ``openrouter:fallback``, and the embedding model the lookup of published
variables falls back to (``catalogue_lookup``) as ``openrouter:embedding``.

The answer has the shape of the IETF health-check draft (``application/health+json``,
draft-inadarei-api-health-check-06): an overall ``status`` of ``pass``, ``warn`` or ``fail``, the ``time`` it began,
and ``checks`` keyed ``<provider>:<measurement>``, each a list with one check object: ``componentId``,
``componentType``, ``status``, ``observedValue`` in ``observedUnit`` ``ms``, ``time`` and, unless it passed,
``output`` in plain words. Every run costs a few tokens, so only the owner starts it (``POST /api/admin/model-check``)
and no Kubernetes probe calls it. Keys, prompts and response bodies are never part of the answer.
"""

from __future__ import annotations

import socket
import ssl
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import partial
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple
from urllib.parse import urlsplit

import requests

from ..clients.http import USER_AGENT
from ..clients.openai_client import OPENROUTER_BASE_URL, openrouter_chat_completions_url, openrouter_chat_headers
from ..clients.psnc_client import build_measured_psnc_payload, psnc_chat_completions_url, psnc_chat_headers
from ..core.config import OPENROUTER_MODEL_PROVIDER, PSNC_MODEL_PROVIDER, settings
from ..core.provider_keys import without_keys
from .catalogue_lookup import FALLBACK_EMBEDDING_MODEL, OPENROUTER_EMBEDDINGS_URL, fallback_on
from .example_retrieval import EMBEDDING_MODEL, embeddings_url
from .psnc_failures import named, status_hint

PROMPT = "Reply with the single word: ok"
"""What each chat model is asked. Its reply is not read: that one came is enough."""

ANSWER_TOKENS = 8
"""At most this many reply tokens; some models send no text at all when allowed fewer."""

CONNECT_TIMEOUT_S = 5
"""Seconds for the TCP connection and again for the TLS handshake."""

READ_TIMEOUT_S = 20
"""Seconds to wait for an answer once connected."""

SLOW_MS = 5000
"""A model that answers, but slower than this, passes with a warning."""

_RANK = {"pass": 0, "warn": 1, "fail": 2}


@dataclass(frozen=True)
class Outcome:
    """How one measurement went.

    Attributes:
        status: ``pass``, ``warn`` or ``fail``.
        ms: How long it took, in milliseconds.
        output: Unless it passed, what happened and what it most likely means.
    """

    status: str
    ms: int
    output: Optional[str] = None


@dataclass(frozen=True)
class Service:
    """A provider as the check names it.

    Attributes:
        key: Its key prefix in the answer: ``psnc`` or ``openrouter``.
        name: Its name in the messages.
        key_setting: The setting that holds its key.
        hint: What an HTTP status from it most likely means.
    """

    key: str
    name: str
    key_setting: str
    hint: Callable[[Optional[int]], str]


@dataclass(frozen=True)
class Probe:
    """One measurement of the check.

    Attributes:
        key: Its key in the answer, ``<provider>:<measurement>``.
        component_id: What it measures: a host and port, or a model's name.
        component_type: ``network``, ``chat model`` or ``embedding model``.
        run: Takes the measurement.
    """

    key: str
    component_id: str
    component_type: str
    run: Callable[[], Outcome]


def openrouter_hint(status: Optional[int]) -> str:
    """What an HTTP status from OpenRouter most likely means, in a few words."""
    if status in (401, 403):
        return "The OpenRouter key was refused."
    if status == 402:
        return "The OpenRouter account has no credit left."
    if status == 404:
        return "OpenRouter does not offer this model."
    if status == 429:
        return "OpenRouter's rate limit was reached."
    if status is not None and 500 <= status < 600:
        return "OpenRouter had a server error."
    return "OpenRouter refused the request."


PSNC = Service(PSNC_MODEL_PROVIDER, "PSNC", "PSNC_API_KEY", status_hint)
OPENROUTER = Service(OPENROUTER_MODEL_PROVIDER, "OpenRouter", "OPENROUTER_API_KEY", openrouter_hint)


def _now() -> str:
    """The current UTC time in ISO 8601, to the second."""
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _ms_since(start: float) -> int:
    """Whole milliseconds since ``start``, a ``time.monotonic()`` reading."""
    return round((time.monotonic() - start) * 1000)


def _new_session() -> requests.Session:
    """A session of its own for one request, so no pooled connection decides the outcome."""
    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT})
    return session


def _address(base_url: str) -> Tuple[str, int]:
    """The host and port of a base URL."""
    parts = urlsplit(base_url)
    return parts.hostname or "", parts.port or (443 if parts.scheme == "https" else 80)


def _host_port(base_url: str) -> str:
    """``host:port`` of a base URL."""
    host, port = _address(base_url)
    return f"{host}:{port}"


def reach(base_url: str, service: Service) -> Outcome:
    """Open a TCP connection and a TLS handshake to a provider's host, each within ``CONNECT_TIMEOUT_S``.

    Sends no request and no key. A plain ``http`` URL is only connected to.

    Args:
        base_url: The provider's base URL.
        service: The provider, for the messages.

    Returns:
        ``pass`` once the handshake finished; otherwise ``fail`` with the step that did not finish.
    """
    host, port = _address(base_url)
    where = f"{host}:{port}"
    blocked = f"The network path to {service.name} is blocked."
    start = time.monotonic()
    try:
        sock = socket.create_connection((host, port), timeout=CONNECT_TIMEOUT_S)
    except socket.gaierror:
        hint = f"The backend's DNS does not know {service.name}'s host."
        return Outcome("fail", _ms_since(start), named(f"Host {host} could not be resolved", hint))
    except TimeoutError:
        cause = f"No TCP connection to {where} within {CONNECT_TIMEOUT_S} s"
        return Outcome("fail", _ms_since(start), named(cause, blocked))
    except OSError as error:
        return Outcome("fail", _ms_since(start), named(f"No TCP connection to {where}: {type(error).__name__}", blocked))
    connected_ms = _ms_since(start)
    with sock:
        if urlsplit(base_url).scheme != "https":
            return Outcome("pass", connected_ms)
        try:
            with ssl.create_default_context().wrap_socket(sock, server_hostname=host):
                pass
        except TimeoutError:
            cause = (
                f"TCP connection to {where} opened in {connected_ms} ms, but the TLS handshake did not finish "
                f"within {CONNECT_TIMEOUT_S} s"
            )
            hint = f"Packets are lost on the path to {service.name}, often the large ones, or a firewall holds them."
            return Outcome("fail", _ms_since(start), named(cause, hint))
        except ssl.SSLCertVerificationError:
            hint = f"{service.name}'s certificate is not valid from here."
            return Outcome("fail", _ms_since(start), named(f"TLS certificate of {host} not accepted", hint))
        except OSError as error:  # ssl.SSLError is an OSError
            cause = f"TLS handshake with {host} failed: {type(error).__name__}"
            hint = f"{service.name} or the path to it broke the connection."
            return Outcome("fail", _ms_since(start), named(cause, hint))
    return Outcome("pass", _ms_since(start))


def ask(
    service: Service,
    what: str,
    url: str,
    headers: Callable[[], Dict[str, str]],
    body: Dict[str, Any],
    answered: Callable[[Any], bool],
) -> Outcome:
    """Send one request to a model and judge what came back.

    Args:
        service: The provider.
        what: The request in the messages, such as ``Chat request``.
        url: Where to send it.
        headers: Gives the request's headers; raises ``RuntimeError`` when the provider's key is missing or cannot be
            sent.
        body: The request body.
        answered: Whether an answer's JSON body holds what the request asks for.

    Returns:
        ``pass`` for a usable answer, ``warn`` for one slower than ``SLOW_MS``, ``fail`` with the reason otherwise.
    """
    try:
        sent_headers = headers()
    except RuntimeError as error:
        cause = f"{what} not sent: {without_keys(error)}"
        return Outcome("fail", 0, named(cause, f"Check {service.key_setting} in the backend's settings."))
    start = time.monotonic()
    try:
        with _new_session() as session:
            response = session.post(url, headers=sent_headers, json=body, timeout=(CONNECT_TIMEOUT_S, READ_TIMEOUT_S))
    except requests.Timeout:
        cause = f"{what} timed out after {round(time.monotonic() - start, 1):g} s"
        return Outcome("fail", _ms_since(start), named(cause, f"{service.name} did not answer in time."))
    except requests.RequestException as error:
        cause = f"{what} failed: {type(error).__name__}"
        return Outcome("fail", _ms_since(start), named(cause, f"No connection to {service.name}."))
    except Exception as error:  # anything else: name it, never raise
        cause = f"{what} failed: {type(error).__name__}"
        return Outcome("fail", _ms_since(start), named(cause, "The backend could not send it."))
    ms = _ms_since(start)
    if response.status_code != 200:
        return Outcome("fail", ms, f"{what} refused: HTTP {response.status_code}. {service.hint(response.status_code)}")
    try:
        usable = answered(response.json())
    except ValueError:  # not JSON
        usable = False
    if not usable:
        hint = f"{service.name}'s answer is not in the expected form."
        return Outcome("fail", ms, named(f"{what} answered without what it asked for", hint))
    if ms > SLOW_MS:
        return Outcome("warn", ms, named(f"{what} answered, but only after {ms / 1000:.1f} s", f"{service.name} is slow."))
    return Outcome("pass", ms)


def has_reply(body: Any) -> bool:
    """Whether a chat answer holds a reply; its text is not read."""
    choices = body.get("choices") if isinstance(body, dict) else None
    return isinstance(choices, list) and bool(choices) and isinstance(choices[0], dict) and "message" in choices[0]


def has_vector(body: Any) -> bool:
    """Whether an embedding answer holds a vector of numbers."""
    data = body.get("data") if isinstance(body, dict) else None
    vector = data[0].get("embedding") if isinstance(data, list) and data and isinstance(data[0], dict) else None
    return isinstance(vector, list) and bool(vector) and all(isinstance(x, (int, float)) for x in vector)


def psnc_chat(model: str) -> Outcome:
    """Ask a PSNC chat model, with the measured request body cut down to a few tokens."""
    body = build_measured_psnc_payload(model, PROMPT, temperature=0, top_p=1, max_tokens=ANSWER_TOKENS)
    return ask(PSNC, "Chat request", psnc_chat_completions_url(), psnc_chat_headers, body, has_reply)


def psnc_embedding() -> Outcome:
    """Ask PSNC's embedding model, which chooses the best pipeline's examples, for one vector."""
    body = {"model": EMBEDDING_MODEL, "input": [PROMPT]}
    return ask(PSNC, "Embedding request", embeddings_url(), psnc_chat_headers, body, has_vector)


def openrouter_embedding() -> Outcome:
    """Ask OpenRouter's embedding model, which gives the lookup its vectors when PSNC gives none, for one vector."""
    body = {"model": FALLBACK_EMBEDDING_MODEL, "input": [PROMPT]}
    return ask(OPENROUTER, "Embedding request", OPENROUTER_EMBEDDINGS_URL, openrouter_chat_headers, body, has_vector)


def openrouter_chat(model: str) -> Outcome:
    """Ask an OpenRouter chat model, with reasoning off the way the decomposition switches it off there."""
    body = {
        "model": model,
        "messages": [{"role": "user", "content": PROMPT}],
        "stream": False,
        "temperature": 0,
        "max_tokens": ANSWER_TOKENS,
        "reasoning": {"effort": "none"},
    }
    return ask(OPENROUTER, "Chat request", openrouter_chat_completions_url(), openrouter_chat_headers, body, has_reply)


def openrouter_fallback(model: str) -> Outcome:
    """Ask the fallback's model, with the limits of the fallback's own requests.

    The ``top_p`` and ``max_tokens`` are those of ``llm.build_measured_openrouter_kwargs``, so that OpenRouter
    refusing them shows here too. The reply asked for is still one word; ``max_tokens`` is a limit, not a charge.
    """
    body = {
        "model": model,
        "messages": [{"role": "user", "content": PROMPT}],
        "stream": False,
        "temperature": 0,
        "top_p": settings.top_p,
        "max_tokens": settings.max_tokens,
        "reasoning": {"effort": "none"},
    }
    return ask(OPENROUTER, "Chat request", openrouter_chat_completions_url(), openrouter_chat_headers, body, has_reply)


def probes() -> List[Probe]:
    """The measurements for the providers in use: per provider its connection, then each model the backend asks.

    PSNC's embedding model is asked whenever PSNC is in use or has a key: the best pipeline chooses its examples with
    it, and the lookup of published variables asks it whenever a PSNC key is set, whichever providers decompose. The
    fallback's model (``FALLBACK_MODEL_NAME``) is
    asked only while the measured configuration is on, the one path with a fallback; without an OpenRouter key that
    can be sent, it fails, as the fallback would. OpenRouter's embedding model is asked whenever the lookup may fall
    back to it (``catalogue_lookup.fallback_on``).
    """
    found: List[Probe] = []
    enabled = settings.enabled_model_providers
    measured_on_psnc = PSNC_MODEL_PROVIDER in enabled and settings.use_measured_configuration
    fallback = settings.fallback_model_name.strip() if measured_on_psnc else ""
    lookup_fallback = fallback_on()
    if PSNC_MODEL_PROVIDER in enabled or settings.psnc_api_key:
        base = settings.psnc_api_base_url
        found.append(Probe("psnc:connection", _host_port(base), "network", partial(reach, base, PSNC)))
        if PSNC_MODEL_PROVIDER in enabled:
            found.append(Probe("psnc:chat", settings.psnc_model_name, "chat model", partial(psnc_chat, settings.psnc_model_name)))
        found.append(Probe("psnc:embedding", EMBEDDING_MODEL, "embedding model", psnc_embedding))
    if OPENROUTER_MODEL_PROVIDER in enabled or fallback or lookup_fallback:
        where = _host_port(OPENROUTER_BASE_URL)
        found.append(Probe("openrouter:connection", where, "network", partial(reach, OPENROUTER_BASE_URL, OPENROUTER)))
    if OPENROUTER_MODEL_PROVIDER in enabled:
        found.append(Probe("openrouter:chat", settings.model_name, "chat model", partial(openrouter_chat, settings.model_name)))
    if fallback:
        found.append(Probe("openrouter:fallback", fallback, "chat model", partial(openrouter_fallback, fallback)))
    if lookup_fallback:
        found.append(Probe("openrouter:embedding", FALLBACK_EMBEDDING_MODEL, "embedding model", openrouter_embedding))
    return found


def worst(statuses: Iterable[str]) -> str:
    """The worst of some statuses: ``fail`` over ``warn`` over ``pass``; ``pass`` when there are none."""
    return max(statuses, key=_RANK.__getitem__, default="pass")


def _measure(probe: Probe) -> Dict[str, Any]:
    """Take one measurement and give its check object."""
    time_sent = _now()
    outcome = probe.run()
    check: Dict[str, Any] = {
        "componentId": probe.component_id,
        "componentType": probe.component_type,
        "status": outcome.status,
        "observedValue": outcome.ms,
        "observedUnit": "ms",
        "time": time_sent,
    }
    if outcome.output is not None:
        check["output"] = outcome.output
    return check


def run_model_check() -> Dict[str, Any]:
    """Take every measurement at once and collect them.

    Returns:
        The check in the health-check draft's shape: ``status``, ``time`` and ``checks``. A measurement that fails
        is named in it; the check itself never raises for one.
    """
    started = _now()
    found = probes()
    with ThreadPoolExecutor(max_workers=max(1, len(found))) as pool:
        measured = [(probe.key, pool.submit(_measure, probe)) for probe in found]
        checks = {key: [future.result()] for key, future in measured}
    return {
        "status": worst(entry["status"] for entries in checks.values() for entry in entries),
        "time": started,
        "checks": checks,
    }
