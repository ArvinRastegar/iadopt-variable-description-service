"""The OpenRouter fallback: a run of the best pipeline on PSNC that ends without a result goes on there (``pipeline``).

It was added while PSNC could not be reached from the cluster: the same model on OpenRouter
(``FALLBACK_MODEL_NAME``), with the same prompt and pipeline, as every model a person picks gets them. The examples are
chosen by PSNC's embedding there too; when it does not answer, the prompt shows the fixed 25. The result, the record
and the admin page name the model that answered.

Nothing here reaches PSNC or OpenRouter. PSNC is ``test_best_pipeline.py``'s fake. OpenRouter is a fake too: its
matrix finder comes over the same fake HTTP session, which sends each request to the fake its URL names, and its fill
answers, stream and label come through a fake OpenAI client. Both fakes keep what each request carried. The
side-by-side requests run one after another, so that the order is fixed. The whole best pipeline runs here, as in
``test_best_pipeline.py``, and so does the fallback, which every other module runs without (``conftest.py``).
"""

from __future__ import annotations

import io
import json
import logging
import sys
import threading
from collections import Counter
from types import SimpleNamespace
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple
from unittest.mock import patch

import httpx
import monitor_support
import openai
import pytest
import requests
from test_best_pipeline import (ANSWER, BASE_URL, DEFINITION, MEASURED_SETTINGS, MODEL, RESULT_KEYS, Answer, Psnc,
                                SerialPool, by_fields, chat, embedding, finder_says, fixed_ids, happy, labelled,
                                legacy_prompt, nearest_last, query_vector, session_places, statement_of, streamed)
from test_best_pipeline import measured  # noqa: F401  (a fixture the ones below ask for)
from test_quality_gate import container
from test_records import CLIENT, RecordTestCase

from app import pipeline
from app.clients import openai_client
from app.core.config import settings
from app.services import example_retrieval, measured_prompt, monitor, provider_health
from app.services.call_log import CallLog, Served
from app.services.psnc_failures import refused

FALLBACK_MODEL = "qwen/qwen3.8-27b"
OPENROUTER_KEY = "test-openrouter-key"
FALLBACK_SETTINGS: Dict[str, Any] = {
    "fallback_model_name": FALLBACK_MODEL, "openrouter_api_key": OPENROUTER_KEY,
    "enabled_model_providers_raw": "psnc",  # the fallback needs no OpenRouter offered to users
}
NOTE_UNUSABLE = "[PSNC gave no usable answer, so qwen/qwen3.8-27b on OpenRouter answers instead.]\n\n"
NOTE_PAUSED = "[PSNC can't be reached for now, so qwen/qwen3.8-27b on OpenRouter answers instead.]\n\n"
NOTE_KEY = "[The API key for PSNC doesn't work, so qwen/qwen3.8-27b on OpenRouter answers instead.]\n\n"
PICKED_MODEL = "qwen/qwen3-32b"  # an OpenRouter model a user may choose
OTHER_MODEL = "Qwen3.5-397B-A17B"  # another PSNC model a user may choose
UNREADABLE = "This is not the JSON the prompt asks for."
OPENROUTER_DOWN = "OpenRouter answered none of the 3 requests; the last: RuntimeError: upstream down"
NO_REASONING = {"reasoning": {"effort": "none"}}
HANG = "Read timed out. (read timeout=5)"  # how urllib3 reports a TLS handshake that never finishes
HANDSHAKE = "ConnectTimeout: The TLS handshake with psnc.test did not finish within 5 s."


# ------------------------------------------------------------------------------------------------
# The fake OpenRouter
# ------------------------------------------------------------------------------------------------


class OpenRouter:
    """The fake OpenRouter: answers each kind of request from its own script and keeps what each carried, in order.

    The matrix finder comes over HTTP (``post``); the fill answers, the stream and the label through the OpenAI client
    (``chat.completions.create``). Kinds: ``finder``, ``fill`` (the best pipeline's body, which has ``top_p``),
    ``stream``, and ``label`` (today's body).
    """

    def __init__(self, finder: Sequence[Any] = (), fill: Sequence[Any] = (), stream: Sequence[Any] = (),
                 label: Sequence[Any] = ()) -> None:
        self.scripts = {"finder": list(finder), "fill": list(fill), "stream": list(stream), "label": list(label)}
        self.requests: List[SimpleNamespace] = []
        self.lock = threading.Lock()
        self.chat = SimpleNamespace(completions=SimpleNamespace(create=self.create))

    def post(self, url: str, headers: Any = None, json: Any = None, timeout: Any = None, **_: Any) -> Any:
        assert url == openai_client.openrouter_chat_completions_url(), url
        return self._answer(SimpleNamespace(kind="finder", headers=dict(headers or {}), body=json, timeout=timeout))

    def create(self, **kwargs: Any) -> Any:
        kind = "stream" if kwargs.get("stream") else "fill" if "top_p" in kwargs else "label"
        return self._answer(SimpleNamespace(kind=kind, headers={}, body=kwargs, timeout=kwargs.get("timeout")))

    def _answer(self, request: SimpleNamespace) -> Any:
        with self.lock:
            self.requests.append(request)
            script = self.scripts[request.kind]
            if not script:
                raise AssertionError(f"OpenRouter got a {request.kind} request the test did not expect")
            outcome = script.pop(0)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    def kinds(self) -> List[str]:
        return [request.kind for request in self.requests]

    def of(self, kind: str) -> List[SimpleNamespace]:
        return [request for request in self.requests if request.kind == kind]


class Network:
    """The HTTP session every module gets: each request goes to the fake its URL names."""

    def __init__(self, psnc: Psnc, openrouter: OpenRouter) -> None:
        self.psnc, self.openrouter = psnc, openrouter

    def post(self, url: str, **kwargs: Any) -> Any:
        if url.startswith(openai_client.OPENROUTER_BASE_URL):
            return self.openrouter.post(url, **kwargs)
        assert url.startswith(BASE_URL), url
        return self.psnc.post(url, **kwargs)


