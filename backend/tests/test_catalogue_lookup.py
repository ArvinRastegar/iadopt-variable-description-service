"""Is the variable already in the I-ADOPT catalogue? The lookup of issue 7.

Only the same definition, case, spaces and punctuation aside but not the signs that carry a value, says that a
variable exists; otherwise up to three whose similarity by PSNC's embeddings reaches the cutoff are listed for a person
to judge, else the closest alone, as an example. The catalogue is
what its own query lists on the nanopub network, which is the fake of ``network_support``; PSNC is a fake here too.
Catalogue variables are signed with the real library and a key made in memory.
"""

from __future__ import annotations

import json
import unittest
from typing import Any, Dict, List, Optional, Sequence
from unittest.mock import patch

import network_support
import requests
from nanopub import Nanopub
from rdflib import Graph, Literal, URIRef
from rdflib.namespace import DCTERMS, PROV, RDF, RDFS, SKOS, XSD
from test_records import RecordTestCase
from test_variable_ids import ORCID_ID, conf

from app.clients import psnc_client
from app.core.config import settings
from app.services import catalogue_lookup, nanopub_network, nanopub_service, provider_health
from app.services.catalogue_lookup import match_key

IOP_VARIABLE = URIRef("https://w3id.org/iadopt/ont/Variable")
QUERY_NAME = "get-iadopt-llm-service-variables"
DIMENSIONS = 1024


def vector(*weights: float) -> List[float]:
    """A 1,024-number vector with these first numbers and zeros after them."""
    return [*weights, *([0.0] * (DIMENSIONS - len(weights)))]


def vector_8b(*weights: float) -> List[float]:
    """The same for OpenRouter's embedding model, which answers with 4,096 numbers."""
    return [*weights, *([0.0] * (4096 - len(weights)))]


def variable_nanopub(name: str, *, definition: Optional[str] = None, comment: Optional[str] = None,
                     label: Optional[str] = None) -> Nanopub:
    """A signed nanopublication of one variable, introduced as the publish route introduces it."""
    variable = URIRef(f"https://w3id.org/iadopt/variable/{name}")
    graph = Graph()
    graph.add((variable, RDF.type, IOP_VARIABLE))
    graph.add((variable, RDFS.label, Literal(label or name)))
    if definition is not None:
        graph.add((variable, SKOS.definition, Literal(definition)))
    if comment is not None:
        graph.add((variable, RDFS.comment, Literal(comment)))
    nanopub = Nanopub(assertion=graph, conf=conf())
    with patch.object(nanopub_service, "resolve_creator_metadata", return_value=(f"https://orcid.org/{ORCID_ID}", "Test")):
        nanopub_service.add_nanopub_metadata(
            nanopub, variable_uri=variable, agent_uri=None, creator_orcid_id=ORCID_ID,
            created_at=Literal("2026-11-28T16:00:00Z", datatype=XSD.dateTime),
        )
    nanopub.sign()
    return nanopub


def query_nanopub(name: str = QUERY_NAME) -> Nanopub:
    """A signed query nanopublication that defines one query, as the catalogue's does."""
    graph = Graph()
    graph.add((URIRef(f"https://example.org/queries/{name}"), RDF.type, nanopub_network.GRLC_QUERY))
    graph.add((URIRef(f"https://example.org/queries/{name}"), RDFS.label, Literal("I-ADOPT LLM Service Variables")))
    nanopub = Nanopub(assertion=graph, conf=conf())
    nanopub.provenance.add((nanopub.assertion.identifier, PROV.wasAttributedTo, URIRef(f"https://orcid.org/{ORCID_ID}")))
    nanopub.pubinfo.add((nanopub.metadata.namespace[""], DCTERMS.created, Literal("2026-11-20T10:00:00Z", datatype=XSD.dateTime)))
    nanopub.sign()
    return nanopub


def answer(status: int, body: Any) -> requests.Response:
    response = requests.Response()
    response.status_code = status
    response._content = (body if isinstance(body, str) else json.dumps(body)).encode("utf-8")
    response.headers["Content-Type"] = "application/json"
    return response


