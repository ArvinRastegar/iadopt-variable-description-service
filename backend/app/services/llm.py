"""LLM invocation, provider/model resolution, and response parsing.

Wraps both providers (OpenRouter via the OpenAI client, and PSNC via HTTP),
normalizes streamed/non-streamed responses to text, parses the JSON object out of
raw model output, and resolves the requested provider/model against the enabled
set. Depends on ``clients`` and ``core.config``.

The raw parsed LLM JSON deliberately stays ``Dict[str, Any]`` — it is free-form
until ``coerce_prediction`` normalizes the known onto keys.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

import httpx
import requests
from openai import APIStatusError, OpenAIError

from ..clients.openai_client import get_openai_client
from ..clients.http import get_http_session
from ..clients.psnc_client import (
    build_measured_psnc_payload,
    build_psnc_chat_payload,
    psnc_chat_completions_url,
    psnc_chat_headers,
)
from ..core.config import OPENROUTER_MODEL_PROVIDER, PSNC_MODEL_PROVIDER, settings
from ..core.provider_keys import UnusableKey, without_keys
from . import provider_health
from .call_log import CallLog, PendingCall, mark_unusable, short_reason, start_call

ANSWER_TIMEOUT_S = 120
"""Seconds to wait for PSNC's answer once connected; connecting has ``provider_health.CONNECT_TIMEOUT_S``."""

_JSON_FENCE_RE = re.compile(r"```(?:json)?", re.MULTILINE)
_JSON_BLOCK_RE = re.compile(r"\{.*\}", re.DOTALL)

ONTO_KEYS = [
    "hasStatisticalModifier",
    "hasProperty",
    "hasObjectOfInterest",
    "hasMatrix",
    "hasContextObject",
    "hasConstraint",
]


def call_error(error: BaseException) -> str:
    """Say why a model request failed, without repeating the provider's response body or a key.

    An HTTP error keeps only its status: a provider's error body can quote the request, such
    as the part of a definition a moderation filter flagged. Any other message
    can quote the request's header, so the keys are taken out of it.

    Args:
        error: The exception the request raised.

    Returns:
        ``HTTP <status>`` for an HTTP error, otherwise the exception's class and message on
        one short line.
    """
    if isinstance(error, APIStatusError):
        return f"HTTP {error.status_code}"
    if isinstance(error, requests.HTTPError):
        status = getattr(error.response, "status_code", None)
        return f"HTTP {status}" if status else "HTTP error"
    return short_reason(f"{type(error).__name__}: {without_keys(error)}") or type(error).__name__


KEY_REFUSED = {PSNC_MODEL_PROVIDER: ("HTTP 401", "HTTP 403"), OPENROUTER_MODEL_PROVIDER: ("HTTP 401",)}
"""The answers that mean the key; OpenRouter's 403 also stands for a text it blocked, with a key that works."""


class KeyDoesNotWork(RuntimeError):
    """A provider answered nothing because of its API key: it is missing, cannot be sent, or was refused."""


def key_trouble(provider: str, error: BaseException) -> Optional[KeyDoesNotWork]:
    """Say so when a model request failed because of the provider's API key.

    Args:
        provider: ``psnc`` or ``openrouter``.
        error: The exception the request raised.

    Returns:
        What to raise instead: it names the provider and why, without any part of the key. ``None`` when the
        request failed for another reason.
    """
    name = "PSNC" if provider == PSNC_MODEL_PROVIDER else "OpenRouter"
    if isinstance(error, UnusableKey):
        return KeyDoesNotWork(f"The API key for {name} doesn't work: {error}")
    if call_error(error) in KEY_REFUSED[provider]:
        return KeyDoesNotWork(f"The API key for {name} doesn't work: {name} refused it ({call_error(error)}).")
    return None


