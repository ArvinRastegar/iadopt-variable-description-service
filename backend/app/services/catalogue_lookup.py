"""Whether a variable is already in the I-ADOPT catalogue (issue 7): the same definition, else the similar ones.

The I-ADOPT catalogue (``github.com/mabablue/catalogue``) mirrors one query of the nanopub network every 30 minutes:
the current variables the I-ADOPT LLM Service published. This module runs that query itself, in its latest version
(:data:`CATALOGUE_QUERY`), as the catalogue's export does, and reads each variable it lists from the registry once: a
nanopublication never changes. A variable's text is its ``skos:definition``, else its ``rdfs:comment``.

- A definition names a variable that already exists only when the two texts are the same but for case, spaces and
  punctuation (:func:`match_key`). The lab's test of 2026-12-01 (``EXISTING_VARIABLE_TEST_20261201.md`` in the lab's
  repository) found that a similarity score cannot tell the same variable from a close but different one, so no
  score ever says that a variable exists.
- Otherwise up to three variables whose similarity reaches :data:`CUTOFF` are listed for the person to judge, the
  most similar first, and when none reaches it, the closest one alone, as an example of a published variable.
  The similarity is the cosine of PSNC's ``Qwen3-Embedding-0.6B`` vectors: the definition embedded
  as :mod:`.example_retrieval` embeds one, the catalogue's texts in batches, each once, kept in memory while the
  service runs.
- When PSNC gives no vectors, or is held back (``provider_health``: after requests that could not reach it, or while
  Gatus's check of it fails), OpenRouter's :data:`FALLBACK_EMBEDDING_MODEL` gives them instead, while runs may fall
  back to OpenRouter too (:func:`fallback_on`); PSNC is not asked while it is held back. That model's similarities are
  on another scale, so it has its own cutoff and its own vectors, and the two are never compared.
- When no provider gives vectors, the same-definition check still answers and the answer says why nothing similar is
  listed. When the network cannot list the catalogue, the last list is used and the answer says so; with no list
  yet, the lookup raises the network's problem. An empty list, or one that leaves out much of the last one, counts
  as such a problem and is logged; the shorter one is believed when the network gives it a second time. Variables
  listed but not read are named as missing.
"""

from __future__ import annotations

import logging
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple, Union

import requests
from rdflib import Literal, URIRef
from rdflib.namespace import RDFS, SKOS

from ..clients.http import get_http_session
from ..clients.openai_client import OPENROUTER_BASE_URL, openrouter_chat_headers
from ..clients.psnc_client import psnc_chat_headers
from ..core.config import settings
from ..core.provider_keys import without_keys
from . import nanopub_network, provider_health
from .example_retrieval import DIMENSIONS, EMBEDDING_MODEL, EMBEDDING_TIMEOUT_S, _unit, _vector_problem, embeddings_url
from .nanopub_network import NetworkProblem, PublishedVariable
from .psnc_failures import refused, request_failure, status_hint

logger = logging.getLogger(__name__)

CATALOGUE_QUERY = "https://w3id.org/np/RAtgmu16tM9HfgVvPk_C3cXLjDe1J9mbtBGHhDJYOQdQE"
"""The query of the I-ADOPT space's "I-ADOPT LLM Service Variables" view, which the catalogue's export runs in its
latest version (``LIST_QUERY_NP`` in the catalogue's ``scripts/export_nanopubs.py``)."""

NEAREST = 3
"""The most similar variables a lookup lists. In the lab's test (2026-12-01, provisional) the right variable of each
of 206 reworded definitions came 1st 202 times, 2nd twice and 3rd twice, never lower; the page shows them all on a tab
of their own."""

CUTOFF = 0.70
"""The least similarity at which a variable is listed as similar. On the lab's stored scores of
2026-12-01 (provisional; these vectors, the definition alone), 203 of 206 reworded definitions (98.5%) reach their own
variable at 0.70, and 140 of 146 variants with one part changed (95.9%) the variable they came from; for 42% of the
questions some other variable reaches it too. Pairs just below it are loosely related (naphthalene's solubility and
its melting point, 0.67), pairs above it are relatives (air temperature at 2 m and at 1.7 m, 0.78)."""

