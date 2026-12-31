"""The nanopub network, read: which version of a published variable is current, and whether it was retracted.

The network has the final say on what is published. This service keeps only who owns a variable and the
history of the work; it never stores a status of its own.

Status comes from the Knowledge Pixels query service's ``meta`` repository (``NANOPUB_QUERY_URL``, by default the
router that redirects to an instance that is up), with the pattern of its ``get-latest-version-of-np`` query, which
Nanodash and the I-ADOPT catalogue use: a newer version or a retraction counts only when it was signed with the same
key as the nanopublication it replaces. Nanopublications themselves are read from the registry the service publishes
to (``NANOPUB_PUBLISH_SERVER``), and the library checks their signature and trusty URI on loading.

Failing to reach the network raises :class:`NetworkProblem`. Routes answer it with :func:`network_http_error`: a 502
or 504 whose ``detail`` names ``nanopub_network`` as its source, so a page can tell the network's problems apart
from this service's own errors.
"""

from __future__ import annotations

import re
import threading
import time
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, Iterator, List, Optional, Sequence, Tuple

import requests
from fastapi import HTTPException
from nanopub import Nanopub
from rdflib import BNode, Dataset, Graph, Literal, URIRef
from rdflib.namespace import DCTERMS, PROV, RDF, RDFS, SKOS
from rdflib.term import Node

from ..clients.http import get_http_session
from ..core.config import settings
from ..core.text import name_key, normalize_text
from .rdf_ttl import shown_label

NANOPUB_URI = re.compile(r"^https://w3id\.org/np/(RA[A-Za-z0-9_-]{43})$")
"""A nanopublication's canonical URI, with its artifact code."""

DATED_VARIABLE = re.compile(r"^https://w3id\.org/iadopt/variable/[0-9]{8}T[0-9]{6}-[0-9]{2}$")
"""A variable IRI named with a date and time, as variables published before IRIs took their first nanopublication's
artifact code are."""

QUERY_TIMEOUT_SECONDS = 8.0
"""How long one request to the query service may take."""

FETCH_TIMEOUT_SECONDS = 10.0
"""How long reading one nanopublication from the registry may take."""

SEND_TIMEOUT_SECONDS = 30.0
"""How long the registry may take to accept a nanopublication before the service stops waiting and looks for it."""

STILL_SENDING = (
    "This is still being sent from an earlier try. Wait a minute, then look in your Publications before you try again."
)

CACHE_SECONDS = 60.0
"""How long an answer about a nanopublication is reused before the network is asked again."""

NOT_KNOWN_CACHE_SECONDS = 10.0
"""How long the answer that the network does not know a nanopublication is reused: one on its way should show soon
after the network has it, and a page asks again every 15 s while one waits."""

WAITING_SECONDS = 15 * 60
"""How long after this service published a nanopublication the network may still not know it before it counts as
missing rather than on its way. The indexing delay has not been measured; this is a generous guess."""

BATCH = 25
"""Most nanopublications asked about in one request, which keeps the request's URL short."""

IADOPT_VARIABLE = URIRef("https://w3id.org/iadopt/ont/Variable")
IADOPT_VARIABLE_SET = URIRef("https://w3id.org/iadopt/ont/VariableSet")
NPX_INTRODUCES = URIRef("http://purl.org/nanopub/x/introduces")

STATE_QUERY = """prefix npa: <http://purl.org/nanopub/admin/>
prefix npx: <http://purl.org/nanopub/x/>
prefix dct: <http://purl.org/dc/terms/>
select ?np ?pubkey ?latest ?date where {
  values ?np { %s }
  graph npa:graph { ?np npa:hasValidSignatureForPublicKey ?pubkey . }
  optional {
    graph npa:graph {
      ?latest npa:hasValidSignatureForPublicKey ?pubkey .
      filter not exists { ?invalidator npx:invalidates ?latest ; npa:hasValidSignatureForPublicKey ?pubkey . }
      ?latest dct:created ?date .
    }
    graph npa:networkGraph { ?latest npx:supersedes* ?np . }
  }
}"""
"""For each nanopublication: a row when the network knows it, with the key that signed it and each current version of
its chain, if any (every version of a chain has that key)."""