def build_chat_completion_request_kwargs(
    model: str,
    prompt: str,
    temperature: float,
    *,
    disable_thinking: bool = True,
    stream: bool = False,
) -> Dict[str, Any]:
    """Build kwargs for the OpenRouter chat-completions call.

    Args:
        model: Model name.
        prompt: User prompt.
        temperature: Sampling temperature.
        disable_thinking: When true, send ``reasoning.effort = none`` via extra_body.
        stream: Whether to request streaming; a streamed request also asks for the token
            counts in its last chunk.

    Returns:
        The kwargs dict for ``client.chat.completions.create``.
    """
    request_kwargs: Dict[str, Any] = {
        "model": model,
        "temperature": temperature,
        "messages": [{"role": "user", "content": prompt}],
        "timeout": 60,
    }

    if stream:
        request_kwargs["stream"] = True
        # The token counts arrive in a last chunk without choices.
        request_kwargs["stream_options"] = {"include_usage": True}

    # The default mode intentionally sends no reasoning override so the provider keeps its normal thinking behavior.
    if disable_thinking:
        request_kwargs["extra_body"] = {
            "reasoning": {
                "effort": "none",
            }
        }

    return request_kwargs


def build_measured_openrouter_kwargs(
    model: str, prompt: str, temperature: float, *, disable_thinking: bool = True, stream: bool = False
) -> Dict[str, Any]:
    """Build kwargs for a fill request of the best pipeline on OpenRouter (``pipeline``).

    PSNC's measured body as OpenRouter takes it: the same message, temperature, ``top_p`` and ``max_tokens``,
    with reasoning switched off as ``reasoning.effort = none``, because ``chat_template_kwargs`` is a PSNC (vLLM)
    switch. It connects within ``provider_health.CONNECT_TIMEOUT_S`` and waits :data:`ANSWER_TIMEOUT_S` for the
    answer, as PSNC's requests do.

    Args:
        model: OpenRouter model name.
        prompt: The fill prompt.
        temperature: Sampling temperature.
        disable_thinking: When false, the model keeps its own reasoning, as :func:`build_chat_completion_request_kwargs`
            leaves it.
        stream: Whether to request streaming; a streamed request also asks for the token counts in its last chunk.

    Returns:
        The kwargs dict for ``client.chat.completions.create``.
    """
    request_kwargs: Dict[str, Any] = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": temperature,
        "top_p": settings.top_p,
        "max_tokens": settings.max_tokens,
        "timeout": httpx.Timeout(ANSWER_TIMEOUT_S, connect=provider_health.CONNECT_TIMEOUT_S),
    }
    if disable_thinking:
        request_kwargs["extra_body"] = {"reasoning": {"effort": "none"}}
    if stream:
        request_kwargs["stream"] = True
        request_kwargs["stream_options"] = {"include_usage": True}
    return request_kwargs


def call_model(
    model: str,
    prompt: str,
    temperature: float,
    disable_thinking: bool = True,
    *,
    measured: bool = False,
    calls: Optional[CallLog] = None,
    purpose: str = "decomposition",
) -> str:
    """Call the OpenRouter model with up to 3 attempts; return raw text or "".

    A key that doesn't work ends them: :class:`KeyDoesNotWork` comes through, and names it (:func:`key_trouble`).

    Args:
        model: Model name.
        prompt: User prompt.
        temperature: Sampling temperature.
        disable_thinking: Forwarded to the request builder.
        measured: When true, send the best pipeline's fill body (:func:`build_measured_openrouter_kwargs`).
        calls: The run's call log; each attempt is recorded there with this purpose.
        purpose: What the call is for, as the call log names it.

    Returns:
        The raw model text, or ``""`` if all attempts fail or return HTML/empty.

    Side effects:
        Performs OpenRouter HTTP calls.
    """
    try:
        client = get_openai_client()
    except UnusableKey as e:
        raise key_trouble(OPENROUTER_MODEL_PROVIDER, e) or e

    for attempt in range(1, 4):
        pending = start_call(calls, purpose, OPENROUTER_MODEL_PROVIDER, model)
        try:
            resp = client.chat.completions.create(
                **(
                    build_measured_openrouter_kwargs(model, prompt, temperature, disable_thinking=disable_thinking)
                    if measured
                    else build_chat_completion_request_kwargs(
                        model,
                        prompt,
                        temperature,
                        disable_thinking=disable_thinking,
                    )
                )
            )
            usage = getattr(resp, "usage", None)
            text = resp.choices[0].message.content or ""
            stripped = text.strip()

            if stripped.startswith("<!DOCTYPE html") or stripped.startswith("<html"):
                pending.finish("unusable", error="The model returned HTML.", usage=usage)
                continue
            if not stripped:
                pending.finish("unusable", error="The model returned no text.", usage=usage)
                continue

            pending.finish("ok", usage=usage)
            return text

        except APIStatusError as e:
            pending.finish("error", error=call_error(e))
            print(f"APIStatusError attempt {attempt}: {without_keys(e)}")
            if trouble := key_trouble(OPENROUTER_MODEL_PROVIDER, e):
                raise trouble from e
        except (OpenAIError, httpx.HTTPError) as e:
            pending.finish("error", error=call_error(e))
            print(f"Transport error attempt {attempt}: {without_keys(e)}")
        except Exception as e:
            pending.finish("error", error=call_error(e))
            print(f"Unexpected error attempt {attempt}: {without_keys(e)}")

    return ""