class FakePsnc:
    """PSNC's embeddings endpoint: each text gets the vector the test gave it."""

    def __init__(self) -> None:
        self.vectors: Dict[str, List[float]] = {}
        self.requests: List[Dict[str, Any]] = []
        self.fail: Any = None
        """``timeout``, ``down``, an HTTP status, or ``answer`` with a body: the next requests fail so."""

    def post(self, url: str, headers: Optional[Dict[str, str]] = None, json: Any = None,
             timeout: Optional[float] = None) -> requests.Response:
        self.requests.append({"url": url, "json": json, "timeout": timeout, "headers": headers})
        if self.fail == "timeout":
            raise requests.Timeout("fake PSNC timed out")
        if self.fail == "down":
            raise requests.ConnectionError("fake PSNC is down")
        if isinstance(self.fail, int):
            return answer(self.fail, {"error": "no"})
        if isinstance(self.fail, tuple) and self.fail[0] == "answer":
            return answer(200, self.fail[1])
        data = [{"object": "embedding", "index": i, "embedding": self.vectors[text]} for i, text in enumerate(json["input"])]
        return answer(200, {"object": "list", "data": data, "usage": {"prompt_tokens": 7, "total_tokens": 7}})

    def sent(self) -> List[List[str]]:
        """The texts of each request, in order."""
        return [request["json"]["input"] for request in self.requests]


class Clock:
    """The lookup's clock, moved on by hand."""

    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now


class CatalogueCase(unittest.TestCase):
    """A catalogue on the fake network, a fake PSNC with a usable key, and a clock that stands still."""

    def setUp(self) -> None:
        self.network = network_support.current()
        self.query = self.network.publish(query_nanopub())
        self.psnc = FakePsnc()
        self.clock = Clock()
        for target, name, value in (
            (catalogue_lookup, "CATALOGUE_QUERY", self.query),
            (catalogue_lookup, "get_http_session", lambda: self.psnc),
            (catalogue_lookup, "psnc_chat_headers", lambda: {"Authorization": "Bearer test", "Content-Type": "application/json"}),
            (catalogue_lookup, "time", self.clock),
        ):
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def add(self, name: str, *, definition: Optional[str] = None, comment: Optional[str] = None,
            weights: Sequence[float] = (), label: Optional[str] = None) -> str:
        """Publish a variable, list it in the catalogue, and give its text a vector; return its nanopublication."""
        uri = self.network.publish(variable_nanopub(name, definition=definition, comment=comment, label=label))
        self.network.catalogue.append(uri)
        text = definition if definition is not None else comment
        if text is not None and weights:
            self.psnc.vectors[text] = vector(*weights)
        return uri

    def registry_reads(self) -> List[str]:
        return [url for url in self.network.requests if url.endswith(".trig")]

    def api_calls(self) -> List[str]:
        return [url for url in self.network.requests if "/api/RA" in url]


class MatchKeyTests(unittest.TestCase):
    """What counts as the same definition."""

    def test_case_spaces_and_punctuation_do_not_matter(self):
        same = [
            "Mass fraction of endosulfan sulfate in wet flesh of Ostrea edulis.",
            "mass fraction of endosulfan sulfate in wet flesh of ostrea edulis",
            "  Mass  fraction of endosulfan-sulfate, in wet flesh of 'Ostrea edulis'  ",
        ]
        self.assertEqual(len({match_key(text) for text in same}), 1)
        self.assertEqual(match_key("Mass of PM10. "), match_key("mass of PM10"))  # it ends the sentence, not a number
        self.assertEqual(match_key("well-mixed layer"), match_key("well mixed layer"))

    def test_the_signs_that_carry_a_value_keep_definitions_apart(self):
        for first, second in (
            ("Carbon flux in kg m-2 s-1", "Carbon flux in kg m2 s1"),
            ("Water warmer than > 20 °C", "Water warmer than < 20 °C"),
            ("Depth of 1.5 m", "Depth of 15 m"),
            ("Wavelengths of 297-640 nm", "Wavelengths of 297640 nm"),
            ("Purity of 99.82 (w/w)", "Purity of 9982 (ww)"),
            ("Saturation of 50 %", "Saturation of 50"),
            ("Mean ± standard deviation of 3", "Mean standard deviation of 3"),
            ("Ratio 1:2 of the two", "Ratio 12 of the two"),
        ):
            with self.subTest(first=first):
                self.assertNotEqual(match_key(first), match_key(second))

    def test_spaces_beside_a_sign_and_the_kind_of_minus_do_not_matter(self):
        self.assertEqual(match_key("Flux in kg m-2"), match_key("flux in kg m - 2"))
        self.assertEqual(match_key("Flux in kg m\u22122"), match_key("Flux in kg m-2"))
        self.assertEqual(match_key("Range 297\u2013640 nm"), match_key("Range 297-640 nm"))
        self.assertEqual(match_key("Range 10 \u2264 x"), match_key("range 10\u2264x"))