CHAIN_QUERY = """prefix npa: <http://purl.org/nanopub/admin/>
prefix npx: <http://purl.org/nanopub/x/>
select ?head ?member where {
  values ?head { %s }
  graph npa:networkGraph { ?head npx:supersedes* ?member . }
}"""
"""Every nanopublication a current version replaced, directly or not, and the version itself."""

NEWEST_QUERY = """prefix npa: <http://purl.org/nanopub/admin/>
prefix npx: <http://purl.org/nanopub/x/>
prefix dct: <http://purl.org/dc/terms/>
select ?later ?date where {
  graph npa:graph {
    <%s> npa:hasValidSignatureForPublicKey ?pubkey .
    ?later npa:hasValidSignatureForPublicKey ?pubkey ; dct:created ?date .
  }
  graph npa:networkGraph { ?later npx:supersedes* <%s> . }
} order by desc(?date) limit 1"""
"""The newest version along a chain from a nanopublication, signed with its key, current or not: once a variable
was retracted there is no current version, and a copy starts from the version that was retracted."""

KEY_VARIABLES_QUERY = """prefix npa: <http://purl.org/nanopub/admin/>
prefix npx: <http://purl.org/nanopub/x/>
prefix dct: <http://purl.org/dc/terms/>
select ?np ?date where {
  graph npa:graph {
    ?np npa:hasValidSignatureForPublicKey %s ;
        npx:hasNanopubType <https://w3id.org/iadopt/ont/Variable> ;
        dct:created ?date .
    filter not exists { ?invalidator npx:invalidates ?np ; npa:hasValidSignatureForPublicKey %s . }
  }
} order by ?date"""
"""The current I-ADOPT variable nanopublications that one key signed. The type is the query service's own reading of
the assertion; ``npx:introduces`` is no guide, as it sits in another graph depending on the IRI it names."""

VARIABLE_SETS_QUERY = """prefix npa: <http://purl.org/nanopub/admin/>
prefix npx: <http://purl.org/nanopub/x/>
prefix np: <http://www.nanopub.org/nschema#>
prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>
prefix iop: <https://w3id.org/iadopt/ont/>
prefix fip: <https://w3id.org/fair/fip/terms/>
select ?np ?set ?label ?description ?declared_by where {
  graph npa:graph {
    ?np npa:hasValidSignatureForPublicKey %s ;
        npx:hasNanopubType iop:VariableSet ;
        np:hasAssertion ?assertion .
    filter not exists { ?invalidator npx:invalidates ?np ; npa:hasValidSignatureForPublicKey %s . }
  }
  graph ?assertion {
    ?set a iop:VariableSet ; rdfs:label ?label .
    optional { ?set rdfs:comment ?description . }
    optional { ?set fip:declared-by ?declared_by . }
  }
}"""
"""The current variable sets that one key signed, each with its name and description. It needs the query service's
``full`` repository, which also holds what the nanopublications say. Where the text of a set stands is the query
service's own statement in ``npa:graph``: anywhere else, any nanopublication can claim it."""

COMMUNITIES_QUERY = """prefix npa: <http://purl.org/nanopub/admin/>
prefix npx: <http://purl.org/nanopub/x/>
prefix np: <http://www.nanopub.org/nschema#>
prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>
prefix dct: <http://purl.org/dc/terms/>
prefix fip: <https://w3id.org/fair/fip/terms/>
select ?community ?label ?date where {
  graph npa:graph {
    ?np npa:hasValidSignatureForPublicKey ?pubkey ;
        npx:hasNanopubType fip:FAIR-Implementation-Community ;
        np:hasAssertion ?assertion .
    optional { ?np dct:created ?date . }
    filter not exists { ?invalidator npx:invalidates ?np ; npa:hasValidSignatureForPublicKey ?pubkey . }
  }
  graph ?assertion { ?community a fip:FAIR-Implementation-Community ; rdfs:label ?label . }
} order by ?date"""
"""The FAIR Implementation Communities anybody published, oldest first: a later nanopublication may rename one."""

