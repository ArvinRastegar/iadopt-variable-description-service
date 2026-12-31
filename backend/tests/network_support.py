"""A fake nanopub network for every test: nothing reaches the real one.

``conftest.py`` puts a fresh :class:`FakeNetwork` in place of the HTTP session of ``app.services.nanopub_network``
before each test; :func:`current` returns it. Out of the box it knows no nanopublication, so a record that publishes
again counts as waiting for the network and replaces its latest publication, as before the network was asked.

A test that needs the network to say something tells it: :meth:`FakeNetwork.publish` (a signed nanopublication the
registry then serves and the query service knows), :meth:`FakeNetwork.retract`, :meth:`FakeNetwork.supersede`
(also for a fork), :meth:`FakeNetwork.know` (a nanopublication the query service knows without serving it), and
``down`` for an outage. It answers the queries of ``nanopub_network`` the way the real query service does: a
version counts as replaced or retracted only when the network knows the one that replaces or retracts it, and the
nanopublications that introduce a variable are those it knows whose pubinfo says ``npx:introduces``. A query
run at the query service's API (``/api/RA…/<name>``, as for the I-ADOPT catalogue) lists :attr:`FakeNetwork.catalogue`.
The variable sets are those that nanopublications it knows describe, each signed with the key the query names; the
communities that can declare one are :attr:`FakeNetwork.communities`.
"""

from __future__ import annotations

import json
import re
from typing import Dict, List, Optional, Set, Tuple

import requests
from nanopub import Nanopub
from nanopub.namespaces import NPX
from rdflib import URIRef
from rdflib.namespace import RDF, RDFS

IRI = re.compile(r"<(https://w3id\.org/np/RA[A-Za-z0-9_-]{43})>")
DEFAULT_DATE = "2026-11-29T00:00:00.000Z"
VARIABLE_SET = URIRef("https://w3id.org/iadopt/ont/VariableSet")
DECLARED_BY = URIRef("https://w3id.org/fair/fip/terms/declared-by")

_current: Optional["FakeNetwork"] = None


def current() -> "FakeNetwork":
    """The fake network of the running test."""
    assert _current is not None, "conftest.py installs the fake network before each test"
    return _current


def install() -> "FakeNetwork":
    """Make a new fake network the current one (``conftest.py`` does this before each test)."""
    global _current
    _current = FakeNetwork()
    return _current


def _response(url: str, status: int, body: str, content_type: str) -> requests.Response:
    response = requests.Response()
    response.status_code = status
    response.reason = {200: "OK", 404: "Not Found", 500: "Internal Server Error"}.get(status, "Error")
    response._content = body.encode("utf-8")
    response.headers["Content-Type"] = content_type
    response.url = url
    return response