ORIGINAL_CLIENT = openai_client.get_openai_client


def client_places() -> List[Any]:
    """Every module of the application that holds the OpenRouter client's getter."""
    return [module for name, module in list(sys.modules.items())
            if module is not None and (name == "app" or name.startswith("app."))
            and getattr(module, "get_openai_client", None) is ORIGINAL_CLIENT]


def completion(content: str) -> Any:
    """A chat completion as the OpenAI client gives it."""
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
                           usage=SimpleNamespace(prompt_tokens=5000, completion_tokens=90))


def chunks(content: str) -> Iterator[Any]:
    """A streamed chat completion: the answer in one chunk, then the token counts in a last chunk without choices."""
    return iter([SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content=content))], usage=None),
                 SimpleNamespace(choices=[], usage=SimpleNamespace(prompt_tokens=5000, completion_tokens=90))])


LABELLED = completion(json.dumps({"label": "dissolved oxygen in lake water",
                                  "comment": "How much oxygen is dissolved in the water of a lake."}))


def openrouter_answers(*, stream: bool = False) -> Dict[str, Any]:
    """OpenRouter's script when it answers: the finder, three answers (the first one streamed on a stream), the label."""
    return dict(finder=[finder_says(41)], fill=[completion(ANSWER)] * (2 if stream else 3),
                stream=[chunks(ANSWER)] if stream else [], label=[LABELLED])


def psnc_answers_none(*, stream: bool = False, status: int = 503) -> Dict[str, Any]:
    """PSNC's script when its embedding answers, for the fallback too, and its finder, but none of the three answers
    comes (HTTP 503)."""
    return dict(embedding=[embedding(query_vector())] * 2, finder=[finder_says(41)],
                fill=[Answer(status=status)] * (2 if stream else 3), stream=[Answer(status=status)] if stream else [])


def pause_psnc() -> None:
    for _ in range(provider_health.FAILURES_TO_PAUSE):
        provider_health.PSNC.not_reached("TLS handshake timed out")


def fixed_prompt() -> str:
    """The fill prompt while PSNC chooses no examples: the fixed 25, and the finder's statement after the definition."""
    return measured_prompt.render_measured_prompt(
        DEFINITION + statement_of(41), demonstrations=list(example_retrieval.fallback_examples().demonstrations))


def run(model_provider: Optional[str] = "psnc", **options: Any) -> Tuple[Dict[str, Any], CallLog]:
    log = CallLog()
    return pipeline.run_pipeline(DEFINITION, model_provider=model_provider, calls=log, **options), log


def stream(model_provider: Optional[str] = "psnc", **options: Any) -> Tuple[List[Dict[str, Any]], CallLog]:
    log = CallLog()
    lines = pipeline.stream_pipeline_events(DEFINITION, model_provider=model_provider, calls=log, **options)
    return [json.loads(line) for line in lines], log


def error_of(streams: bool, model_provider: str, **options: Any) -> str:
    """Why a run ended without a result, as its user reads it on the stream or gets it from ``POST /api/decompose``."""
    if streams:
        events, _ = stream(model_provider, **options)
        assert events[-1]["type"] == "error", events[-1]
        return events[-1]["detail"]
    with pytest.raises(RuntimeError) as failure:
        run(model_provider, **options)
    return str(failure.value)


def three(answer: Any, streams: bool) -> Dict[str, Any]:
    """The three side-by-side answers of a provider's script, one of them streamed on a stream."""
    return dict(fill=[answer] * 2, stream=[answer]) if streams else dict(fill=[answer] * 3)


@pytest.fixture
def picked(monkeypatch: pytest.MonkeyPatch, fallback_on: None) -> None:
    """A service that also offers another PSNC model and one on OpenRouter; neither has a fallback."""
    for name, value in {"enabled_model_providers_raw": "psnc,openrouter", "model_name": PICKED_MODEL,
                        "psnc_model_names_raw": f"{MODEL},{OTHER_MODEL}"}.items():
        monkeypatch.setattr(settings, name, value)


def openrouter_refuses() -> Exception:
    """What the OpenRouter client raises when the key is refused."""
    refusal = httpx.Response(401, request=httpx.Request("POST", "https://openrouter.test"))
    return openai.AuthenticationError("no", response=refusal, body=None)


@pytest.fixture
def fallback_on(monkeypatch: pytest.MonkeyPatch, measured: None) -> None:  # noqa: F811
    """The measured path on PSNC as prod runs it, with the fallback on."""
    for name, value in FALLBACK_SETTINGS.items():
        monkeypatch.setattr(settings, name, value)


@pytest.fixture
def network(monkeypatch: pytest.MonkeyPatch, fallback_on: None) -> Callable[..., Network]:
    """Installs a fake PSNC and a fake OpenRouter; the side-by-side requests run one after another."""
    sessions, clients = session_places(), client_places()

    def install(psnc: Optional[Dict[str, Any]] = None, openrouter: Optional[Dict[str, Any]] = None) -> Network:
        fake = Network(Psnc(**(psnc or {})), OpenRouter(**(openrouter or {})))
        for module in sessions:
            monkeypatch.setattr(module, "get_http_session", lambda: fake)
        for module in clients:
            monkeypatch.setattr(module, "get_openai_client", lambda: fake.openrouter)
        monkeypatch.setattr(pipeline, "ThreadPoolExecutor", SerialPool)
        return fake

    return install


# ------------------------------------------------------------------------------------------------
# A run that goes to the fallback
# ------------------------------------------------------------------------------------------------