FALLBACK_EMBEDDING_MODEL = "qwen/qwen3-embedding-8b"
"""The embedding model OpenRouter is asked for when PSNC gives no vectors. OpenRouter offers
no Qwen3-Embedding-0.6B; this one answers with 4,096 numbers."""

FALLBACK_CUTOFF = 0.75
"""The least similarity at which a variable is listed as similar on :data:`FALLBACK_EMBEDDING_MODEL`'s scale: the
highest step of 0.01 at which 203 of the lab's 206 reworded definitions still reach their own variable, as at
:data:`CUTOFF` (a run of the lab's 464 texts, 2026-12-12). There 135 of 146 variants (92.5%) reach the one they came
from, and for 23% of the questions another variable reaches it too."""

OPENROUTER_EMBEDDINGS_URL = f"{OPENROUTER_BASE_URL}/embeddings"

LIST_SECONDS = 5 * 60.0
"""How long the catalogue's list is used before the network is asked again."""

RETRY_SECONDS = 60.0
"""How long the network is not asked again after it could not list the catalogue, or gave a list with variables
missing: the list before it (or the incomplete one) is used meanwhile, or, with none, the problem is raised again."""

MAX_SHRINK = 0.2
MAX_REMOVE_ANYWAY = 5
"""An answer that leaves out more than :data:`MAX_SHRINK` of the variables listed before, and more than
:data:`MAX_REMOVE_ANYWAY` of them, is not believed the first time, nor is an empty one ever: a query instance that is
still loading can answer with part of the list. The same shorter list a second time is believed: that many variables
were retracted or replaced. The catalogue's export refuses the same answers (``scripts/export_nanopubs.py``)."""

EMPTY = "The nanopublication network listed no variables for the I-ADOPT catalogue; it may still be loading."
SHRUNK = (
    "The nanopublication network left out {gone} of the {before} variables of the I-ADOPT catalogue it listed "
    "before; it may still be loading."
)
UNREAD = (
    "The nanopublication network didn't give {failed} of the {listed} variables of the I-ADOPT catalogue, so they "
    "weren't compared."
)

BATCH = 100
"""Most texts in one embedding request for the catalogue, as the lab sent them."""

BATCH_TIMEOUT_S = 30
"""How long one embedding request for up to :data:`BATCH` catalogue texts may take."""

READERS = 4
"""Nanopublications read from the registry at the same time."""

WHAT = "list the I-ADOPT catalogue"
"""What this module asks the network, for its messages."""

NOT_LISTED = "The similar variables couldn't be listed."

_NEAR_DIGITS = frozenset(".,:/+-\u2212\u2013")
_ALWAYS = frozenset("<>\u2264\u2265\u00b1%")
_DASHES = frozenset("\u2212\u2013")


def match_key(text: str) -> str:
    """The text as two definitions are compared: case, spaces and punctuation ignored, but not what carries a value.

    Kept are letters and digits; ``<``, ``>``, ``≤``, ``≥``, ``±`` and ``%`` wherever they are; and ``.``, ``,``,
    ``:``, ``/``, ``+``, ``-``, a minus sign or an en dash next to a digit (spaces aside), the last two as ``-``. So
    "kg m-2" and "kg m2", "> 20 °C" and "< 20 °C", or "1.5 m" and "15 m" stay apart. A full stop at the very end only
    ends the sentence, after a digit too ("mass of PM10."). But for that it is the lab's
    ``digit_safe_key`` (``iadopt-lab/few-shot-selection/guided/existing_variable_test.py``).

    Args:
        text: A definition.

    Returns:
        The key; two definitions are the same when their keys are equal and not empty.
    """
    chars = [ch for ch in unicodedata.normalize("NFKC", text).casefold() if not ch.isspace()]
    if chars and chars[-1] == ".":
        chars.pop()
    kept = []
    for i, ch in enumerate(chars):
        near = (i > 0 and chars[i - 1].isdigit()) or (i + 1 < len(chars) and chars[i + 1].isdigit())
        if ch.isalnum() or ch in _ALWAYS or (ch in _NEAR_DIGITS and near):
            kept.append("-" if ch in _DASHES else ch)
    return "".join(kept)