@dataclass
class FillAnswer:
    """One of the fill answers the best pipeline asks for side by side.

    Attributes:
        text: The answer's text without reasoning, or ``None`` when no answer came.
        usage: The ``usage`` PSNC reported, if any.
        error: Why no answer came, or ``None``.
        pending: Its call, not yet finished: the vote decides its status.
    """

    text: Optional[str]
    usage: Any
    error: Optional[BaseException]
    pending: Optional[PendingCall]


def send_psnc_fill(
    model: str,
    prompt: str,
    temperature: float,
    *,
    calls: Optional[CallLog],
    start: Optional[Callable[[], Optional[PendingCall]]] = None,
) -> FillAnswer:
    """Send the measured fill prompt once, not streamed and without retry; its call is finished by the caller.

    Args:
        model: PSNC model name.
        prompt: The fill prompt.
        temperature: Sampling temperature.
        calls: The run's call log; the call is started here and finished once the answers are compared.
        start: Starts the call in place of :func:`start_call` (the stream's background answers); when it gives
            ``None`` the stream has ended and nothing is sent.

    Returns:
        The answer, or why none came. A key that cannot be sent gives no call, nor does a ``start`` that gives
        ``None``: nothing was sent.

    Side effects:
        One PSNC HTTP call.
    """
    try:
        headers = psnc_chat_headers()
        provider_health.PSNC.before_request()
    except RuntimeError as e:  # no usable key, or PSNC paused: nothing is sent
        return FillAnswer(None, None, e, None)
    pending = start() if start is not None else start_call(calls, "decomposition", PSNC_MODEL_PROVIDER, model)
    if pending is None:
        return FillAnswer(None, None, None, None)
    try:
        response = provider_health.post(
            get_http_session(),
            psnc_chat_completions_url(),
            headers=headers,
            json=_psnc_payload(model, prompt, temperature, disable_thinking=True, stream=False, measured=True),
            timeout=provider_health.timeout(ANSWER_TIMEOUT_S),
        )
        response.raise_for_status()
        data = response.json()
    except Exception as e:  # the vote decides; no answer counts as unusable there
        pending.answered()
        return FillAnswer(None, None, e, pending)
    pending.answered()
    usage = data.get("usage") if isinstance(data, dict) else None
    return FillAnswer(_extract_chat_completion_text(data), usage, None, pending)


def send_openrouter_fill(
    model: str,
    prompt: str,
    temperature: float,
    *,
    calls: Optional[CallLog],
    start: Optional[Callable[[], Optional[PendingCall]]] = None,
    disable_thinking: bool = True,
) -> FillAnswer:
    """Send the fill prompt once to OpenRouter, as :func:`send_psnc_fill` does to PSNC; its call is finished by the caller.

    The body is :func:`build_measured_openrouter_kwargs`'s. The OpenRouter client retries a lost connection, HTTP
    408, 409, 429 and 5xx itself, twice; nothing here does.

    Args:
        model: OpenRouter model name.
        prompt: The fill prompt.
        temperature: Sampling temperature.
        calls: The run's call log; the call is started here and finished once the answers are compared.
        start: Starts the call in place of :func:`start_call` (the stream's background answers); when it gives
            ``None`` the stream has ended and nothing is sent.
        disable_thinking: Forwarded to the request builder.

    Returns:
        The answer, or why none came. A key that cannot be sent gives no call, nor does a ``start`` that gives
        ``None``: nothing was sent.

    Side effects:
        One OpenRouter request, and the client's own retries.
    """
    try:
        client = get_openai_client()
    except RuntimeError as e:  # no usable key: nothing is sent
        return FillAnswer(None, None, e, None)
    pending = start() if start is not None else start_call(calls, "decomposition", OPENROUTER_MODEL_PROVIDER, model)
    if pending is None:
        return FillAnswer(None, None, None, None)
    try:
        response = client.chat.completions.create(
            **build_measured_openrouter_kwargs(model, prompt, temperature, disable_thinking=disable_thinking)
        )
        text = response.choices[0].message.content or ""
    except Exception as e:  # the vote decides; no answer counts as unusable there
        pending.answered()
        return FillAnswer(None, None, e, pending)
    pending.answered()
    return FillAnswer(text, getattr(response, "usage", None), None, pending)