def test_a_run_psnc_answers_none_of_goes_on_on_openrouter(network):
    fake = network(psnc_answers_none(), openrouter_answers())
    result, log = run()
    # The answers are not asked for again one by one; the examples are chosen again, for the fallback's prompt.
    assert fake.psnc.kinds() == ["embedding", "finder", "fill", "fill", "fill", "embedding"]
    assert fake.openrouter.kinds() == ["finder", "fill", "fill", "fill", "label"]
    assert set(result) == RESULT_KEYS and result["raw_llm_output"] == ANSWER
    assert (result["model_provider"], result["model_name"]) == ("openrouter", FALLBACK_MODEL)
    assert log.served() == Served("openrouter", FALLBACK_MODEL)
    assert by_fields(log.calls(), "purpose", "provider", "status") == [
        ("examples", "psnc", "ok"), ("matrix", "psnc", "ok"), *[("decomposition", "psnc", "error")] * 3,
        ("examples", "psnc", "ok"), ("matrix", "openrouter", "ok"), ("decomposition", "openrouter", "ok"),
        *[("decomposition", "openrouter", "unusable")] * 2, ("label", "openrouter", "ok")]
    assert log.choices() == {"examples": {"source": "retrieved", "ids": nearest_last(query_vector())}, "matrix": "41",
                             "answers": {"asked": 3, "kept": 1}}


def test_the_fallback_asks_openrouter_exactly_what_psnc_was_asked(network):
    """The same requests with the same prompts, as OpenRouter takes them."""
    fake = network(psnc_answers_none(), openrouter_answers())
    run()
    finder, psnc_finder = fake.openrouter.of("finder")[0], fake.psnc.of("finder")[0].body
    assert (finder.headers["Authorization"], finder.timeout) == (f"Bearer {OPENROUTER_KEY}", (5, 20))
    assert finder.body == {"model": FALLBACK_MODEL, "reasoning": {"effort": "none"}, **{
        key: psnc_finder[key] for key in ("messages", "stream", "temperature", "top_p", "max_tokens")}}
    psnc_fill = fake.psnc.of("fill")[0].body
    for fill in fake.openrouter.of("fill"):
        assert fill.body == {"model": FALLBACK_MODEL, "extra_body": NO_REASONING,
                             "timeout": httpx.Timeout(120, connect=5), **{
                                 key: psnc_fill[key] for key in ("messages", "temperature", "top_p", "max_tokens")}}
    label = fake.openrouter.of("label")[0].body
    assert (label["model"], label["extra_body"]) == (FALLBACK_MODEL, NO_REASONING)


def test_a_psnc_whose_handshake_hangs_as_on_live_is_paused_and_the_run_goes_on_on_openrouter(network):
    """PSNC's TLS handshake never finishes, which urllib3 reports as a read timeout before the read limit. The second
    such request pauses PSNC (``provider_health``), so two of the three answers are never sent."""
    hang = requests.ReadTimeout(HANG)
    fake = network(dict(embedding=[hang], finder=[hang], fill=[hang]), openrouter_answers())
    result, log = run()
    assert fake.psnc.kinds() == ["embedding", "finder", "fill"]
    assert provider_health.PSNC.paused()
    assert (result["model_provider"], result["raw_llm_output"]) == ("openrouter", ANSWER)
    assert by_fields(log.calls()[:3], "purpose", "error") == [
        ("examples", "embedding request timed out after 5 s. PSNC's embedding model did not answer in time."),
        ("matrix", "matrix finder could not connect within 5 s. No connection to PSNC."),
        ("decomposition", HANDSHAKE)]
    assert by_fields(log.calls()[3:4], "purpose", "provider", "status") == [("examples", "psnc", "error")]  # not sent
    assert [call.provider for call in log.calls()[4:]] == ["openrouter"] * 5
    assert fake.openrouter.of("fill")[0].body["messages"] == [{"role": "user", "content": fixed_prompt()}]


def test_a_run_while_psnc_is_paused_goes_to_openrouter_at_once(network):
    fake = network(None, openrouter_answers())
    pause_psnc()
    result, log = run(model_provider=None)  # the default provider, PSNC
    assert fake.psnc.requests == []
    assert fake.openrouter.kinds() == ["finder", "fill", "fill", "fill", "label"]
    assert result["model_provider"] == "openrouter"
    assert log.served() == Served("openrouter", FALLBACK_MODEL)
    assert by_fields(log.calls(), "purpose", "provider") == [
        ("examples", "psnc"), ("matrix", "openrouter"), *[("decomposition", "openrouter")] * 3, ("label", "openrouter")]
    assert "embedding request not sent" in log.calls()[0].error  # why the prompt shows the fixed 25
    assert log.choices()["examples"] == {"source": "fallback", "ids": fixed_ids()}


def test_a_run_while_gatus_check_of_psnc_fails_goes_to_openrouter_without_trying_psnc(network):
    """While Gatus's own check of PSNC fails, runs go to the fallback at once."""
    fake = network(None, openrouter_answers())
    provider_health.PSNC.monitored("Gatus's check of PSNC failed.", valid_s=65)
    result, _ = run(model_provider=None)
    assert fake.psnc.requests == []
    assert result["model_provider"] == "openrouter"


def test_a_stream_psnc_answers_none_of_says_so_and_goes_on_on_openrouter(network):
    fake = network(psnc_answers_none(stream=True), openrouter_answers(stream=True))
    events, log = stream()
    assert fake.psnc.kinds() == ["embedding", "finder", "fill", "fill", "stream", "embedding"]
    assert fake.openrouter.kinds() == ["finder", "fill", "fill", "stream", "label"]
    assert [event["type"] for event in events] == ["raw_delta", "raw_delta", "final"]
    assert [event["delta"] for event in events[:2]] == [NOTE_UNUSABLE, ANSWER]
    final = events[-1]["data"]
    assert (final["model_provider"], final["model_name"]) == ("openrouter", FALLBACK_MODEL)
    assert final["raw_llm_output"] == NOTE_UNUSABLE + ANSWER
    assert log.served() == Served("openrouter", FALLBACK_MODEL)
    streamed = fake.openrouter.of("stream")[0].body
    assert streamed["messages"] == fake.psnc.of("stream")[0].body["messages"]
    assert (streamed["stream_options"], streamed["extra_body"], streamed["timeout"]) == (
        {"include_usage": True}, NO_REASONING, httpx.Timeout(120, connect=5))