@dataclass(frozen=True)
class CatalogueVariable:
    """One variable of the catalogue, as a lookup compares it."""

    nanopub_uri: str
    variable_uri: str
    label: Optional[str]
    text: str
    """Its ``skos:definition``, else its ``rdfs:comment``."""
    text_field: str
    """``skos:definition`` or ``rdfs:comment``."""
    key: str
    """:func:`match_key` of the text."""

    def as_answer(self) -> Dict[str, Any]:
        """The variable as a lookup's answer shows it."""
        return {
            "nanopub_uri": self.nanopub_uri,
            "variable_uri": self.variable_uri,
            "label": self.label,
            "text": self.text,
            "text_field": self.text_field,
        }


@dataclass(frozen=True)
class Listing:
    """The catalogue as the network listed it."""

    variables: Tuple[CatalogueVariable, ...]
    """In the query's order."""
    listed: Tuple[str, ...]
    """Every nanopublication the query listed, read or not, in its order."""
    listed_at: str
    """When the network listed them (ISO-8601 UTC)."""
    unread: int
    """Listed, but not read from the registry or without a text."""
    query: str
    """The version of :data:`CATALOGUE_QUERY` that listed them."""


@dataclass(frozen=True)
class Embedder:
    """Where a lookup's vectors come from: PSNC, or OpenRouter on the fallback."""

    source: str
    """``psnc`` or ``openrouter``: a problem's ``source`` in the answer, and what the vectors are kept by."""
    name: str
    """The provider as the messages name it."""
    model: str
    dimensions: int
    cutoff: float
    """The least similarity at which a variable is listed as similar, on this model's scale."""


PSNC = Embedder("psnc", "PSNC", EMBEDDING_MODEL, DIMENSIONS, CUTOFF)
OPENROUTER = Embedder("openrouter", "OpenRouter", FALLBACK_EMBEDDING_MODEL, 4096, FALLBACK_CUTOFF)


class NoVectors(Exception):
    """A provider gave no vectors to compare: why, for the person."""

    def __init__(self, reason: str, hint: str, source: str = "psnc") -> None:
        """Say why.

        Args:
            reason: ``not_configured``, ``timeout``, ``unreachable``, ``refused`` or ``bad_answer``.
            hint: Sentences for the person.
            source: The provider asked last, ``psnc`` or ``openrouter``.
        """
        super().__init__(hint)
        self.reason = reason
        self.source = source
        self.message = f"{NOT_LISTED} {hint}"

    def as_answer(self) -> Dict[str, str]:
        """The problem as a lookup's answer shows it."""
        return {"source": self.source, "reason": self.reason, "message": self.message}


_list_lock = threading.Lock()
"""Held while the catalogue is listed, so two lookups never list it at the same time."""
_embed_lock = threading.Lock()
"""Held while the catalogue's texts are embedded, so no text is sent twice."""
_listing: Optional[Listing] = None
_fresh_until = 0.0
"""Until when :data:`_listing` is used without asking the network again."""
_problem: Optional[NetworkProblem] = None
"""What is wrong with :data:`_listing`: it is the list from before the network failed, or it misses variables."""
_failed: Optional[NetworkProblem] = None
_failed_until = 0.0
"""With no list yet: the network's last problem, raised again until then without asking."""
_doubted: Optional[Set[str]] = None
"""What the network listed last when that left out too much to be believed (:data:`MAX_SHRINK`)."""
_read: Dict[str, Optional[CatalogueVariable]] = {}
"""Every nanopublication read, by URI; ``None`` for one without a variable that has a text."""
_vectors: Dict[Tuple[str, str], Tuple[float, ...]] = {}
"""The unit vector of each variable's text, by provider (:attr:`Embedder.source`) and nanopublication URI."""
_api_urls: Dict[str, str] = {}
"""Where the query service runs each version of the catalogue's query, by its URI."""