class SameDefinitionTests(CatalogueCase):
    """A variable already exists only when its text is the same definition."""

    def test_the_same_definition_is_found_without_asking_psnc(self):
        twin_a = self.add("twin-a", definition="Total area of feral-free enclosures (ha)", label="Area A")
        twin_b = self.add("twin-b", definition="Total area of feral-free enclosures (ha)", label="Area B")
        self.add("other", definition="Sea water potential temperature")
        result = catalogue_lookup.lookup("  total area of Feral-free enclosures, (ha) ")
        self.assertEqual([entry["nanopub_uri"] for entry in result["exact"]], [twin_a, twin_b])
        self.assertEqual(result["exact"][0]["label"], "Area A")
        self.assertEqual(result["exact"][0]["text_field"], "skos:definition")
        self.assertEqual(result["nearest"], [])
        self.assertFalse(result["similar"])
        self.assertIsNone(result["nearest_problem"])
        self.assertEqual(self.psnc.requests, [])

    def test_a_changed_value_is_no_match_and_the_twin_is_listed_as_similar(self):
        self.add("five", definition="Gold layer 5 nm thick", weights=(1.0, 0.1))
        self.add("other", definition="Sea water potential temperature", weights=(0.0, 1.0))
        self.psnc.vectors["Gold layer 20 nm thick"] = vector(1.0, 0.2)
        result = catalogue_lookup.lookup("Gold layer 20 nm thick")
        self.assertEqual(result["exact"], [])
        self.assertEqual([entry["label"] for entry in result["nearest"]], ["five"])
        self.assertTrue(result["similar"])

    def test_the_text_is_the_definition_else_the_comment(self):
        self.add("both", definition="Salinity of sea surface water", comment="Salt in water (g/kg) or PSU")
        self.add("comment", comment="Sea water potential temperature, as a comment")
        self.add("neither")
        result = catalogue_lookup.lookup("salinity of sea surface water")
        self.assertEqual([(entry["label"], entry["text_field"]) for entry in result["exact"]],
                         [("both", "skos:definition")])
        self.assertEqual(catalogue_lookup.lookup("Salt in water (g/kg) or PSU")["exact"], [])
        found = catalogue_lookup.lookup("Sea water potential temperature, as a comment")["exact"]
        self.assertEqual([(entry["label"], entry["text_field"]) for entry in found], [("comment", "rdfs:comment")])
        self.assertEqual(result["catalogue"]["variables"], 2)
        self.assertEqual(result["catalogue"]["unread"], 1)
        self.assertIsNone(result["catalogue_problem"])  # a variable without a text is not the network's problem

    def test_a_definition_of_only_punctuation_matches_nothing(self):
        self.add("dots", comment="...", weights=(1.0,))
        self.psnc.vectors["?!"] = vector(1.0)
        result = catalogue_lookup.lookup("?!")
        self.assertEqual(result["exact"], [])
        self.assertEqual([entry["label"] for entry in result["nearest"]], ["dots"])