def test_a_stream_while_psnc_is_paused_says_so_first(network):
    fake = network(None, openrouter_answers(stream=True))
    pause_psnc()
    events, log = stream()
    assert fake.psnc.requests == [] and {call.provider for call in log.calls()[1:]} == {"openrouter"}
    assert [event.get("delta") for event in events[:-1]] == [NOTE_PAUSED, ANSWER]
    assert events[-1]["data"]["raw_llm_output"] == NOTE_PAUSED + ANSWER


def test_a_run_whose_psnc_answers_cannot_be_used_goes_on_on_openrouter_after_its_tries(network):
    """PSNC answered, but nothing it gave could be read: its tries go on as before, then the run goes on."""
    fake = network(dict(embedding=[embedding(query_vector())] * 2, finder=[finder_says(41)],
                        fill=[chat(UNREADABLE)] * 6), openrouter_answers())
    result, log = run()
    # Three side by side, then three one by one; then the examples for the fallback's prompt.
    assert fake.psnc.kinds() == ["embedding", "finder"] + ["fill"] * 6 + ["embedding"]
    assert fake.openrouter.kinds() == ["finder", "fill", "fill", "fill", "label"]
    assert (result["model_provider"], result["raw_llm_output"]) == ("openrouter", ANSWER)
    assert [call.status for call in log.calls() if call.provider == "psnc"][2:] == ["unusable"] * 6 + ["ok"]


def test_a_stream_whose_psnc_answers_cannot_be_used_goes_on_on_openrouter_after_its_tries(network):
    fake = network(dict(embedding=[embedding(query_vector())] * 2, finder=[finder_says(41)],
                        fill=[chat(UNREADABLE)] * 2, stream=[streamed(UNREADABLE)] * 3), openrouter_answers(stream=True))
    events, _ = stream()
    assert fake.psnc.kinds() == ["embedding", "finder", "fill", "fill", "stream", "stream", "stream", "embedding"]
    assert [event.get("delta") for event in events[-3:-1]] == ["\n\n" + NOTE_UNUSABLE, ANSWER]
    assert events[-1]["data"]["model_provider"] == "openrouter"


def test_when_openrouter_answers_none_either_the_run_fails_at_once_with_openrouters_error(network):
    """As on PSNC with a fallback, the fallback's tries stop once none of its side-by-side answers came."""
    down = RuntimeError("upstream down")
    fake = network(psnc_answers_none(), dict(finder=[finder_says(41)], fill=[down] * 3))
    with pytest.raises(RuntimeError) as failure:
        run()
    assert fake.openrouter.kinds() == ["finder", "fill", "fill", "fill"]
    assert str(failure.value) == OPENROUTER_DOWN

    fake = network(psnc_answers_none(stream=True), dict(finder=[finder_says(41)], fill=[down] * 2, stream=[down]))
    events, _ = stream()
    assert fake.openrouter.kinds() == ["finder", "fill", "fill", "stream"]
    assert events == [{"type": "raw_delta", "delta": NOTE_UNUSABLE}, {"type": "error", "detail": OPENROUTER_DOWN}]


@pytest.mark.parametrize("streams", [False, True])
@pytest.mark.parametrize("key, status, why", [
    (None, 200, "PSNC_API_KEY is not set."),
    ("sk-made-up\n", 200, "PSNC_API_KEY holds a character that cannot be sent in a request header, such as a line "
                          "break at its end."),
    ("sk-made-up", 401, "PSNC refused it (HTTP 401)."),
    ("sk-made-up", 403, "PSNC refused it (HTTP 403)."),
])
def test_a_psnc_key_that_does_not_work_is_named_and_the_run_goes_on_on_openrouter(
    network, monkeypatch, key, status, why, streams
):
    """The note and the alert name the key, not PSNC, whether the key cannot be sent or PSNC refuses it."""
    monkeypatch.setattr(settings, "psnc_api_key", key)
    said: List[Tuple[str, bool, Optional[str]]] = []
    monkeypatch.setattr(monitor, "report", lambda key, ok, text=None: said.append((key, ok, text)))
    refusals = dict(embedding=[Answer(status=status)] * 2, finder=[Answer(status=status)],
                    **three(Answer(status=status), streams)) if status != 200 else None
    fake = network(refusals, openrouter_answers(stream=streams))
    if streams:
        events, _ = stream()
        assert [event.get("delta") for event in events[:-1]] == [NOTE_KEY, ANSWER]
        result = events[-1]["data"]
    else:
        result, _ = run()
    assert result["model_provider"] == "openrouter"
    assert len(fake.psnc.requests) == (0 if status == 200 else 6)  # a key that cannot be sent is not sent
    assert said == [(monitor.PSNC_ANSWERS, False, f"The API key for PSNC doesn't work: {why} A run on {MODEL} went on "
                                                  f"with {FALLBACK_MODEL} on OpenRouter."),
                    (monitor.RUNS_FINISH, True, None)]