INTRODUCING_QUERY = """prefix npa: <http://purl.org/nanopub/admin/>
prefix npx: <http://purl.org/nanopub/x/>
prefix dct: <http://purl.org/dc/terms/>
select ?np ?date where {
  graph npa:graph { ?np npx:introduces <%s> . optional { ?np dct:created ?date . } }
} order by desc(?date)"""
"""Every nanopublication that introduces a variable IRI named with a date and time, newest first: each version of the
variable introduces it. For such an IRI the query service keeps ``npx:introduces`` in ``npa:graph``; an artifact-code
IRI needs no lookup, as it ends in its first nanopublication's code."""


class NetworkProblem(Exception):
    """The nanopub network could not answer: what failed, why, and what a person reads about it."""

    def __init__(self, service: str, reason: str, message: str) -> None:
        """Describe the problem.

        Args:
            service: ``query`` (the query service) or ``registry`` (reading or publishing a nanopublication).
            reason: ``unreachable``, ``timeout``, ``rejected`` (the registry refused a nanopublication),
                ``not_found`` (the registry does not have the nanopublication asked for) or ``bad_answer`` (an answer
                this service cannot read).
            message: A sentence for the person, saying nothing was lost when that is so.
        """
        super().__init__(message)
        self.service = service
        self.reason = reason
        self.message = message


class NetworkHTTPException(HTTPException):
    """The HTTP answer for a network problem: 504 for a timeout, 502 otherwise, with a marked ``detail``."""

    def __init__(self, problem: NetworkProblem) -> None:
        """Answer for this problem.

        Args:
            problem: What the network could not do.
        """
        super().__init__(
            status_code=504 if problem.reason == "timeout" else 502,
            detail={
                "message": problem.message,
                "source": "nanopub_network",
                "service": problem.service,
                "reason": problem.reason,
            },
        )


def failure(error: Exception, *, what: str) -> Tuple[str, str]:
    """Say why talking to the network failed, as a :class:`NetworkProblem`'s reason and message.

    Args:
        error: What ``requests`` (or the nanopub library on top of it) raised.
        what: What this service tried to do, as in "check the current versions", for the message.

    Returns:
        ``(reason, message)``: ``timeout``, ``rejected`` (a 4xx answer) or ``unreachable``.
    """
    if isinstance(error, requests.Timeout):
        return "timeout", f"The nanopublication network took too long to {what}."
    if isinstance(error, requests.HTTPError) and error.response is not None and 400 <= error.response.status_code < 500:
        return "rejected", f"The nanopublication network refused to {what} (HTTP {error.response.status_code})."
    return "unreachable", f"The nanopublication network isn't answering, so this service couldn't {what}."


@dataclass(frozen=True)
class ChainState:
    """What the network says about one nanopublication and the versions after it."""

    known: bool
    """Whether the query service knows the nanopublication at all."""
    heads: Tuple[str, ...]
    """The current versions of its chain, newest first: one normally, none once retracted, two or more when forked."""
    public_key: Optional[str] = None
    """The key that signed it, and so every version of its chain, when the network knows it."""

    @property
    def status(self) -> str:
        """``current``, ``retracted``, ``forked`` or ``not_indexed``."""
        if not self.known:
            return "not_indexed"
        if not self.heads:
            return "retracted"
        return "current" if len(self.heads) == 1 else "forked"

    @property
    def head(self) -> Optional[str]:
        """The one current version, if there is exactly one."""
        return self.heads[0] if len(self.heads) == 1 else None