class NearestTests(CatalogueCase):
    """Otherwise the three nearest are listed, the most similar first, for a person to judge."""

    def test_the_three_most_similar_are_listed_most_similar_first(self):
        uris = {}
        for name, weights in (("a", (1.0, 0.0)), ("b", (0.9, 0.1)), ("c", (0.8, 0.2)), ("d", (0.5, 0.5)),
                              ("e", (0.2, 0.8)), ("f", (0.0, 1.0)), ("g", (-1.0, 0.0))):
            uris[name] = self.add(name, definition=f"Variable {name}", weights=weights)
        self.psnc.vectors["Dissolved oxygen in sea water"] = vector(3.0, 0.0)
        result = catalogue_lookup.lookup("Dissolved oxygen in sea water")
        self.assertEqual([entry["label"] for entry in result["nearest"]], ["a", "b", "c"])  # d reaches 0.71 too
        self.assertTrue(result["similar"])
        self.assertEqual(result["nearest"][0]["similarity"], 1.0)
        self.assertEqual(result["nearest"][1]["similarity"], round(0.9 / (0.9**2 + 0.1**2) ** 0.5, 9))
        self.assertEqual(result["nearest"][0]["nanopub_uri"], uris["a"])
        self.assertEqual(result["exact"], [])
        self.assertEqual(result["catalogue"]["variables"], 7)

    def test_the_definition_goes_alone_as_the_examples_send_it_and_the_catalogue_once(self):
        self.add("a", definition="Variable a", weights=(1.0,))
        self.add("b", definition="Variable b", weights=(0.0, 1.0))
        self.psnc.vectors["Dissolved oxygen"] = vector(1.0)
        self.psnc.vectors["Nitrate in water"] = vector(0.0, 1.0)
        catalogue_lookup.lookup("  Dissolved oxygen \n")
        catalogue_lookup.lookup("Nitrate in water")
        self.assertEqual(self.psnc.sent(), [["Dissolved oxygen"], ["Variable a", "Variable b"], ["Nitrate in water"]])
        first = self.psnc.requests[0]
        self.assertEqual(first["json"], {"model": "Qwen3-Embedding-0.6B", "input": ["Dissolved oxygen"]})
        self.assertEqual(first["timeout"], (5, 5))  # connect within 5 s, then answer within 5 s (provider_health)
        self.assertTrue(first["url"].endswith("/v1/embeddings"))

    def test_equal_similarities_go_by_nanopublication(self):
        uris = sorted(self.add(name, definition=f"Same direction {name}", weights=(1.0,)) for name in "pqr")
        self.psnc.vectors["Anything"] = vector(1.0)
        result = catalogue_lookup.lookup("Anything")
        self.assertEqual([entry["nanopub_uri"] for entry in result["nearest"]], uris)

    def test_the_catalogue_goes_in_batches(self):
        for number in range(5):
            self.add(f"v{number}", definition=f"Variable {number}", weights=(1.0, number))
        self.psnc.vectors["Anything"] = vector(1.0)
        with patch.object(catalogue_lookup, "BATCH", 2):
            catalogue_lookup.lookup("Anything")
        self.assertEqual([len(texts) for texts in self.psnc.sent()], [1, 2, 2, 1])

    def test_an_answer_in_another_order_is_put_back_in_the_texts_order(self):
        self.add("a", definition="Variable a", weights=(1.0,))
        self.add("b", definition="Variable b", weights=(0.0, 1.0))
        self.psnc.vectors["Like b"] = vector(0.0, 1.0)
        reversed_answer = {"data": [{"index": 1, "embedding": vector(0.0, 1.0)}, {"index": 0, "embedding": vector(1.0)}]}
        real_post = self.psnc.post

        def post(url: str, **kwargs: Any) -> requests.Response:
            if len(kwargs["json"]["input"]) == 2:
                self.psnc.requests.append({"url": url, **kwargs})
                return answer(200, reversed_answer)
            return real_post(url, **kwargs)

        with patch.object(self.psnc, "post", post):
            result = catalogue_lookup.lookup("Like b")
        self.assertEqual([entry["label"] for entry in result["nearest"]], ["b"])  # "a" is at 0, below the cutoff


class CutoffTests(CatalogueCase):
    """Similar are only those whose similarity reaches the cutoff; when none does, the closest is shown as an example."""

    def test_only_variables_that_reach_the_cutoff_are_listed(self):
        self.add("same", definition="Variable same", weights=(1.0, 0.0))
        self.add("at", definition="Variable at", weights=(0.7, (1 - 0.7**2) ** 0.5))
        self.add("below", definition="Variable below", weights=(0.69, (1 - 0.69**2) ** 0.5))
        self.psnc.vectors["Dissolved oxygen"] = vector(1.0)
        result = catalogue_lookup.lookup("Dissolved oxygen")
        self.assertEqual([(entry["label"], entry["similarity"]) for entry in result["nearest"]],
                         [("same", 1.0), ("at", 0.7)])
        self.assertTrue(result["similar"])

    def test_with_none_similar_the_closest_is_listed_alone_as_an_example(self):
        self.add("closer", definition="Variable closer", weights=(0.6, 0.8))
        self.add("farther", definition="Variable farther", weights=(0.5, 0.75**0.5))
        self.psnc.vectors["Dissolved oxygen"] = vector(1.0)
        result = catalogue_lookup.lookup("Dissolved oxygen")
        self.assertEqual([(entry["label"], entry["similarity"]) for entry in result["nearest"]], [("closer", 0.6)])
        self.assertFalse(result["similar"])
        self.assertIsNone(result["nearest_problem"])