def test_an_openrouter_key_that_does_not_work_either_is_named_in_the_error_and_the_alert(network, monkeypatch):
    said: List[Tuple[str, bool, Optional[str]]] = []
    monkeypatch.setattr(monitor, "report", lambda key, ok, text=None: said.append((key, ok, text)))
    network(psnc_answers_none(), dict(finder=[finder_says(41)], fill=[openrouter_refuses()] * 3))
    with pytest.raises(RuntimeError) as failure:
        run()
    named = "The API key for OpenRouter doesn't work: OpenRouter refused it (HTTP 401)."
    assert str(failure.value) == named
    assert said[-1] == (monitor.RUNS_FINISH, False, f"{named} A run failed on {FALLBACK_MODEL} on OpenRouter, the "
                                                    "fallback, so its user got an error.")


@pytest.mark.parametrize("streams", [False, True])
@pytest.mark.parametrize("provider, model, name", [("psnc", OTHER_MODEL, "PSNC"), ("openrouter", PICKED_MODEL, "OpenRouter")])
def test_a_refused_key_ends_a_run_that_has_no_fallback_and_is_named(
    network, picked, capsys, provider, model, name, streams
):
    refusal = Answer(status=401) if provider == "psnc" else openrouter_refuses()
    refusals = dict(finder=[Answer(status=401)], **three(refusal, streams))
    fake = (network(dict(embedding=[Answer(status=401)], **refusals)) if provider == "psnc"
            else network(dict(embedding=[embedding(query_vector())]), refusals))
    named = f"The API key for {name} doesn't work: {name} refused it (HTTP 401)."
    assert error_of(streams, provider, model_name=model) == named
    asked = fake.psnc if provider == "psnc" else fake.openrouter
    assert len(asked.of("fill") + asked.of("stream")) == 3  # none is asked again
    if not streams:  # the stream's own request prints why it failed, the side-by-side ones print nothing
        assert named in capsys.readouterr().out


@pytest.mark.parametrize("streams", [False, True])
def test_refused_answers_beside_another_failure_are_asked_again(network, picked, streams):
    """They say nothing sure about the key, which PSNC took for the examples a moment ago. A refusal after them does."""
    def script(*later: Any) -> Dict[str, Any]:
        first = [Answer(status=503), Answer(status=401), Answer(status=401)]
        asked = dict(stream=[first[0], *later], fill=first[1:]) if streams else dict(fill=[*first, *later])
        return dict(embedding=[embedding(query_vector())], finder=[finder_says(41)], label=[labelled()], **asked)

    network(script(streamed(ANSWER) if streams else chat(ANSWER)))
    result = stream(model_name=OTHER_MODEL)[0][-1]["data"] if streams else run(model_name=OTHER_MODEL)[0]
    assert (result["model_provider"], result["parsed_json"]["hasProperty"]) == ("psnc", "concentration")

    refused_again = script(Answer(status=401))
    if streams:  # the streamed request that got nothing is asked once more without streaming
        refused_again["fill"].append(Answer(status=401))
    network(refused_again)
    assert error_of(streams, "psnc", model_name=OTHER_MODEL) == (
        "The API key for PSNC doesn't work: PSNC refused it (HTTP 401).")


@pytest.mark.parametrize("streams", [False, True])
def test_a_403_from_openrouter_does_not_mean_the_key(network, picked, streams):
    """OpenRouter answers it for a text it blocked too: the run asks again, and neither it nor its record blames the key."""
    def blocked() -> Exception:
        answer = httpx.Response(403, request=httpx.Request("POST", "https://openrouter.test"))
        return openai.PermissionDeniedError("no", response=answer, body=None)

    fake = network(dict(embedding=[embedding(query_vector())]), dict(
        finder=[Answer(status=403)], fill=[blocked() for _ in range(12)], stream=[blocked() for _ in range(3)]))
    assert "API key" not in error_of(streams, "openrouter")
    assert len(fake.openrouter.of("fill") + fake.openrouter.of("stream")) > 3
    assert refused("matrix finder", 403, "OpenRouter") == "matrix finder refused: HTTP 403. OpenRouter refused the request."


# ------------------------------------------------------------------------------------------------
# A model a person picks on OpenRouter
# ------------------------------------------------------------------------------------------------


@pytest.mark.parametrize("streams", [False, True])
def test_a_model_picked_on_openrouter_gets_the_prompt_psnc_gets(network, picked, streams):
    answers = dict(fills=[chat(ANSWER)] * 2, stream=[streamed(ANSWER)]) if streams else dict(fills=[chat(ANSWER)] * 3)
    asked = network(happy(**answers))
    (stream if streams else run)("psnc")
    fake = network(dict(embedding=[embedding(query_vector())]), openrouter_answers(stream=streams))
    _, log = (stream if streams else run)("openrouter")
    assert fake.psnc.kinds() == ["embedding"]  # PSNC only chooses the examples, as for its own models
    assert Counter(fake.openrouter.kinds()) == Counter(["finder", "fill", "fill", "stream" if streams else "fill", "label"])
    assert log.served() == Served("openrouter", PICKED_MODEL)
    for kind in {"finder", "fill", "stream" if streams else "fill"}:
        for theirs, ours in zip(asked.psnc.of(kind), fake.openrouter.of(kind), strict=True):
            assert ours.body["model"] == PICKED_MODEL
            for part in ("messages", "temperature", "top_p", "max_tokens"):
                assert ours.body[part] == theirs.body[part], (kind, part)


@pytest.mark.parametrize("streams", [False, True])
def test_the_older_prompt_is_the_way_back_for_a_model_picked_on_openrouter_too(network, picked, monkeypatch, streams):
    """With ``USE_MEASURED_CONFIGURATION=0`` every model gets the older prompt, once, and nothing is asked of PSNC."""
    monkeypatch.setattr(settings, "use_measured_configuration", False)
    kind = "stream" if streams else "label"  # what the fake calls a request with the older body
    fake = network(None, {kind: [chunks(ANSWER) if streams else completion(ANSWER)]})
    _, log = (stream if streams else run)("openrouter")
    assert fake.psnc.requests == [] and fake.openrouter.kinds() == [kind]
    assert fake.openrouter.requests[0].body["messages"] == [{"role": "user", "content": legacy_prompt(DEFINITION)}]
    assert by_fields(log.calls(), "purpose", "status") == [("decomposition", "ok")] and log.choices() is None