def chat_completion_text(data: Any) -> str:
    """The assistant's text of a non-streamed chat-completions body, without reasoning; ``""`` when there is none."""
    return _extract_chat_completion_text(data) if isinstance(data, dict) else ""


def _extract_chat_completion_text(data: Dict[str, Any]) -> str:
    """Extract assistant text from a (non-streamed) chat-completions JSON body."""
    choices = data.get("choices") if isinstance(data, dict) else None
    if not isinstance(choices, list) or not choices:
        return ""

    first_choice = choices[0]
    if not isinstance(first_choice, dict):
        return ""

    message = first_choice.get("message")
    if isinstance(message, dict):
        return flatten_text_fragments(message.get("content"))

    return flatten_text_fragments(first_choice.get("text"))


def _psnc_payload(
    model: str,
    prompt: str,
    temperature: float,
    *,
    disable_thinking: bool,
    stream: bool,
    measured: bool,
) -> Dict[str, Any]:
    """Select and build the PSNC request body for this call.

    The two builders stay separate: the measured body carries exactly seven
    keys, the legacy body keeps both reasoning switches. This is the only place
    that chooses between them.

    Args:
        model: PSNC model name.
        prompt: User prompt.
        temperature: Sampling temperature.
        disable_thinking: Forwarded to the legacy builder.
        stream: Whether to request a streamed response.
        measured: Whether to send the measured body.

    Returns:
        The request payload dict.
    """
    if measured:
        return build_measured_psnc_payload(
            model,
            prompt,
            temperature=temperature,
            top_p=settings.top_p,
            max_tokens=settings.max_tokens,
            stream=stream,
        )
    return build_psnc_chat_payload(model, prompt, temperature, disable_thinking=disable_thinking, stream=stream)


def call_psnc_model(
    model: str,
    prompt: str,
    temperature: float,
    disable_thinking: bool = True,
    *,
    measured: bool = False,
    calls: Optional[CallLog] = None,
    purpose: str = "decomposition",
) -> str:
    """Call the PSNC model with up to 3 attempts; return raw text or "".

    While PSNC is paused (``provider_health``) no attempt is sent and nothing is recorded:
    ``provider_health.PsncPaused`` comes through, also when an earlier attempt paused it, so that the run stops
    asking PSNC and can say why. So does :class:`KeyDoesNotWork` when its key doesn't work (:func:`key_trouble`).

    Args:
        model: PSNC model name.
        prompt: User prompt.
        temperature: Sampling temperature.
        disable_thinking: Forwarded to the payload builder.
        measured: When true, send the measured request body instead of the legacy one.
        calls: The run's call log; each attempt is recorded there with this purpose.
        purpose: What the call is for, as the call log names it.

    Returns:
        The raw model text, or ``""`` if all attempts fail or return HTML/empty.

    Side effects:
        Performs PSNC HTTP calls.
    """
    url = psnc_chat_completions_url()
    try:
        headers = psnc_chat_headers()
    except UnusableKey as e:
        raise key_trouble(PSNC_MODEL_PROVIDER, e) or e

    for attempt in range(1, 4):
        provider_health.PSNC.before_request()  # paused: nothing is sent, so there is no call to record
        pending = start_call(calls, purpose, PSNC_MODEL_PROVIDER, model)
        try:
            response = provider_health.post(
                get_http_session(),
                url,
                headers=headers,
                json=_psnc_payload(
                    model,
                    prompt,
                    temperature,
                    disable_thinking=disable_thinking,
                    stream=False,
                    measured=measured,
                ),
                timeout=provider_health.timeout(ANSWER_TIMEOUT_S),
            )
            response.raise_for_status()
            data = response.json()
            usage = data.get("usage") if isinstance(data, dict) else None
            text = _extract_chat_completion_text(data)
            stripped = text.strip()

            if stripped.startswith("<!DOCTYPE html") or stripped.startswith("<html"):
                pending.finish("unusable", error="The model returned HTML.", usage=usage)
                continue
            if not stripped:
                pending.finish("unusable", error="The model returned no text.", usage=usage)
                continue

            pending.finish("ok", usage=usage)
            return text
        except requests.HTTPError as e:
            pending.finish("error", error=call_error(e))
            response_text = without_keys(getattr(e.response, "text", ""))
            print(f"PSNC HTTP error attempt {attempt}: {without_keys(e)} {response_text[:500]}")
            if trouble := key_trouble(PSNC_MODEL_PROVIDER, e):
                raise trouble from e
        except requests.RequestException as e:
            pending.finish("error", error=call_error(e))
            print(f"PSNC transport error attempt {attempt}: {without_keys(e)}")
        except Exception as e:
            pending.finish("error", error=call_error(e))
            print(f"Unexpected PSNC error attempt {attempt}: {without_keys(e)}")

    return ""