class PsncFailureTests(CatalogueCase):
    """When PSNC gives no vector, the same-definition check still answers and says why nothing similar is listed."""

    def setUp(self) -> None:
        super().setUp()
        self.add("exists", definition="Sea water potential temperature", weights=(1.0,))
        self.psnc.vectors["Something new"] = vector(1.0)

    def assert_not_listed(self, reason: str, message: str) -> None:
        result = catalogue_lookup.lookup("Something new")
        self.assertEqual((result["nearest"], result["similar"]), ([], False))
        self.assertEqual(result["nearest_problem"], {
            "source": "psnc", "reason": reason, "message": f"The similar variables couldn't be listed. {message}",
        })
        self.assertEqual(catalogue_lookup.lookup("sea water potential temperature")["exact"][0]["label"], "exists")

    def test_each_failure_is_named(self):
        for fail, reason, message in (
            ("timeout", "timeout", "PSNC's embedding model didn't answer in time."),
            ("down", "unreachable", "This service couldn't reach PSNC."),
            (401, "refused", "The PSNC key was refused."),
            (429, "refused", "PSNC's limit or budget was reached."),
            (500, "refused", "PSNC had a server error."),
            (("answer", {"data": []}), "bad_answer", "PSNC's answer wasn't in the expected form."),
            (("answer", {"data": [{"embedding": [1.0, 2.0]}]}), "bad_answer", "PSNC's answer wasn't in the expected form."),
            (("answer", "not json"), "bad_answer", "PSNC's answer wasn't in the expected form."),
        ):
            with self.subTest(fail=fail):
                self.psnc.fail = fail
                self.assert_not_listed(reason, message)

    def test_no_key_or_one_that_cannot_be_sent_sends_nothing(self):
        for key, message in ((None, "PSNC isn't set up on this service."), ("sk-made-up\n", "The API key for PSNC doesn't work.")):
            with self.subTest(key=key), patch.object(settings, "psnc_api_key", key), \
                    patch.object(catalogue_lookup, "psnc_chat_headers", psnc_client.psnc_chat_headers):
                self.assert_not_listed("not_configured", message)
        self.assertEqual(self.psnc.requests, [])

    def test_a_catalogue_that_could_not_be_embedded_is_tried_again_later(self):
        real_post = self.psnc.post

        def batch_fails(url: str, **kwargs: Any) -> requests.Response:
            if kwargs["json"]["input"] == ["Sea water potential temperature"]:
                self.psnc.requests.append({"url": url, **kwargs})
                return answer(500, {"error": "no"})
            return real_post(url, **kwargs)

        with patch.object(self.psnc, "post", batch_fails):
            self.assertEqual(catalogue_lookup.lookup("Something new")["nearest_problem"]["reason"], "refused")
        result = catalogue_lookup.lookup("Something new")
        self.assertIsNone(result["nearest_problem"])
        self.assertEqual([entry["label"] for entry in result["nearest"]], ["exists"])


class Providers:
    """The lookup's HTTP session on the fallback: OpenRouter's fake for its address, PSNC's for the rest."""

    def __init__(self, psnc: FakePsnc, openrouter: FakePsnc) -> None:
        self.psnc, self.openrouter = psnc, openrouter

    def post(self, url: str, **kwargs: Any) -> requests.Response:
        fake = self.openrouter if url == catalogue_lookup.OPENROUTER_EMBEDDINGS_URL else self.psnc
        return fake.post(url, **kwargs)