class FakeNetwork:
    """The query service and the registry, as a test sets them up."""

    def __init__(self) -> None:
        self.indexed: Set[str] = set()
        self.retracted: Set[str] = set()
        self.successors: Dict[str, List[str]] = {}
        self.dates: Dict[str, str] = {}
        self.keys: Dict[str, str] = {}
        """The key that signed a nanopublication, as the query service reports it (``?pubkey``)."""
        self.trig: Dict[str, str] = {}
        self.introduced: Dict[str, List[str]] = {}
        """The nanopublications whose pubinfo introduces an IRI, by that IRI."""
        self.variables: List[str] = []
        """What the query for the service's current variables lists, in order."""
        self.catalogue: List[str] = []
        """What a query run at the query service's API lists (the I-ADOPT catalogue's), in order."""
        self.sets: Dict[str, Dict[str, str]] = {}
        """The variable set a nanopublication describes, as the query for them lists it, by nanopublication."""
        self.communities: List[Dict[str, str]] = []
        """What the query for the published FAIR Implementation Communities lists, in order."""
        self.down: Optional[str] = None
        """``query``, ``registry`` or ``both``: that part answers nothing (a connection error)."""
        self.timeout: Optional[str] = None
        """``query`` or ``registry``: that part times out."""
        self.requests: List[str] = []

    # ---------------------------------------------------------------- set up

    def know(self, uri: str, date: str = DEFAULT_DATE) -> None:
        """The query service knows this nanopublication."""
        self.indexed.add(uri)
        self.dates.setdefault(uri, date)

    def publish(self, nanopub: Nanopub, *, indexed: bool = True, date: str = DEFAULT_DATE) -> str:
        """The registry serves this signed nanopublication; the query service knows it unless ``indexed`` is false.

        A ``npx:supersedes`` in its pubinfo makes it the next version of the one it names.
        """
        uri = str(nanopub.source_uri)
        self.trig[uri] = nanopub.rdf.serialize(format="trig")
        self.dates[uri] = date
        if nanopub.metadata.public_key:
            self.keys[uri] = nanopub.metadata.public_key.strip()
        if indexed:
            self.indexed.add(uri)
        for replaced in nanopub.pubinfo.objects(None, NPX.supersedes):
            self.supersede(str(replaced), uri)
        for introduced in nanopub.pubinfo.objects(None, NPX.introduces):
            self.introduced.setdefault(str(introduced), []).append(uri)
        for described in nanopub.assertion.subjects(RDF.type, VARIABLE_SET):
            label, comment = (str(nanopub.assertion.value(described, text)) for text in (RDFS.label, RDFS.comment))
            self.sets[uri] = {"np": uri, "set": str(described), "label": label, "description": comment,
                              "declared_by": str(nanopub.assertion.value(described, DECLARED_BY))}
        return uri

    def supersede(self, old: str, new: str) -> None:
        """``new`` is a version after ``old``; two for the same ``old`` make a fork."""
        listed = self.successors.setdefault(old, [])
        if new not in listed:
            listed.append(new)

    def retract(self, uri: str) -> None:
        """A retraction the network knows invalidates this nanopublication."""
        self.retracted.add(uri)

    # ---------------------------------------------------------------- answers

    def _invalidated(self, uri: str) -> bool:
        return uri in self.retracted or any(s in self.indexed for s in self.successors.get(uri, []))

    def _reachable(self, uri: str) -> List[str]:
        seen: List[str] = []
        todo = [uri]
        while todo:
            node = todo.pop(0)
            if node in seen:
                continue
            seen.append(node)
            todo.extend(self.successors.get(node, []))
        return seen

    def heads(self, uri: str) -> List[str]:
        """The current versions of a nanopublication's chain, as the real query has them."""
        return [n for n in self._reachable(uri) if n in self.indexed and not self._invalidated(n)]

    def _members(self, head: str) -> List[str]:
        predecessors: Dict[str, List[str]] = {}
        for old, news in self.successors.items():
            for new in news:
                predecessors.setdefault(new, []).append(old)
        seen: List[str] = []
        todo = [head]
        while todo:
            node = todo.pop(0)
            if node in seen:
                continue
            seen.append(node)
            todo.extend(predecessors.get(node, []))
        return seen

    def _sparql(self, query: str) -> List[Dict[str, str]]:
        named = IRI.findall(query.split("where", 1)[-1].split("}", 1)[0]) if "values" in query else []
        rows: List[Dict[str, str]] = []
        if "values ?np" in query:
            for uri in named:
                if uri not in self.indexed:
                    continue
                key = {"pubkey": self.keys[uri]} if uri in self.keys else {}
                heads = self.heads(uri)
                if not heads:
                    rows.append({"np": uri, **key})
                for head in heads:
                    rows.append({"np": uri, **key, "latest": head, "date": self.dates.get(head, DEFAULT_DATE)})
        elif "values ?head" in query:
            for head in named:
                rows.extend({"head": head, "member": member} for member in self._members(head))
        elif "npx:introduces" in query:
            [iri] = re.findall(r"npx:introduces <([^>]+)>", query)
            found = [n for n in self.introduced.get(iri, []) if n in self.indexed]
            found.sort(key=lambda n: self.dates.get(n, DEFAULT_DATE), reverse=True)
            rows.extend({"np": n, "date": self.dates.get(n, DEFAULT_DATE)} for n in found)
        elif "order by desc(?date)" in query:
            [start, *_] = IRI.findall(query)
            later = [n for n in self._reachable(start) if n in self.indexed]
            if later:
                newest = max(later, key=lambda n: (self.dates.get(n, DEFAULT_DATE), later.index(n)))
                rows.append({"later": newest, "date": self.dates.get(newest, DEFAULT_DATE)})
        elif "fip:FAIR-Implementation-Community" in query:
            rows.extend(self.communities)
        elif "iop:VariableSet" in query:
            rows.extend(row for uri, row in self.sets.items()
                        if uri in self.indexed and not self._invalidated(uri) and f'"{self.keys[uri]}"' in query)
        elif "hasNanopubType" in query:
            rows.extend({"np": uri, "date": self.dates.get(uri, DEFAULT_DATE)} for uri in self.variables)
        return rows

    def get(self, url: str, params: Optional[Dict[str, str]] = None, headers: Optional[Dict[str, str]] = None,
            timeout: Optional[float] = None) -> requests.Response:
        """What ``requests.Session.get`` would answer."""
        self.requests.append(url)
        api = "/api/RA" in url
        part = "query" if url.endswith(("/repo/meta", "/repo/full")) or api else "registry"
        if self.down in (part, "both"):
            raise requests.ConnectionError(f"fake network: the {part} is down")
        if self.timeout == part:
            raise requests.Timeout(f"fake network: the {part} timed out")
        if part == "query":
            # The catalogue's query lists a variable once per object of interest: here twice each.
            rows = [{"np": uri} for uri in self.catalogue for _ in "ab"] if api else self._sparql((params or {}).get("query", ""))
            body = {"head": {"vars": []}, "results": {"bindings": [
                {name: {"type": "uri" if value.startswith("https://") else "literal", "value": value}
                 for name, value in row.items()} for row in rows]}}
            return _response(url, 200, json.dumps(body), "application/sparql-results+json")
        code = url.rstrip("/").rsplit("/", 1)[-1].removesuffix(".trig")
        uri = f"https://w3id.org/np/{code}"
        if uri not in self.trig:
            return _response(url, 404, "not found", "text/plain")
        return _response(url, 200, self.trig[uri], "application/trig")


def head_of(uri: str) -> Tuple[str, ...]:
    """The current network's heads for a nanopublication (for assertions)."""
    return tuple(current().heads(uri))