def coerce_prediction(pred: Dict[str, Any]) -> Dict[str, Any]:
    """Normalize a raw prediction: ensure onto keys exist with sane defaults.

    Args:
        pred: The raw parsed prediction (or ``None``).

    Returns:
        A new dict with all ``ONTO_KEYS`` present (``[]`` for ``hasConstraint``,
        ``""`` otherwise) and ``hasProperty`` flattened from dict to label.
    """
    pred = dict(pred or {})

    for k in ONTO_KEYS:
        if k not in pred or pred[k] is None:
            pred[k] = [] if k == "hasConstraint" else ""
        elif k == "hasConstraint" and not isinstance(pred[k], list):
            pred[k] = []

    if isinstance(pred.get("hasProperty"), dict):
        pred["hasProperty"] = pred["hasProperty"].get("label", "") or ""

    return pred


def parse_llm_json(raw: str, definition: str) -> Dict[str, Any]:
    """Extract and normalize the JSON object from raw model output.

    Args:
        raw: The raw model text (may include code fences/prose).
        definition: The original definition, written back into the result.

    Returns:
        The coerced prediction dict.

    Raises:
        ValueError: If no JSON object is found or it fails to decode.
    """
    cleaned = _JSON_FENCE_RE.sub("", raw).strip()
    match = _JSON_BLOCK_RE.search(cleaned)

    if not match:
        raise ValueError("No JSON object found in model output.")

    try:
        data = json.loads(match.group(0))
    except Exception as e:
        raise ValueError(f"JSON decode failure: {e}") from e

    data["definition"] = definition
    return coerce_prediction(data)


def resolve_model_provider(requested_provider: Optional[str]) -> str:
    """Resolve and validate the requested provider against the enabled set.

    Args:
        requested_provider: The requested provider, or ``None`` for the default.

    Returns:
        The resolved, lower-cased provider key.

    Raises:
        ValueError: If the provider is not enabled.
    """
    provider = (requested_provider or settings.default_model_provider).strip().lower()

    if not provider:
        provider = settings.default_model_provider

    if provider not in settings.enabled_model_providers:
        raise ValueError(
            f"Model provider '{provider}' is not enabled. "
            f"Enabled providers: {', '.join(settings.enabled_model_providers)}"
        )

    return provider


def resolve_model_name(requested_model_name: Optional[str], model_provider: Optional[str] = None) -> str:
    """Resolve and validate the requested model name for a provider.

    Args:
        requested_model_name: The requested model, or ``None`` for the provider default.
        model_provider: The provider; defaults to the configured default provider.

    Returns:
        The resolved model name.

    Raises:
        ValueError: If the model is not allowed for the provider.
    """
    if model_provider is None:
        model_provider = settings.default_model_provider

    default_model = settings.psnc_model_name if model_provider == PSNC_MODEL_PROVIDER else settings.model_name
    allowed_models = settings.psnc_model_names if model_provider == PSNC_MODEL_PROVIDER else settings.model_names
    selected_model = (requested_model_name or default_model).strip()

    if not selected_model:
        selected_model = default_model

    if selected_model not in allowed_models:
        raise ValueError(f"Unsupported model '{selected_model}'. Allowed models: {', '.join(allowed_models)}")

    return selected_model