class FallbackTests(CatalogueCase):
    """While runs may fall back to OpenRouter, so may the lookup: when PSNC gives no vectors or is held back."""

    def setUp(self) -> None:
        super().setUp()
        self.openrouter = FakePsnc()
        for target, name, value in (
            (catalogue_lookup, "get_http_session", lambda: Providers(self.psnc, self.openrouter)),
            (catalogue_lookup, "openrouter_chat_headers", lambda: {"Authorization": "Bearer no-secret", "Content-Type": "application/json"}),
            (settings, "fallback_model_name", "qwen/qwen3.8-27b"),
            (settings, "openrouter_api_key", "no-secret-openrouter-key"),
        ):
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.add("close", definition="Variable close", weights=(1.0, 0.0))
        self.add("far", definition="Variable far", weights=(0.0, 1.0))
        self.psnc.vectors["Something new"] = vector(1.0)
        for text, weights in (("Variable close", (1.0, 0.0)), ("Variable far", (0.0, 1.0)), ("Something new", (1.0,))):
            self.openrouter.vectors[text] = vector_8b(*weights)

    def test_when_psnc_gives_no_vectors_openrouter_does(self):
        self.psnc.fail = 500
        result = catalogue_lookup.lookup("Something new")
        self.assertEqual(([entry["label"] for entry in result["nearest"]], result["similar"]), (["close"], True))
        self.assertIsNone(result["nearest_problem"])
        self.assertEqual(self.psnc.sent(), [["Something new"]])
        self.assertEqual(self.openrouter.sent(), [["Something new"], ["Variable close", "Variable far"]])
        self.assertEqual({request["json"]["model"] for request in self.openrouter.requests}, {"qwen/qwen3-embedding-8b"})

    def test_openrouters_scores_go_by_their_own_cutoff(self):
        self.psnc.fail = 500
        below = catalogue_lookup.FALLBACK_CUTOFF - 0.01
        self.assertGreaterEqual(below, catalogue_lookup.CUTOFF)  # similar on PSNC's scale
        self.openrouter.vectors["Variable close"] = vector_8b(below, (1 - below**2) ** 0.5)
        result = catalogue_lookup.lookup("Something new")
        self.assertEqual(([entry["label"] for entry in result["nearest"]], result["similar"]), (["close"], False))

    def test_while_psnc_is_held_back_it_is_not_asked(self):
        provider_health.PSNC.monitored("Gatus's check of PSNC failed.", valid_s=60)
        result = catalogue_lookup.lookup("Something new")
        self.assertEqual([entry["label"] for entry in result["nearest"]], ["close"])
        self.assertEqual(self.psnc.requests, [])
        self.assertEqual(len(self.openrouter.requests), 2)

    def test_with_both_failing_the_answer_tells_both(self):
        self.psnc.fail, self.openrouter.fail = "down", 402
        result = catalogue_lookup.lookup("Something new")
        self.assertEqual(result["nearest"], [])
        self.assertEqual(result["nearest_problem"], {
            "source": "openrouter", "reason": "refused",
            "message": "The similar variables couldn't be listed. This service couldn't reach PSNC. "
                       "OpenRouter refused the request.",
        })

    def test_the_two_providers_vectors_are_never_compared(self):
        catalogue_lookup.lookup("Something new")  # PSNC's vectors of the catalogue are kept
        self.psnc.fail = "timeout"
        result = catalogue_lookup.lookup("Something new")
        self.assertEqual([entry["label"] for entry in result["nearest"]], ["close"])
        self.assertEqual(self.openrouter.sent(), [["Something new"], ["Variable close", "Variable far"]])

    def test_without_the_runs_fallback_openrouter_is_never_asked(self):
        with patch.object(settings, "fallback_model_name", ""):
            provider_health.PSNC.monitored("Gatus's check of PSNC failed.", valid_s=60)
            result = catalogue_lookup.lookup("Something new")
        self.assertEqual(result["nearest_problem"]["source"], "psnc")
        self.assertEqual(result["nearest_problem"]["reason"], "unreachable")
        self.assertEqual((self.psnc.requests, self.openrouter.requests), ([], []))