@pytest.mark.parametrize("streams", [False, True])
@pytest.mark.parametrize("provider, name", [("psnc", "PSNC"), ("openrouter", "OpenRouter")])
def test_with_the_older_prompt_a_refused_key_is_named_too(network, picked, monkeypatch, provider, name, streams):
    monkeypatch.setattr(settings, "use_measured_configuration", False)
    refusal = Answer(status=401) if provider == "psnc" else openrouter_refuses()
    asked = dict(label=[refusal], stream=[refusal] if streams else [])  # a second plain request would find no answer
    network(asked) if provider == "psnc" else network(None, asked)
    assert error_of(streams, provider) == f"The API key for {name} doesn't work: {name} refused it (HTTP 401)."


@pytest.mark.parametrize("streams", [False, True])
def test_disable_thinking_false_leaves_a_picked_openrouter_model_its_reasoning(network, picked, streams):
    """The page always switches reasoning off; a client of the API may not. The fallback never reasons, as PSNC's
    answers don't."""
    unreadable, readable = completion(UNREADABLE), completion(ANSWER)  # so the later tries are asked too
    answers = (dict(stream=[chunks(UNREADABLE), RuntimeError("down")], fill=[unreadable, unreadable, readable])
               if streams else dict(fill=[unreadable] * 3 + [readable]))
    fake = network(dict(embedding=[embedding(query_vector())]), dict(finder=[finder_says(41)], label=[LABELLED], **answers))
    (stream if streams else run)("openrouter", disable_thinking=False)
    answers = fake.openrouter.of("fill") + fake.openrouter.of("stream")
    assert len(answers) == (5 if streams else 4) and not any("extra_body" in answer.body for answer in answers)

    fake = network(psnc_answers_none(stream=streams), openrouter_answers(stream=streams))
    (stream if streams else run)("psnc", disable_thinking=False)
    answers = fake.openrouter.of("fill") + fake.openrouter.of("stream")
    assert [answer.body["extra_body"] for answer in answers] == [NO_REASONING] * 3


# ------------------------------------------------------------------------------------------------
# A run that does not
# ------------------------------------------------------------------------------------------------


def test_only_a_run_of_the_best_pipeline_on_psnc_has_a_fallback(fallback_on, monkeypatch):
    on_psnc = pipeline.Route("psnc", MODEL)
    fallback = pipeline.fallback_route(on_psnc)
    assert fallback == pipeline.Route("openrouter", FALLBACK_MODEL, fallback=True)
    assert pipeline.fallback_route(fallback) is None
    assert pipeline.fallback_route(pipeline.Route("openrouter", PICKED_MODEL)) is None  # the user's choice
    with monkeypatch.context() as change:  # also when both providers call their model the same
        change.setattr(settings, "psnc_model_name", PICKED_MODEL)
        assert pipeline.fallback_route(pipeline.Route("openrouter", PICKED_MODEL)) is None
    assert pipeline.fallback_route(pipeline.Route("psnc", OTHER_MODEL)) is None  # no other model stands in for it
    for name, value in (("fallback_model_name", " "), ("openrouter_api_key", None), ("use_measured_configuration", False)):
        with monkeypatch.context() as change:
            change.setattr(settings, name, value)
            assert pipeline.fallback_route(on_psnc) is None, name


@pytest.mark.parametrize("change", ["the quality gate's run", "no OpenRouter key", "no fallback model"])
def test_without_a_fallback_a_run_psnc_answers_none_of_fails_as_before(network, monkeypatch, change):
    if change == "no OpenRouter key":
        monkeypatch.setattr(settings, "openrouter_api_key", None)
    elif change == "no fallback model":
        monkeypatch.setattr(settings, "fallback_model_name", "")
    fake = network(dict(embedding=[embedding(query_vector())], finder=[finder_says(41)], fill=[Answer(status=503)] * 12))
    with pytest.raises(RuntimeError):
        run(fallback=change != "the quality gate's run")
    assert fake.psnc.kinds() == ["embedding", "finder"] + ["fill"] * 12  # three side by side, then nine one by one
    assert fake.openrouter.requests == []


def test_another_psnc_model_has_no_fallback(network, monkeypatch):
    """No other model stands in for the one a user chose: a run on another PSNC model fails as before, and while PSNC
    is paused it fails at once, naming the pause."""
    monkeypatch.setattr(settings, "psnc_model_names_raw", f"{MODEL},{OTHER_MODEL}")
    fake = network(dict(embedding=[embedding(query_vector())], finder=[finder_says(41)], fill=[Answer(status=503)] * 12))
    with pytest.raises(RuntimeError):
        run(model_name=OTHER_MODEL)
    pause_psnc()
    with pytest.raises(provider_health.PsncPaused):
        run(model_name=OTHER_MODEL)
    events = [json.loads(line) for line in pipeline.stream_pipeline_events(DEFINITION, model_name=OTHER_MODEL)]
    assert events[-1]["type"] == "error" and "PSNC is paused" in events[-1]["detail"]
    assert len(fake.psnc.requests) == 14 and fake.openrouter.requests == []


def test_a_request_the_service_refuses_goes_nowhere_even_while_psnc_is_paused(network):
    fake = network()
    pause_psnc()
    for provider, model, definition in (("nobody", None, DEFINITION), ("psnc", "nobody", DEFINITION),
                                        ("psnc", None, "   ")):
        with pytest.raises(ValueError):
            pipeline.run_pipeline(definition, model_provider=provider, model_name=model)
        events = [json.loads(line) for line in
                  pipeline.stream_pipeline_events(definition, model_provider=provider, model_name=model)]
        assert [event["type"] for event in events] == ["error"], (provider, model, definition)
    assert fake.psnc.requests == [] and fake.openrouter.requests == []