def classify(
    state: Optional[ChainState],
    *,
    recorded: Sequence[str],
    published_at: Optional[str],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Say what a published variable's status is, from the network's answer about its latest recorded publication.

    Args:
        state: What the network said about the latest nanopublication this service recorded for the variable, or
            ``None`` when the network could not be asked.
        recorded: Every nanopublication this service recorded for the variable.
        published_at: When this service published the latest of them (ISO-8601), for telling a nanopublication on
            its way from one the network lost.
        now: The current time (for tests).

    Returns:
        ``{"status", "head", "heads", "updated_elsewhere"}`` as :class:`app.schemas.NetworkStatus` describes them.
    """
    if state is None:
        return {"status": "unknown", "head": None, "heads": [], "updated_elsewhere": False}
    if state.status == "not_indexed":
        waiting = False
        if published_at:
            try:
                published = datetime.fromisoformat(published_at)
                if published.tzinfo is None:
                    published = published.replace(tzinfo=timezone.utc)
                waiting = ((now or datetime.now(timezone.utc)) - published).total_seconds() < WAITING_SECONDS
            except ValueError:
                waiting = False
        return {"status": "waiting" if waiting else "missing", "head": None, "heads": [], "updated_elsewhere": False}
    if state.status == "retracted":
        return {"status": "retracted", "head": None, "heads": [], "updated_elsewhere": False}
    if state.status == "forked":
        return {"status": "forked", "head": None, "heads": list(state.heads), "updated_elsewhere": False}
    head = state.head
    return {"status": "current", "head": head, "heads": [], "updated_elsewhere": head not in set(recorded)}


_cache: Dict[str, Tuple[float, ChainState]] = {}
_cache_lock = threading.Lock()

_new_sets: Dict[str, Tuple[float, Dict[str, Any]]] = {}
"""The variable sets this process published, by nanopublication, each with the time until which it is listed whatever
the network says."""


def forget(uris: Iterable[Optional[str]]) -> None:
    """Drop what is cached about these nanopublications, after this service published or retracted on them."""
    with _cache_lock:
        for uri in uris:
            if uri:
                _cache.pop(uri, None)
                _new_sets.pop(uri, None)


def clear_cache() -> None:
    """Drop everything cached (for tests)."""
    with _cache_lock:
        _cache.clear()
        _new_sets.clear()


def _meta_url() -> str:
    return settings.nanopub_query_url.rstrip("/") + "/repo/meta"


def _iri_list(uris: Sequence[str]) -> str:
    for uri in uris:
        if not NANOPUB_URI.match(uri):
            raise ValueError(f"Not a nanopublication URI: {uri!r}")
    return " ".join(f"<{uri}>" for uri in uris)


def _full_url() -> str:
    """The query service's ``full`` repository, which also holds what the nanopublications say."""
    return settings.nanopub_query_url.rstrip("/") + "/repo/full"


def _select(query: str, *, what: str) -> List[Dict[str, str]]:
    """Run a SELECT query on the query service's meta repository and return its rows; problems are :func:`_rows`'s."""
    return _rows(_meta_url(), {"query": query}, what=what)


def _rows(url: str, params: Optional[Dict[str, str]], *, what: str) -> List[Dict[str, str]]:
    """Ask the query service for SPARQL JSON results and return their rows as plain strings.

    Raises:
        NetworkProblem: If the query service cannot be reached, times out, or gives an answer that is not
            SPARQL JSON results.
    """
    try:
        response = get_http_session().get(
            url,
            params=params,
            headers={"Accept": "application/sparql-results+json"},
            timeout=QUERY_TIMEOUT_SECONDS,
        )
        response.raise_for_status()
    except requests.RequestException as error:
        reason, message = failure(error, what=what)
        # The query service refusing this service's query is not something the person can fix: it did not answer.
        if reason == "rejected":
            reason, message = "bad_answer", f"The nanopublication network could not {what}."
        raise NetworkProblem("query", reason, message) from error
    try:
        bindings = response.json()["results"]["bindings"]
        return [{name: str(value["value"]) for name, value in row.items()} for row in bindings]
    except (ValueError, KeyError, TypeError) as error:
        raise NetworkProblem("query", "bad_answer", f"The nanopublication network gave an answer this service cannot read, so it couldn't {what}.") from error


def chain_states(uris: Sequence[str], *, fresh: bool = False) -> Dict[str, ChainState]:
    """Ask the network about nanopublications: whether it knows each, and the current versions of its chain.

    Args:
        uris: Canonical nanopublication URIs (``https://w3id.org/np/RA…``).
        fresh: Ask again even when a recent answer is cached, as before publishing on a chain.

    Returns:
        A state for every URI asked about. When the network cannot be asked, the :class:`NetworkProblem` of the
        request propagates and nothing is cached. A URI that is not a canonical nanopublication URI cannot be on the
        network: it is not known, and nobody is asked about it.
    """
    wanted = list(dict.fromkeys(uris))
    now = time.monotonic()
    states: Dict[str, ChainState] = {uri: ChainState(known=False, heads=()) for uri in wanted if not NANOPUB_URI.match(uri)}
    wanted = [uri for uri in wanted if uri not in states]
    if not fresh:
        with _cache_lock:
            for uri in wanted:
                cached = _cache.get(uri)
                if cached and cached[0] > now:
                    states[uri] = cached[1]
    missing = [uri for uri in wanted if uri not in states]
    for start in range(0, len(missing), BATCH):
        batch = missing[start:start + BATCH]
        rows = _select(STATE_QUERY % _iri_list(batch), what="check the current versions")
        found: Dict[str, List[Tuple[str, str]]] = {}
        keys: Dict[str, str] = {}
        for row in rows:
            heads = found.setdefault(row["np"], [])
            if row.get("pubkey"):
                keys[row["np"]] = row["pubkey"].strip()
            if row.get("latest"):
                heads.append((row.get("date", ""), row["latest"]))
        answered = time.monotonic()
        with _cache_lock:
            _prune(answered)
            for uri in batch:
                if uri in found:
                    ordered = sorted(set(found[uri]), reverse=True)
                    heads_found = tuple(dict.fromkeys(head for _, head in ordered))
                    state = ChainState(known=True, heads=heads_found, public_key=keys.get(uri))
                else:
                    state = ChainState(known=False, heads=())
                states[uri] = state
                _cache[uri] = (answered + (CACHE_SECONDS if state.known else NOT_KNOWN_CACHE_SECONDS), state)
    return states


CACHE_LIMIT = 5_000
"""Most answers kept; past it, the expired ones go, and then the oldest."""


def _prune(now: float) -> None:
    """Keep the cache small: drop expired answers, and the ones that expire soonest past :data:`CACHE_LIMIT`.

    Called with the cache's lock held.
    """
    if len(_cache) < CACHE_LIMIT:
        return
    for uri in [uri for uri, (expires, _) in _cache.items() if expires <= now]:
        del _cache[uri]
    if len(_cache) >= CACHE_LIMIT:
        for uri, _ in sorted(_cache.items(), key=lambda item: item[1][0])[: len(_cache) - CACHE_LIMIT // 2]:
            del _cache[uri]


def chain_members(heads: Sequence[str]) -> Dict[str, List[str]]:
    """Return, for each current version, itself and every nanopublication it replaced along ``npx:supersedes``.

    A network that cannot be asked raises the :class:`NetworkProblem` of the request.
    """
    members: Dict[str, List[str]] = {head: [head] for head in heads}
    asked = [head for head in heads if NANOPUB_URI.match(head)]
    for start in range(0, len(asked), BATCH):
        batch = asked[start:start + BATCH]
        for row in _select(CHAIN_QUERY % _iri_list(batch), what="look up earlier versions"):
            listed = members.setdefault(row["head"], [row["head"]])
            if row["member"] not in listed:
                listed.append(row["member"])
    return members


def newest_version(uri: str) -> str:
    """The newest version along the chain from a nanopublication, current or not; itself when it has none.

    A network that cannot be asked raises the :class:`NetworkProblem` of the request.
    """
    if not NANOPUB_URI.match(uri):
        return uri
    rows = _select(NEWEST_QUERY % (uri, uri), what="look up the newest version")
    return rows[0]["later"] if rows and rows[0].get("later") else uri


def introducing_nanopub(variable_iri: str) -> Optional[str]:
    """A nanopublication of a variable named with a date and time, or ``None`` when the network knows none.

    A variable published twice from one draft has two chains: the newest nanopublication whose chain has a current
    version is chosen, else the newest of all. A network that cannot be asked raises the :class:`NetworkProblem` of the
    request.

    Raises:
        ValueError: If the IRI is not one named with a date and time.
    """
    if not DATED_VARIABLE.match(variable_iri):
        raise ValueError(f"Not a variable IRI named with a date and time: {variable_iri!r}")
    rows = _select(INTRODUCING_QUERY % variable_iri, what="look up the variable")
    found = list(dict.fromkeys(row["np"] for row in rows if NANOPUB_URI.match(row.get("np", ""))))
    if len(found) < 2:
        return found[0] if found else None
    states = chain_states(found)
    return next((uri for uri in found if states[uri].heads), found[0])


def current_nanopubs_signed_with(public_key: str) -> List[Tuple[str, str]]:
    """The current variable nanopublications one key signed, oldest first, with their dates.

    A network that cannot be asked raises the :class:`NetworkProblem` of the request.
    """
    key = Literal(public_key).n3()
    return [(row["np"], row.get("date", "")) for row in _select(KEY_VARIABLES_QUERY % (key, key), what="list this service's variables")]


def variable_sets(public_key: str) -> List[Dict[str, Any]]:
    """The current variable sets one key signed, by name, each as :class:`app.schemas.VariableSet` describes it.

    The network takes a while to show a new nanopublication, so a set this service just published
    (:func:`add_new_set`) is listed from memory meanwhile. A network that cannot be asked raises the
    :class:`NetworkProblem` of the request.
    """
    key = Literal(public_key).n3()
    rows = _rows(_full_url(), {"query": VARIABLE_SETS_QUERY % (key, key)}, what="list the variable sets")
    now = time.monotonic()
    sets: Dict[str, Dict[str, Any]] = {new["uri"]: new for until, new in list(_new_sets.values()) if until > now}
    for row in rows:
        sets[row["set"]] = {
            "uri": row["set"],
            "label": row["label"],
            "description": row.get("description", ""),
            "nanopub_url": row["np"],
            "declared_by": row.get("declared_by"),
        }
    return sorted(sets.values(), key=lambda listed: listed["label"].casefold())


def communities() -> List[Dict[str, str]]:
    """The published FAIR Implementation Communities by name, each as :class:`app.schemas.Community` describes it.

    A community described again keeps the newest name; communities that share a name are told apart by when they were
    published. A network that cannot be asked raises the :class:`NetworkProblem` of the request.
    """
    newest = {row["community"]: row for row in _rows(_full_url(), {"query": COMMUNITIES_QUERY}, what="list the communities")}
    names = {uri: normalize_text(row["label"]) for uri, row in newest.items()}
    shared = Counter(name_key(name) for name in names.values())
    for uri, name in names.items():
        if shared[name_key(name)] > 1:
            names[uri] = f"{name} (published {newest[uri].get('date', '')[:16].replace('T', ' ')})"
    return [{"uri": uri, "label": name} for uri, name in sorted(names.items(), key=lambda item: name_key(item[1])) if name]


def add_new_set(new: Dict[str, Any]) -> None:
    """List a variable set this service just published until the network shows it, for :data:`WAITING_SECONDS`."""
    _new_sets[new["nanopub_url"]] = (time.monotonic() + WAITING_SECONDS, new)


GRLC_QUERY = URIRef("https://w3id.org/kpxl/grlc/grlc-query")
"""The type of a query that a query nanopublication defines, which the query service's API runs by name."""


def query_api_url(nanopub: Nanopub) -> str:
    """Where the query service's API runs the one query a query nanopublication defines.

    The address is ``<NANOPUB_QUERY_URL>/api/<artifact code>/<query name>``, the query's name being the last part of
    its IRI, as Nanodash and the I-ADOPT catalogue's export call it.

    Raises:
        NetworkProblem: When the nanopublication defines no query or more than one.
    """
    queries = sorted({str(s) for s in nanopub.assertion.subjects(RDF.type, GRLC_QUERY) if isinstance(s, URIRef)})
    match = NANOPUB_URI.match(str(nanopub.metadata.np_uri))
    if not match:
        raise NetworkProblem("query", "bad_answer", "The nanopublication network gave a query nanopublication without a URI.")
    if len(queries) != 1:
        raise NetworkProblem(
            "query", "bad_answer",
            f"The nanopublication network gave a query nanopublication that defines {len(queries)} queries, not one.",
        )
    name = queries[0].rstrip("/").rsplit("/", 1)[-1]
    return f"{settings.nanopub_query_url.rstrip('/')}/api/{match.group(1)}/{name}"


def api_rows(url: str, *, what: str) -> List[Dict[str, str]]:
    """Run a query at the query service's API (:func:`query_api_url`) and return its rows as plain strings.

    A query service that cannot answer raises the :class:`NetworkProblem` of the request, as for :func:`chain_states`.
    """
    return _rows(url, None, what=what)


@dataclass(frozen=True)
class PublishedVariable:
    """One nanopublication read from the registry, with what a variable's page needs from it."""

    nanopub_uri: str
    public_key: str
    assertion: Graph
    """The assertion, with the nanopublication's own local IRIs turned back into blank nodes (:func:`unskolemized`)."""
    variable_uri: Optional[str]
    label: Optional[str]
    created: Optional[str]
    creator_orcid: Optional[str]
    """Who the assertion is attributed to (``prov:wasAttributedTo``), as an ``https://orcid.org/`` IRI when it is one."""

    def turtle(self) -> str:
        """The assertion as Turtle, the way the workspace opens a description."""
        return self.assertion.serialize(format="turtle")


def unskolemized(graph: Graph, nanopub_uri: str) -> Graph:
    """Return a copy of an assertion in which the nanopublication's local IRIs are blank nodes again.

    Signing names every blank node with an IRI inside the nanopublication (``https://w3id.org/np/RA…/_1``). Opened
    for a new version, they become blank nodes again, so the new nanopublication names them inside itself, as
    Nanodash does, and the core fingerprint compares them as the blank nodes they were.
    """
    prefixes = (nanopub_uri + "/", nanopub_uri + "#")
    nodes: Dict[URIRef, BNode] = {}

    def local(term: Node) -> Node:
        if isinstance(term, URIRef) and str(term).startswith(prefixes):
            return nodes.setdefault(term, BNode())
        return term

    copy = Graph()
    for prefix, namespace in graph.namespaces():
        if not str(namespace).startswith(prefixes) and str(namespace) != nanopub_uri:
            copy.bind(prefix, namespace, override=True, replace=True)
    for s, p, o in graph:
        copy.add((local(s), p, local(o)))
    return copy


def _registry_url(nanopub_uri: str) -> str:
    match = NANOPUB_URI.match(nanopub_uri)
    if not match:
        raise ValueError(f"Not a nanopublication URI: {nanopub_uri!r}")
    return settings.nanopub_publish_server.rstrip("/") + "/" + match.group(1) + ".trig"


def read_nanopub(nanopub_uri: str) -> Nanopub:
    """Read one nanopublication from the registry; the library checks its signature and trusty URI.

    A URI that is not canonical is a ``ValueError``.

    Raises:
        NetworkProblem: If the registry cannot be reached, times out, refuses, or sends something that is not a
            valid nanopublication.
    """
    url = _registry_url(nanopub_uri)
    try:
        response = get_http_session().get(url, headers={"Accept": "application/trig"}, timeout=FETCH_TIMEOUT_SECONDS)
        response.raise_for_status()
        dataset = Dataset()
        dataset.parse(data=response.text, format="trig")
        nanopub = Nanopub(rdf=dataset)
    except requests.RequestException as error:
        if isinstance(error, requests.HTTPError) and error.response is not None and error.response.status_code == 404:
            raise NetworkProblem("registry", "not_found", "The nanopublication network doesn't have this nanopublication (yet).") from error
        reason, message = failure(error, what="read the nanopublication")
        raise NetworkProblem("registry", reason, message) from error
    except Exception as error:  # a TriG that does not parse, or a nanopublication the library finds invalid
        raise NetworkProblem("registry", "bad_answer", f"The nanopublication network sent a nanopublication that is not valid: {error}") from error
    if str(nanopub.metadata.np_uri) != nanopub_uri:
        raise NetworkProblem("registry", "bad_answer", "The nanopublication network sent another nanopublication than the one asked for.")
    return nanopub


def send(nanopub: Nanopub) -> Tuple[str, str]:
    """Sign a nanopublication if need be, post it to the publish server and return ``(its IRI, the server)``.

    This stands in for the library's ``publish()``, which posts without a time limit: a registry that takes a
    nanopublication and then says nothing would hold the request until a proxy gives up, and the person, seeing an
    error, would send it again.
    """
    if not nanopub.source_uri:
        nanopub.sign()
    response = get_http_session().post(
        settings.nanopub_publish_server,
        data=nanopub.rdf.serialize(format="trig").encode("utf-8"),
        headers={"Content-Type": "application/trig"},
        timeout=SEND_TIMEOUT_SECONDS,
    )
    response.raise_for_status()
    return str(nanopub.source_uri), settings.nanopub_publish_server


_sending: set[str] = set()
_sending_lock = threading.Lock()


@contextmanager
def only_one_send(key: Optional[str], message: str = STILL_SENDING) -> Iterator[None]:
    """Refuse with 409 a second publication or retraction of one thing while the first still runs.

    A second press, as after a proxy gave up on the first, would otherwise send twice. The keys are held in memory:
    the service runs as one process.

    Args:
        key: What is published or retracted; ``None`` guards nothing.
        message: What the person reads about a refusal.

    Raises:
        HTTPException: With status 409 and reason ``in_progress`` while the first still runs.
    """
    if key is None:
        yield
        return
    with _sending_lock:
        if key in _sending:
            raise HTTPException(status_code=409, detail={"message": message, "reason": "in_progress"})
        _sending.add(key)
    try:
        yield
    finally:
        with _sending_lock:
            _sending.discard(key)


def arrived(nanopub_uri: Optional[str]) -> bool:
    """Whether the registry holds a signed nanopublication this service sent, though its answer was lost.

    A dropped connection or a time-out says nothing about the outcome; reading the nanopublication back does.
    """
    if not nanopub_uri or not NANOPUB_URI.match(nanopub_uri):
        return False
    try:
        read_nanopub(nanopub_uri)
    except NetworkProblem:
        return False
    return True


def read_variable(nanopub_uri: str) -> PublishedVariable:
    """Read a nanopublication and the variable it describes; problems are :func:`read_nanopub`'s."""
    nanopub = read_nanopub(nanopub_uri)
    assertion = unskolemized(nanopub.assertion, nanopub_uri)
    introduced = [str(o) for o in nanopub.pubinfo.objects(None, NPX_INTRODUCES) if isinstance(o, URIRef)]
    variables = [str(s) for s in assertion.subjects(RDF.type, IADOPT_VARIABLE) if isinstance(s, URIRef)]
    variable = next((uri for uri in introduced if uri in variables), None) or (variables[0] if len(variables) == 1 else None)
    created = next((str(o) for o in nanopub.pubinfo.objects(None, DCTERMS.created) if isinstance(o, Literal)), None)
    attributed = [str(o) for o in nanopub.provenance.objects(None, PROV.wasAttributedTo) if isinstance(o, URIRef)]
    creator = next((uri for uri in attributed if uri.startswith("https://orcid.org/")), None)
    return PublishedVariable(
        nanopub_uri=nanopub_uri,
        public_key=(nanopub.metadata.public_key or "").strip(),
        assertion=assertion,
        variable_uri=variable,
        label=shown_label(assertion, URIRef(variable), SKOS.prefLabel, RDFS.label) if variable else None,
        created=created,
        creator_orcid=creator,
    )


def service_public_key() -> str:
    """The public key this service signs with: the configured one, or else the signing profile's.

    Raises:
        RuntimeError: If signing is not configured.
    """
    from .nanopub_service import get_nanopub_profile, normalize_nanopub_key  # imported only when needed

    key = (normalize_nanopub_key(settings.nanopub_public_key) or "").strip()
    if not key:
        key = (get_nanopub_profile().public_key or "").strip()
    if not key:
        raise RuntimeError("The configured nanopub profile does not expose a public key.")
    return key