class CatalogueListTests(CatalogueCase):
    """The catalogue is what its own query lists, in its latest version, read once and listed again every 5 min."""

    def test_the_list_is_kept_for_five_minutes_and_each_variable_is_read_once(self):
        self.add("a", definition="Variable a", weights=(1.0,))
        catalogue_lookup.lookup("Variable a")
        catalogue_lookup.lookup("Variable a")
        self.assertEqual(len(self.api_calls()), 1)
        reads = len(self.registry_reads())
        self.add("b", definition="Variable b", weights=(0.0, 1.0))
        self.assertEqual(catalogue_lookup.lookup("Variable b")["exact"], [])
        self.clock.now += catalogue_lookup.LIST_SECONDS
        result = catalogue_lookup.lookup("Variable b")
        self.assertEqual([entry["label"] for entry in result["exact"]], ["b"])
        self.assertEqual(len(self.api_calls()), 2)
        self.assertEqual(len(self.registry_reads()), reads + 1)

    def test_a_variable_no_longer_listed_is_no_longer_compared(self):
        first = self.add("a", definition="Variable a", weights=(1.0,))
        self.add("b", definition="Variable b", weights=(0.0, 1.0))
        self.assertEqual(len(catalogue_lookup.lookup("Variable a")["exact"]), 1)
        self.network.catalogue.remove(first)
        self.clock.now += catalogue_lookup.LIST_SECONDS
        result = catalogue_lookup.lookup("Variable a")
        self.assertEqual(result["exact"], [])
        self.assertEqual(result["catalogue"]["variables"], 1)

    def test_the_latest_version_of_the_query_is_run(self):
        self.add("a", definition="Variable a")
        newer = self.network.publish(query_nanopub("get-iadopt-variables-v2"))
        self.network.supersede(self.query, newer)
        result = catalogue_lookup.lookup("Variable a")
        self.assertEqual(result["catalogue"]["query"], newer)
        code = newer.rsplit("/", 1)[-1]
        base = settings.nanopub_query_url.rstrip("/")
        self.assertEqual(self.api_calls(), [f"{base}/api/{code}/get-iadopt-variables-v2"])

    def test_a_variable_the_registry_does_not_give_is_left_out_said_and_asked_for_again_soon(self):
        self.add("a", definition="Variable a")
        missing = "https://w3id.org/np/RA" + "m" * 43
        self.network.catalogue.append(missing)
        result = catalogue_lookup.lookup("Variable a")
        self.assertEqual(len(result["exact"]), 1)
        self.assertEqual((result["catalogue"]["variables"], result["catalogue"]["unread"]), (1, 1))
        self.assertEqual(result["catalogue_problem"]["service"], "registry")
        self.assertEqual(result["catalogue_problem"]["message"], catalogue_lookup.UNREAD.format(failed=1, listed=2))
        listed = len(self.api_calls())
        self.assertIsNotNone(catalogue_lookup.lookup("Variable a")["catalogue_problem"])
        self.assertEqual(len(self.api_calls()), listed)  # the same list within the minute
        self.network.catalogue.remove(missing)
        self.clock.now += catalogue_lookup.RETRY_SECONDS
        result = catalogue_lookup.lookup("Variable a")
        self.assertIsNone(result["catalogue_problem"])
        self.assertEqual(len(self.api_calls()), listed + 1)

    def test_a_list_whose_variables_cannot_be_read_is_the_registrys_problem(self):
        self.network.catalogue.append("https://w3id.org/np/RA" + "m" * 43)  # listed, but not in the registry
        with self.assertRaises(nanopub_network.NetworkProblem) as raised:
            catalogue_lookup.lookup("Variable a")
        self.assertEqual(raised.exception.service, "registry")
        self.assertEqual(len(self.api_calls()), 1)  # the query ran: it is the variable that could not be read

    def test_an_empty_answer_is_not_believed(self):
        with self.assertRaises(nanopub_network.NetworkProblem) as raised:
            catalogue_lookup.lookup("Variable a")
        self.assertEqual((raised.exception.service, raised.exception.reason), ("query", "bad_answer"))
        self.assertEqual(str(raised.exception), catalogue_lookup.EMPTY)
        self.add("a", definition="Variable a")
        self.clock.now += catalogue_lookup.RETRY_SECONDS
        self.assertEqual(len(catalogue_lookup.lookup("Variable a")["exact"]), 1)
        self.network.catalogue.clear()
        self.clock.now += catalogue_lookup.LIST_SECONDS
        result = catalogue_lookup.lookup("Variable a")
        self.assertEqual(len(result["exact"]), 1)  # the list from before
        self.assertEqual(result["catalogue_problem"]["message"], catalogue_lookup.EMPTY)
        self.assertEqual(self.psnc.requests, [])

    def test_an_answer_that_leaves_out_most_of_the_list_is_not_believed(self):
        uris = [self.add(f"v{number}", definition=f"Variable {number}") for number in range(7)]
        self.assertEqual(len(catalogue_lookup.lookup("Variable 0")["exact"]), 1)
        self.network.catalogue[:] = uris[6:]  # six of seven left out: more than five, and more than a fifth
        self.clock.now += catalogue_lookup.LIST_SECONDS
        shrunk = catalogue_lookup.SHRUNK.format(gone=6, before=7)
        with self.assertLogs(catalogue_lookup.logger, "WARNING") as logged:
            result = catalogue_lookup.lookup("Variable 0")
        self.assertIn(shrunk, logged.output[0])
        self.assertEqual(len(result["exact"]), 1)
        self.assertEqual(result["catalogue"]["variables"], 7)
        self.assertEqual(result["catalogue_problem"]["message"], shrunk)
        self.network.catalogue[:] = uris[5:]  # five left out, as retractions and new versions may: believed
        self.clock.now += catalogue_lookup.RETRY_SECONDS
        result = catalogue_lookup.lookup("Variable 0")
        self.assertEqual(result["exact"], [])
        self.assertEqual(result["catalogue"]["variables"], 2)
        self.assertIsNone(result["catalogue_problem"])

    def test_the_same_shorter_list_a_second_time_is_believed(self):
        uris = [self.add(f"v{number}", definition=f"Variable {number}") for number in range(8)]
        catalogue_lookup.lookup("Variable 0")
        self.clock.now += catalogue_lookup.LIST_SECONDS
        for listed, variables in ((uris[7:], 8), (uris[6:], 8), (uris[6:], 2)):  # still loading, then twice the same
            self.network.catalogue[:] = listed
            result = catalogue_lookup.lookup("Variable 0")
            self.assertEqual(result["catalogue"]["variables"], variables)
            self.assertEqual(result["catalogue_problem"] is None, variables == 2)
            self.clock.now += catalogue_lookup.RETRY_SECONDS

    def test_an_earlier_list_is_used_when_the_network_cannot_list_it(self):
        self.add("a", definition="Variable a")
        catalogue_lookup.lookup("Variable a")
        self.network.down = "query"
        self.clock.now += catalogue_lookup.LIST_SECONDS
        asked = len(self.network.requests)
        result = catalogue_lookup.lookup("Variable a")
        self.assertEqual(len(result["exact"]), 1)
        self.assertEqual(result["catalogue_problem"]["service"], "query")
        self.assertEqual(result["catalogue_problem"]["reason"], "unreachable")
        self.assertGreater(len(self.network.requests), asked)
        asked = len(self.network.requests)
        self.assertIsNotNone(catalogue_lookup.lookup("Variable a")["catalogue_problem"])
        self.assertEqual(len(self.network.requests), asked)  # not asked again at once
        self.network.down = None
        self.clock.now += catalogue_lookup.RETRY_SECONDS
        nanopub_network.clear_cache()
        self.assertIsNone(catalogue_lookup.lookup("Variable a")["catalogue_problem"])

    def test_with_no_list_at_all_the_networks_problem_is_raised_and_not_asked_again_at_once(self):
        self.add("a", definition="Variable a")
        self.network.down = "query"
        with self.assertRaises(nanopub_network.NetworkProblem):
            catalogue_lookup.lookup("Variable a")
        asked = len(self.network.requests)
        with self.assertRaises(nanopub_network.NetworkProblem) as again:
            catalogue_lookup.lookup("Variable a")
        self.assertEqual((again.exception.service, again.exception.reason), ("query", "unreachable"))
        self.assertEqual(len(self.network.requests), asked)  # within the minute, the network is not asked
        self.network.down = "registry"
        self.clock.now += catalogue_lookup.RETRY_SECONDS
        with self.assertRaises(nanopub_network.NetworkProblem) as raised:
            catalogue_lookup.lookup("Variable a")
        self.assertEqual(raised.exception.service, "registry")
        self.network.down = None
        self.clock.now += catalogue_lookup.RETRY_SECONDS
        self.assertEqual(len(catalogue_lookup.lookup("Variable a")["exact"]), 1)