def test_the_quality_gate_measures_psnc_alone(network, monkeypatch):
    """The gate's runs never go to the fallback, and its process never pauses PSNC (``quality_gate_container``):
    requests that could not reach PSNC are retried as before the breaker, so its results compare with earlier runs."""
    refused = requests.ConnectionError("refused")
    fake = network(dict(embedding=[refused], finder=[refused], fill=[refused] * 12), openrouter_answers())
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps([{"variable_id": "v1", "definition": DEFINITION}])))
    out = io.StringIO()
    container.main("1", out=out)
    _, line = [json.loads(text) for text in out.getvalue().splitlines()]
    assert (line["ok"], line["provider_failed"]) == (False, True)
    assert fake.psnc.kinds() == ["embedding", "finder"] + ["fill"] * 12 and fake.openrouter.requests == []
    assert not provider_health.PSNC.paused()


# ------------------------------------------------------------------------------------------------
# What Gatus is told (services.monitor, test_monitor.py)
# ------------------------------------------------------------------------------------------------

FELL_BACK = (monitor.PSNC_ANSWERS, False,
             f"PSNC gave no usable answer for a run on {MODEL}, so it went on with {FALLBACK_MODEL} on OpenRouter.")
FAILED = (monitor.RUNS_FINISH, False,
          f"A run failed on {FALLBACK_MODEL} on OpenRouter, the fallback, so its user got an error.")
PSNC_ANSWERED = (monitor.PSNC_ANSWERS, True, None)
FINISHED = (monitor.RUNS_FINISH, True, None)
DOWN = RuntimeError("upstream down")


def test_a_run_psnc_answers_passes_both_run_checks(network, monkeypatch):
    network(happy(fills=[chat(ANSWER)] * 3))
    gatus = monitor_support.install(monkeypatch)  # after the network, which would take its requests
    run()
    assert gatus.pushed() == [PSNC_ANSWERED, FINISHED]


def test_a_stream_psnc_answers_passes_them_too(network, monkeypatch):
    network(happy(fills=[chat(ANSWER)] * 2, stream=[streamed(ANSWER)]))
    gatus = monitor_support.install(monkeypatch)
    stream()
    assert gatus.pushed() == [PSNC_ANSWERED, FINISHED]


def test_a_run_psnc_answered_unusably_fails_the_psnc_check_and_finishes_on_the_fallback(network, monkeypatch):
    network(psnc_answers_none(), openrouter_answers())
    gatus = monitor_support.install(monkeypatch)
    run()
    assert gatus.pushed() == [FELL_BACK, FINISHED]  # the models, never what the run was about


def test_a_stream_psnc_answered_unusably_does_so_too(network, monkeypatch):
    network(psnc_answers_none(stream=True), openrouter_answers(stream=True))
    gatus = monitor_support.install(monkeypatch)
    stream()
    assert gatus.pushed() == [FELL_BACK, FINISHED]


def test_a_run_whose_psnc_cannot_be_reached_logs_the_outage_and_pushes_only_that_it_finished(network, monkeypatch,
                                                                                           caplog):
    """Gatus's own PSNC check sees the outage and posts it; the backend's log says when it began."""
    hang = requests.ReadTimeout(HANG)
    network(dict(embedding=[hang], finder=[hang], fill=[hang]), openrouter_answers())
    gatus = monitor_support.install(monkeypatch)
    with caplog.at_level(logging.WARNING, logger="app.pipeline"):
        run()
    assert gatus.pushed() == [FINISHED]
    [outage] = [record.getMessage() for record in caplog.records if record.name == "app.pipeline"]
    assert outage.startswith("PSNC can't be reached since ")
    assert outage.endswith(f"({provider_health.HANDSHAKE_TIMED_OUT}); it is paused {provider_health.PAUSE_S:g} s at a "
                           f"time, and runs on {MODEL} go to {FALLBACK_MODEL} on OpenRouter meanwhile.")


def test_the_quality_gate_tells_gatus_nothing(network, monkeypatch):
    """The gate's runs measure the service and are not its traffic, so not even one PSNC answers is pushed."""
    network(happy(fills=[chat(ANSWER)] * 3))
    gatus = monitor_support.install(monkeypatch)
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps([{"variable_id": "v1", "definition": DEFINITION}])))
    out = io.StringIO()
    container.main("1", out=out)
    assert json.loads(out.getvalue().splitlines()[-1])["ok"] is True
    assert gatus.pushed() == []


def test_runs_while_psnc_is_paused_push_only_that_they_finished(network, monkeypatch):
    network(None, openrouter_answers())
    gatus = monitor_support.install(monkeypatch)
    pause_psnc()
    run(model_provider=None)
    network(None, openrouter_answers(stream=True))
    monitor_support.install(monkeypatch, gatus=gatus)
    stream()
    assert gatus.pushed() == [FINISHED, FINISHED]


def test_a_run_that_fails_on_the_fallback_fails_the_runs_check(network, monkeypatch):
    network(psnc_answers_none(), dict(finder=[finder_says(41)], fill=[DOWN] * 3))
    gatus = monitor_support.install(monkeypatch)
    with pytest.raises(RuntimeError):
        run()
    assert gatus.pushed() == [FELL_BACK, FAILED]


def test_a_stream_that_fails_on_the_fallback_does_so_too(network, monkeypatch):
    network(psnc_answers_none(stream=True), dict(finder=[finder_says(41)], fill=[DOWN] * 2, stream=[DOWN]))
    gatus = monitor_support.install(monkeypatch)
    events, _ = stream()
    assert events[-1] == {"type": "error", "detail": OPENROUTER_DOWN}
    assert gatus.pushed() == [FELL_BACK, FAILED]