def _as_plain_data(value: Any) -> Any:
    """Recursively convert pydantic models / tuples to plain JSON-ish data."""
    if value is None:
        return None
    if hasattr(value, "model_dump"):
        try:
            return value.model_dump(exclude_none=True)
        except Exception:
            return value
    if isinstance(value, list):
        return [_as_plain_data(item) for item in value]
    if isinstance(value, tuple):
        return [_as_plain_data(item) for item in value]
    if isinstance(value, dict):
        return {key: _as_plain_data(item) for key, item in value.items()}
    return value


def flatten_text_fragments(value: Any) -> str:
    """Flatten nested content/reasoning fragments into a single text string.

    Args:
        value: Any content value (str, list, dict, pydantic model, or None).

    Returns:
        The concatenated text.
    """
    plain_value = _as_plain_data(value)

    if plain_value is None:
        return ""
    if isinstance(plain_value, str):
        return plain_value
    if isinstance(plain_value, list):
        return "".join(flatten_text_fragments(item) for item in plain_value)
    if isinstance(plain_value, dict):
        fragments: List[str] = []

        for key in ("text", "summary", "reasoning"):
            if key in plain_value:
                fragments.append(flatten_text_fragments(plain_value[key]))

        if fragments:
            return "".join(fragments)

    return ""


def extract_stream_text_deltas(chunk: Any) -> Tuple[str, str]:
    """Extract ``(reasoning_delta, content_delta)`` from an OpenAI stream chunk."""
    choices = getattr(chunk, "choices", None) or []
    if not choices:
        return "", ""

    delta = getattr(choices[0], "delta", None)
    if delta is None:
        return "", ""

    content_delta = flatten_text_fragments(getattr(delta, "content", None))

    reasoning_fragments: List[str] = []
    for attr_name in ("reasoning", "reasoning_content", "reasoning_text"):
        reasoning_fragments.append(flatten_text_fragments(getattr(delta, attr_name, None)))

    reasoning_fragments.append(flatten_text_fragments(getattr(delta, "reasoning_details", None)))

    reasoning_delta = "".join(fragment for fragment in reasoning_fragments if fragment)
    return reasoning_delta, content_delta


def extract_stream_text_deltas_from_dict(data: Dict[str, Any]) -> Tuple[str, str]:
    """Extract ``(reasoning_delta, content_delta)`` from a PSNC SSE JSON event."""
    choices = data.get("choices") if isinstance(data, dict) else None
    if not isinstance(choices, list) or not choices:
        return "", ""

    first_choice = choices[0]
    if not isinstance(first_choice, dict):
        return "", ""

    delta = first_choice.get("delta")
    if isinstance(delta, dict):
        content_delta = flatten_text_fragments(delta.get("content"))
        reasoning_delta = "".join(
            flatten_text_fragments(delta.get(key))
            for key in ("reasoning", "reasoning_content", "reasoning_text", "reasoning_details")
        )
        return reasoning_delta, content_delta

    message = first_choice.get("message")
    if isinstance(message, dict):
        content_delta = flatten_text_fragments(message.get("content"))
        reasoning_delta = "".join(
            flatten_text_fragments(message.get(key))
            for key in ("reasoning", "reasoning_content", "reasoning_text", "reasoning_details")
        )
        return reasoning_delta, content_delta

    text_delta = flatten_text_fragments(first_choice.get("text"))
    return "", text_delta