class LookupRouteTests(RecordTestCase):
    """``POST /api/catalogue/lookup``: for accounts that may decompose; a network that cannot list it is its own."""

    def setUp(self) -> None:
        super().setUp()
        self.network = network_support.current()
        self.query = self.network.publish(query_nanopub())
        self.variable = self.network.publish(variable_nanopub("a", definition="Dissolved oxygen in sea water"))
        self.network.catalogue.append(self.variable)
        self.clock = Clock()
        for name, value in (("CATALOGUE_QUERY", self.query), ("time", self.clock)):
            patcher = patch.object(catalogue_lookup, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def look(self, definition: str, status: int = 200) -> Dict[str, Any]:
        response = self.client.post("/api/catalogue/lookup", json={"definition": definition})
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def test_it_needs_an_account_that_may_decompose(self):
        self.look("Dissolved oxygen in sea water", status=401)

    def test_an_account_learns_that_the_variable_exists(self):
        self.login()
        body = self.look("dissolved oxygen in sea water.")
        self.assertEqual(body["exact"], [{
            "nanopub_uri": self.variable, "variable_uri": "https://w3id.org/iadopt/variable/a", "label": "a",
            "text": "Dissolved oxygen in sea water", "text_field": "skos:definition",
        }])
        self.assertEqual(body["nearest"], [])
        self.assertEqual(body["catalogue"]["variables"], 1)
        self.assertEqual(body["catalogue"]["query"], self.query)
        self.assertIsNone(body["catalogue_problem"])

    def test_without_psnc_the_answer_still_says_whether_it_exists(self):
        self.login()
        body = self.look("Nitrate in river water")  # the tests' PSNC refuses every request
        self.assertEqual((body["exact"], body["nearest"]), ([], []))
        self.assertEqual(body["nearest_problem"]["source"], "psnc")

    def test_a_blank_definition_is_refused(self):
        self.login()
        self.look("   ", status=400)
        self.look("", status=422)

    def test_a_network_that_cannot_list_the_catalogue_is_the_networks_problem(self):
        self.login()
        self.network.timeout = "query"
        detail = self.look("Dissolved oxygen", status=504)["detail"]
        self.assertEqual((detail["source"], detail["service"], detail["reason"]), ("nanopub_network", "query", "timeout"))
        self.network.timeout = None
        self.network.down = "both"
        self.clock.now += catalogue_lookup.RETRY_SECONDS
        self.assertEqual(self.look("Dissolved oxygen", status=502)["detail"]["reason"], "unreachable")