def test_a_run_that_fails_on_the_fallback_while_psnc_is_paused_fails_the_runs_check_alone(network, monkeypatch):
    network(None, dict(finder=[finder_says(41)], fill=[DOWN] * 3))
    gatus = monitor_support.install(monkeypatch)
    pause_psnc()
    with pytest.raises(RuntimeError):
        run(model_provider=None)
    assert gatus.pushed() == [FAILED]


def test_runs_that_have_no_fallback_push_nothing_when_they_fail(network, monkeypatch):
    """A run on another PSNC model, and one without a fallback, fail as before: PSNC answered, so it is no outage."""
    monkeypatch.setattr(settings, "psnc_model_names_raw", f"{MODEL},{OTHER_MODEL}")
    network(dict(embedding=[embedding(query_vector())], finder=[finder_says(41)], fill=[Answer(status=503)] * 12))
    gatus = monitor_support.install(monkeypatch)
    with pytest.raises(RuntimeError):
        run(model_name=OTHER_MODEL)
    monkeypatch.setattr(settings, "fallback_model_name", "")
    network(dict(embedding=[embedding(query_vector())], finder=[finder_says(41)], fill=[Answer(status=503)] * 12))
    monitor_support.install(monkeypatch, gatus=gatus)
    with pytest.raises(RuntimeError):
        run()
    assert gatus.pushed() == []


def test_a_run_psnc_answers_on_a_model_without_a_fallback_passes_only_the_runs_check(network, monkeypatch):
    """The PSNC check counts the runs that could go to the fallback, as its failures do."""
    monkeypatch.setattr(settings, "psnc_model_names_raw", f"{MODEL},{OTHER_MODEL}")
    network(happy(fills=[chat(ANSWER)] * 3))
    gatus = monitor_support.install(monkeypatch)
    run(model_name=OTHER_MODEL)
    assert gatus.pushed() == [FINISHED]


# ------------------------------------------------------------------------------------------------
# The record
# ------------------------------------------------------------------------------------------------


class RecordedFallbackTests(RecordTestCase):
    """The decompose routes with the real pipeline: the record, the audit log and the admin page name the model that
    answered, the fallback's when a run on PSNC went there."""

    def setUp(self) -> None:
        super().setUp()
        for name, value in {**MEASURED_SETTINGS, **FALLBACK_SETTINGS}.items():
            self.replace(settings, name, value)
        self.replace(pipeline, "ThreadPoolExecutor", SerialPool)
        pipeline.warmup_assets()
        self.sessions, self.clients = session_places(), client_places()
        self.login()

    def replace(self, target: Any, name: str, value: Any) -> None:
        patcher = patch.object(target, name, value)
        patcher.start()
        self.addCleanup(patcher.stop)

    def network(self, psnc: Dict[str, Any], openrouter: Dict[str, Any]) -> Network:
        fake = Network(Psnc(**psnc), OpenRouter(**openrouter))
        for module in self.sessions:
            self.replace(module, "get_http_session", lambda: fake)
        for module in self.clients:
            self.replace(module, "get_openai_client", lambda: fake.openrouter)
        return fake

    def decompose(self, route: str) -> Any:
        response = self.client.post(route, json={"definition": DEFINITION, "model_provider": "psnc", "client": CLIENT})
        self.assertEqual(response.status_code, 200, response.text)
        return response

    def assert_recorded_as_the_fallbacks(self) -> None:
        [run_row] = self.rows("SELECT provider, model, prompt_setup FROM record_runs")
        self.assertEqual(dict(run_row), {"provider": "openrouter", "model": FALLBACK_MODEL,
                                         "prompt_setup": pipeline.MEASURED_SETUP})
        [event] = self.rows("SELECT metadata FROM audit_events WHERE action IN ('decompose', 'decompose.stream')")
        metadata = json.loads(event["metadata"])
        self.assertEqual((metadata["model_provider"], metadata["served_provider"], metadata["served_model"]),
                         ("psnc", "openrouter", FALLBACK_MODEL))
        self.assertEqual(self.store.stats()["model_usage_30d"], {f"openrouter / {FALLBACK_MODEL}": 1})

    def test_a_run_records_the_model_that_answered(self):
        self.network(psnc_answers_none(), openrouter_answers())
        body = self.decompose("/api/decompose").json()
        self.assertEqual((body["model_provider"], body["model_name"]), ("openrouter", FALLBACK_MODEL))
        self.assert_recorded_as_the_fallbacks()

    def test_a_streamed_run_does_too(self):
        self.network(psnc_answers_none(stream=True), openrouter_answers(stream=True))
        response = self.decompose("/api/decompose/stream")
        events = [json.loads(line) for line in response.text.splitlines() if line.strip()]
        self.assertEqual(events[-1]["data"]["model_name"], FALLBACK_MODEL)
        self.assert_recorded_as_the_fallbacks()

    def test_a_model_the_service_does_not_offer_is_refused_while_psnc_is_paused(self):
        """Refused before any model runs, and not counted under a daily limit: the paused path must not serve it."""
        fake = self.network({}, openrouter_answers())
        pause_psnc()
        body = {"definition": DEFINITION, "model_provider": "psnc", "model_name": "nobody", "client": CLIENT}
        response = self.client.post("/api/decompose", json=body)
        self.assertEqual(response.status_code, 400, response.text)
        streamed_response = self.client.post("/api/decompose/stream", json=body)
        events = [json.loads(line) for line in streamed_response.text.splitlines() if line.strip()]
        self.assertEqual([event["type"] for event in events], ["error"])
        self.assertTrue(events[0]["detail"].startswith("Unsupported model 'nobody'."), events[0]["detail"])
        self.assertEqual((fake.psnc.requests, fake.openrouter.requests), ([], []))
        self.assertEqual(self.rows("SELECT item_id FROM record_runs"), [])