def clear_cache() -> None:
    """Forget the list, the variables read and their vectors (for tests)."""
    global _listing, _fresh_until, _problem, _failed, _failed_until, _doubted
    with _list_lock, _embed_lock:
        _listing, _fresh_until, _problem, _failed, _failed_until, _doubted = None, 0.0, None, None, 0.0, None
        _read.clear()
        _vectors.clear()
        _api_urls.clear()


# --- the catalogue -------------------------------------------------------------------------------------------- #


def variable_of(published: PublishedVariable) -> Optional[CatalogueVariable]:
    """The variable a nanopublication introduces, with its text; ``None`` when it has none."""
    if not published.variable_uri:
        return None
    subject = URIRef(published.variable_uri)
    for predicate, field in ((SKOS.definition, "skos:definition"), (RDFS.comment, "rdfs:comment")):
        texts = sorted(
            str(value).strip()
            for value in published.assertion.objects(subject, predicate)
            if isinstance(value, Literal) and str(value).strip()
        )
        if texts:
            return CatalogueVariable(
                nanopub_uri=published.nanopub_uri,
                variable_uri=published.variable_uri,
                label=published.label,
                text=texts[0],
                text_field=field,
                key=match_key(texts[0]),
            )
    return None


def _read_one(uri: str) -> Union[Optional[CatalogueVariable], NetworkProblem]:
    """Read one listed nanopublication; a problem is returned, not raised, so the others are still read."""
    try:
        return variable_of(nanopub_network.read_variable(uri))
    except NetworkProblem as problem:
        return problem


def _list_now(before: Optional[Listing]) -> Tuple[Listing, Optional[NetworkProblem]]:
    """Run the catalogue's query in its latest version and read every variable not read before.

    Args:
        before: The list in use, to compare the answer with.

    Returns:
        The list, and the problem when some variables were listed but not given by the registry: they are left out.

    Raises:
        NetworkProblem: When the query service or the registry cannot answer, also when no listed variable can be
            read; and, as a ``bad_answer`` of the query service's, when the answer lists no variable, or leaves out
            much of the list ``before`` (:data:`MAX_SHRINK`) and is not the same as the last such answer.
    """
    global _doubted
    state = nanopub_network.chain_states([CATALOGUE_QUERY])[CATALOGUE_QUERY]
    query = state.head or CATALOGUE_QUERY  # retracted or forked: the one named, as the catalogue's export does
    url = _api_urls.get(query)
    if url is None:
        url = nanopub_network.query_api_url(nanopub_network.read_nanopub(query))
        _api_urls[query] = url
    rows = nanopub_network.api_rows(url, what=WHAT)
    uris = [uri for uri in dict.fromkeys(row.get("np", "").strip() for row in rows) if nanopub_network.NANOPUB_URI.match(uri)]
    if not uris:
        logger.warning("Catalogue lookup: the new list isn't used: %s", EMPTY)
        raise NetworkProblem("query", "bad_answer", EMPTY)
    if before is not None:
        gone = len(set(before.listed) - set(uris))
        if gone > max(MAX_REMOVE_ANYWAY, MAX_SHRINK * len(before.listed)) and set(uris) != _doubted:
            _doubted = set(uris)
            shrunk = SHRUNK.format(gone=gone, before=len(before.listed))
            logger.warning("Catalogue lookup: the new list isn't used: %s", shrunk)
            raise NetworkProblem("query", "bad_answer", shrunk)
    _doubted = None
    missing = [uri for uri in uris if uri not in _read]
    problems: List[NetworkProblem] = []
    if missing:
        with ThreadPoolExecutor(max_workers=READERS) as pool:
            for uri, outcome in zip(missing, pool.map(_read_one, missing)):
                if isinstance(outcome, NetworkProblem):
                    problems.append(outcome)
                else:
                    _read[uri] = outcome
    variables = tuple(variable for variable in (_read.get(uri) for uri in uris) if variable is not None)
    if problems and not variables:
        raise problems[0]
    listed_at = datetime.now(timezone.utc).isoformat()
    listing = Listing(
        variables=variables, listed=tuple(uris), listed_at=listed_at, unread=len(uris) - len(variables), query=query
    )
    if not problems:
        return listing, None
    first = problems[0]
    return listing, NetworkProblem(first.service, first.reason, UNREAD.format(failed=len(problems), listed=len(uris)))