def stream_psnc_model(
    model: str,
    prompt: str,
    temperature: float,
    *,
    disable_thinking: bool = True,
    measured: bool = False,
    usage: Optional[Dict[str, Any]] = None,
) -> Iterator[Tuple[str, str]]:
    """Stream a PSNC completion as ``(reasoning_delta, content_delta)`` pairs.

    Args:
        model: PSNC model name.
        prompt: User prompt.
        temperature: Sampling temperature.
        disable_thinking: Forwarded to the payload builder.
        measured: When true, send the measured request body instead of the legacy one.
        usage: Filled with the ``usage`` of any event that carries one. The measured body
            cannot ask for it, so it stays empty unless PSNC sends it unasked.

    Returns:
        An iterator of ``(reasoning_delta, content_delta)`` tuples per SSE event. The request
        is sent when the iterator is first advanced; a ``PSNC_API_KEY`` that is missing or that
        cannot be sent fails here, before anything is sent (:func:`psnc_chat_headers` raises), and
        so does a paused PSNC (``provider_health.PsncPaused``).
    """
    headers = psnc_chat_headers()
    provider_health.PSNC.before_request()
    payload = _psnc_payload(
        model,
        prompt,
        temperature,
        disable_thinking=disable_thinking,
        stream=True,
        measured=measured,
    )
    return _psnc_stream_events(headers, payload, usage)


def _psnc_stream_events(
    headers: Dict[str, str], payload: Dict[str, Any], usage: Optional[Dict[str, Any]]
) -> Iterator[Tuple[str, str]]:
    """Send a streamed PSNC request and yield its deltas, keeping any ``usage`` it reports.

    Args:
        headers: The request headers, with the key.
        payload: The request body.
        usage: Filled with the ``usage`` of any event that carries one, if given.

    Yields:
        ``(reasoning_delta, content_delta)`` tuples per SSE event.

    Side effects:
        Opens a streaming HTTP POST to PSNC.
    """
    response = provider_health.post(
        get_http_session(),
        psnc_chat_completions_url(),
        headers=headers,
        json=payload,
        stream=True,
        timeout=provider_health.timeout(ANSWER_TIMEOUT_S),
    )
    response.raise_for_status()

    for raw_line in response.iter_lines(decode_unicode=True):
        if not raw_line:
            continue

        line = raw_line.strip()
        if line.startswith("data:"):
            line = line.removeprefix("data:").strip()

        if not line or line == "[DONE]":
            continue

        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue

        if usage is not None and isinstance(event, dict) and isinstance(event.get("usage"), dict):
            usage.update(event["usage"])
        yield extract_stream_text_deltas_from_dict(event)


def call_llm_loose(
    model_provider: str,
    model: str,
    prompt: str,
    definition: str,
    temperature: float,
    disable_thinking: bool = True,
    *,
    measured: bool = False,
    calls: Optional[CallLog] = None,
) -> Tuple[str, Dict[str, Any]]:
    """Call the selected provider up to 3 times and parse JSON from the output.

    Args:
        model_provider: ``"psnc"`` or ``"openrouter"``.
        model: Model name.
        prompt: User prompt.
        definition: Original definition (written into the parsed result).
        temperature: Sampling temperature.
        disable_thinking: Forwarded to the provider call.
        measured: When true, send the best pipeline's body: PSNC's measured body, or its OpenRouter form.
        calls: The run's call log; every attempt is recorded as a decomposition call.

    Returns:
        A ``(raw_text, prediction)`` tuple; ``prediction`` is ``{}`` if parsing
        never succeeded.

    Side effects:
        Performs LLM HTTP calls.
    """
    last_raw = ""

    for attempt in range(1, 4):
        raw = (
            call_psnc_model(
                model, prompt, temperature, disable_thinking=disable_thinking, measured=measured, calls=calls
            )
            if model_provider == PSNC_MODEL_PROVIDER
            else call_model(
                model, prompt, temperature, disable_thinking=disable_thinking, measured=measured, calls=calls
            )
        )
        last_raw = raw

        if not raw.strip():
            continue

        try:
            data = parse_llm_json(raw, definition)
            return raw, data
        except Exception as e:
            mark_unusable(calls, "decomposition", f"Not valid JSON: {without_keys(e)}")
            print(f"LLM parse attempt {attempt} failed: {without_keys(e)}")

    return last_raw, {}


def stream_event(event_type: str, **payload: Any) -> str:
    """Serialize a stream event as a single NDJSON line.

    Args:
        event_type: The event ``type`` discriminator.
        **payload: Additional event fields.

    Returns:
        The JSON line (terminated by a newline).
    """
    return json.dumps({"type": event_type, **payload}, ensure_ascii=False) + "\n"