def current_listing() -> Tuple[Listing, Optional[NetworkProblem]]:
    """The catalogue: listed again once the last list is older than :data:`LIST_SECONDS`.

    When the network cannot list it, or lists it with variables missing, the network is asked again only after
    :data:`RETRY_SECONDS`; the list before is used meanwhile, or the incomplete one.

    Returns:
        The list, and what is wrong with it: the network's problem when it is the list from before, or which
        variables it misses.

    Raises:
        NetworkProblem: When the network cannot list the catalogue and there is no list from before.
    """
    global _listing, _fresh_until, _problem, _failed, _failed_until
    with _list_lock:
        now = time.monotonic()
        if _listing is not None and now < _fresh_until:
            return _listing, _problem
        if _listing is None and _failed is not None and now < _failed_until:
            raise NetworkProblem(_failed.service, _failed.reason, _failed.message)
        try:
            listing, missing = _list_now(_listing)
        except NetworkProblem as problem:
            if _listing is None:
                _failed, _failed_until = problem, time.monotonic() + RETRY_SECONDS
                raise
            _problem, _fresh_until = problem, time.monotonic() + RETRY_SECONDS
            return _listing, problem
        _listing, _problem, _failed = listing, missing, None
        _fresh_until = time.monotonic() + (RETRY_SECONDS if missing else LIST_SECONDS)
        return listing, missing


# --- the vectors ---------------------------------------------------------------------------------------------- #


def fallback_on() -> bool:
    """Whether a lookup may ask OpenRouter for vectors.

    It may while runs may fall back to OpenRouter (``pipeline.fallback_route``): with ``FALLBACK_MODEL_NAME`` and
    ``OPENROUTER_API_KEY`` set.
    """
    return bool(settings.fallback_model_name.strip() and settings.openrouter_api_key)


def _headers(embedder: Embedder) -> Dict[str, str]:
    """The provider's headers.

    Raises:
        NoVectors: When no usable key is configured.
    """
    try:
        return psnc_chat_headers() if embedder is PSNC else openrouter_chat_headers()
    except RuntimeError as error:
        logger.warning("Catalogue lookup: embedding request to %s not sent: %s", embedder.name, without_keys(error))
        key = settings.psnc_api_key if embedder is PSNC else settings.openrouter_api_key
        why = f"The API key for {embedder.name} doesn't work." if key else f"{embedder.name} isn't set up on this service."
        raise NoVectors("not_configured", why, embedder.source) from None


def _post(embedder: Embedder, texts: Sequence[str], timeout: float) -> requests.Response:
    """Send one embedding request: to PSNC past its breaker (``provider_health``), or to OpenRouter.

    Args:
        embedder: The provider to ask.
        texts: The texts, as plain text.
        timeout: How long the request may take, in seconds.

    Raises:
        NoVectors: When no usable key is configured, PSNC is held back, no answer comes, or it is not a 200.
    """
    headers = _headers(embedder)
    body = {"model": embedder.model, "input": list(texts)}
    limit = provider_health.timeout(timeout)
    try:
        if embedder is PSNC:
            response = provider_health.post(get_http_session(), embeddings_url(), headers=headers, json=body, timeout=limit)
        else:
            response = get_http_session().post(OPENROUTER_EMBEDDINGS_URL, headers=headers, json=body, timeout=limit)
    except Exception as error:  # every failure is named; the lookup goes on without the nearest
        connect = isinstance(error, requests.ConnectTimeout)
        seconds = provider_health.CONNECT_TIMEOUT_S if connect else timeout
        slow = f"{embedder.name}'s embedding model did not answer in time."
        logger.warning("Catalogue lookup: %s", without_keys(request_failure(
            "embedding request", error, seconds, slow, embedder.name)))
        if isinstance(error, requests.Timeout) and not connect:
            raise NoVectors("timeout", f"{embedder.name}'s embedding model didn't answer in time.", embedder.source) from None
        raise NoVectors("unreachable", f"This service couldn't reach {embedder.name}.", embedder.source) from None
    if response.status_code != 200:
        logger.warning("Catalogue lookup: %s", refused("embedding request", response.status_code, embedder.name))
        raise NoVectors("refused", status_hint(response.status_code, embedder.name), embedder.source)
    return response


def _batch_vectors(embedder: Embedder, response: requests.Response, count: int) -> List[List[float]]:
    """The vectors of an answer for ``count`` texts, in the texts' order.

    Args:
        embedder: The provider that answered.
        response: Its answer.
        count: How many texts were sent.

    Raises:
        NoVectors: When the answer does not hold one usable vector per text.
    """
    unusable = f"{embedder.name}'s answer wasn't in the expected form."
    try:
        data = response.json().get("data")
    except Exception:  # not JSON, or not an object
        data = None
    items = data if isinstance(data, list) else []
    if len(items) != count or not all(isinstance(item, dict) for item in items):
        logger.warning("Catalogue lookup: %s's embedding answer holds %s vectors for %s texts.",
                       embedder.name, len(items), count)
        raise NoVectors("bad_answer", unusable, embedder.source)
    indices = [item.get("index") for item in items]
    if sorted(index for index in indices if type(index) is int) == list(range(count)):
        items = sorted(items, key=lambda item: item["index"])
    vectors = []
    for item in items:
        vector = item.get("embedding")
        problem = _vector_problem(vector, embedder.dimensions) if isinstance(vector, list) else ("is missing", "")
        if problem is not None:
            logger.warning("Catalogue lookup: an embedding vector from %s %s.", embedder.name, problem[0])
            raise NoVectors("bad_answer", unusable, embedder.source)
        vectors.append([float(x) for x in vector])
    return vectors


def embed_definition(definition: str, embedder: Embedder = PSNC) -> List[float]:
    """The definition's vector, asked for as :func:`.example_retrieval.retrieve_examples` asks PSNC for one.

    The request is ``{"model": <the provider's model>, "input": [definition]}``, plain text, with a timeout of 5
    seconds and no retry. Without a usable key, an answer, a 200 or one vector to use, :class:`NoVectors` says why.
    """
    return _batch_vectors(embedder, _post(embedder, [definition], EMBEDDING_TIMEOUT_S), 1)[0]


def embed_catalogue(variables: Sequence[CatalogueVariable], embedder: Embedder = PSNC) -> None:
    """Embed the texts of the variables that have no vector from this provider yet, :data:`BATCH` per request.

    A request that brings no vectors to use raises its :class:`NoVectors`; the vectors of the requests before it are
    kept.
    """
    with _embed_lock:
        missing = [variable for variable in variables if (embedder.source, variable.nanopub_uri) not in _vectors]
        for start in range(0, len(missing), BATCH):
            chunk = missing[start:start + BATCH]
            response = _post(embedder, [variable.text for variable in chunk], BATCH_TIMEOUT_S)
            for variable, vector in zip(chunk, _batch_vectors(embedder, response, len(chunk))):
                _vectors[(embedder.source, variable.nanopub_uri)] = tuple(_unit(vector))


def _embed_with(embedder: Embedder, definition: str, variables: Sequence[CatalogueVariable]) -> List[float]:
    """The definition's vector from one provider, once the catalogue's vectors from it are there too."""
    vector = embed_definition(definition, embedder)
    embed_catalogue(variables, embedder)
    return vector


def embed(definition: str, variables: Sequence[CatalogueVariable]) -> Tuple[Embedder, List[float]]:
    """The definition's vector, and the provider whose vectors of the catalogue it is compared with.

    PSNC gives them, unless it is held back (``provider_health``) while the fallback is on (:func:`fallback_on`): then,
    and when PSNC gives none, OpenRouter does. Without the fallback only PSNC is asked, past its breaker as before, so
    nothing goes out while it is held back.

    Raises:
        NoVectors: Why no provider gave vectors; after OpenRouter, its problem, with PSNC's before it.
    """
    fallback = fallback_on()
    psnc_said = "PSNC is unavailable."
    if not (fallback and provider_health.PSNC.paused()):
        try:
            return PSNC, _embed_with(PSNC, definition, variables)
        except NoVectors as problem:
            if not fallback:
                raise
            psnc_said = str(problem)
    logger.info("Catalogue lookup: %s Asking OpenRouter's %s.", psnc_said, FALLBACK_EMBEDDING_MODEL)
    try:
        return OPENROUTER, _embed_with(OPENROUTER, definition, variables)
    except NoVectors as problem:
        raise NoVectors(problem.reason, f"{psnc_said} {problem}", OPENROUTER.source) from None


def nearest(vector: Sequence[float], variables: Sequence[CatalogueVariable],
            embedder: Embedder = PSNC) -> Tuple[List[Dict[str, Any]], bool]:
    """The variables to list for a vector: up to :data:`NEAREST` similar ones, else the closest as an example.

    Similar are those whose similarity reaches the provider's cutoff (:attr:`Embedder.cutoff`), the most similar
    first; when none reaches it, the closest one is listed alone. The similarity is the cosine, the dot product of the
    two unit vectors, rounded to 9 places as :func:`.example_retrieval.choose_examples` rounds it; equal ones go by
    nanopublication URI.

    Args:
        vector: The definition's vector.
        variables: The variables to rank; those without a vector from the provider are left out.
        embedder: The provider that gave the vector.

    Returns:
        The variables, each as :meth:`CatalogueVariable.as_answer` gives it, with its ``similarity``, and whether
        they reach the cutoff; ``([], False)`` when no variable has a vector.
    """
    direction = _unit(vector)
    scored = [
        (round(sum(a * b for a, b in zip(direction, _vectors[(embedder.source, variable.nanopub_uri)])), 9), variable)
        for variable in variables
        if (embedder.source, variable.nanopub_uri) in _vectors
    ]
    scored.sort(key=lambda pair: (-pair[0], pair[1].nanopub_uri))
    similar = [pair for pair in scored if pair[0] >= embedder.cutoff][:NEAREST]
    return [{**variable.as_answer(), "similarity": score} for score, variable in similar or scored[:1]], bool(similar)


# --- the lookup ----------------------------------------------------------------------------------------------- #


def lookup(definition: str) -> Dict[str, Any]:
    """Say whether a definition's variable is in the catalogue, or which variables come nearest.

    Args:
        definition: The definition as the person typed it; it is stripped.

    Returns:
        ``exact``: the variables whose text is the same (:func:`match_key`), most recent first. ``nearest``: when
        there is none, up to :data:`NEAREST` whose similarity reaches the cutoff, the most similar first, else the
        closest alone, each with its ``similarity``; empty when no provider gave vectors (:func:`embed`), and
        ``nearest_problem`` then says why. ``similar``: whether those in ``nearest`` reach the cutoff. ``catalogue``: how many variables were compared,
        when the network listed them, how many it listed that could not be read, and the query's version.
        ``catalogue_problem``: what is wrong with that list, when something is: the network's problem when it is
        the list from before, or which variables it misses. A catalogue the network cannot list, with no list from
        before, raises the :class:`NetworkProblem` of the request.
    """
    definition = definition.strip()
    listing, problem = current_listing()
    key = match_key(definition)
    exact = [variable for variable in listing.variables if key and variable.key == key]
    near: List[Dict[str, Any]] = []
    similar = False
    near_problem: Optional[Dict[str, str]] = None
    if not exact and listing.variables:
        try:
            embedder, vector = embed(definition, listing.variables)
        except NoVectors as no_vectors:
            near_problem = no_vectors.as_answer()
        else:
            near, similar = nearest(vector, listing.variables, embedder)
    return {
        "exact": [variable.as_answer() for variable in exact],
        "nearest": near,
        "similar": similar,
        "nearest_problem": near_problem,
        "catalogue": {
            "variables": len(listing.variables),
            "listed_at": listing.listed_at,
            "unread": listing.unread,
            "query": listing.query,
        },
        "catalogue_problem": (
            {"service": problem.service, "reason": problem.reason, "message": problem.message} if problem else None
        ),
    }
