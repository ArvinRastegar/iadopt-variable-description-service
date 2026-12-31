"""An account's published variables, new versions from any machine, and retraction by the owner.

The nanopub network has the final say on what is current or retracted; this service keeps who owns a variable. The
network is the fake of ``network_support``; signing runs with the real library and keys made in memory. Nothing is
published: the library's publish step only signs and hands the nanopublication to the fake network.
"""

from __future__ import annotations

import csv
import io
import json
import sqlite3
import unittest
import zipfile
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from unittest.mock import MagicMock, patch

import network_support
import requests
from database_support import run_cli
from nanopub import Nanopub, Profile
from nanopub.namespaces import NPX
from fastapi.testclient import TestClient
from rdflib import BNode, Graph, Literal, URIRef
from rdflib.namespace import PROV, RDF, RDFS, XSD
from test_records import CLIENT, PREPARED, RecordTestCase
from test_variable_ids import (DRAFT_IRI, ORCID_ID, SERVER, VARIABLE_BASE, WITH_PARTS, code_of, conf, named_after_a_variable,
                               profile, signed)

from app import main
from app.core.config import settings
from app.records import ADOPTED_NOTE
from app.routers import nanopub as nanopub_router
from app.routers import publications as publications_router
from app.services import nanopub_network, nanopub_service
from app.services.orcid import OrcidUnavailable

IOP_VARIABLE = URIRef("https://w3id.org/iadopt/ont/Variable")
EDITED = PREPARED.replace('rdfs:label "water"', 'rdfs:label "sea water"')
OTHER_HEAD = "https://w3id.org/np/RA" + "x" * 43
AGENT = "https://w3id.org/iadopt/agent/service"
read_agent_uri = nanopub_service.get_nanopub_agent_uri  # the real one: publishing tests replace it
SECOND_HEAD = "https://w3id.org/np/RA" + "y" * 43
UNKNOWN = "https://w3id.org/np/RA" + "z" * 43

_OTHER_KEY: List[Profile] = []


def other_profile() -> Profile:
    """Someone else's key, as in Nanodash."""
    if not _OTHER_KEY:
        _OTHER_KEY.append(Profile(orcid_id="https://orcid.org/0000-0001-5109-3700", name="Someone else"))
    return _OTHER_KEY[0]


def signed_turtle(turtle: str, signer: Optional[Profile] = None) -> Nanopub:
    """A nanopublication of this Turtle, with the publish route's metadata, signed by ``signer`` (the service's key)."""
    configured = conf()
    if signer is not None:
        configured.profile = signer
    nanopub = Nanopub(assertion=Graph().parse(data=turtle, format="turtle"), conf=configured)
    with patch.object(nanopub_service, "resolve_creator_metadata", return_value=(f"https://orcid.org/{ORCID_ID}", "Test")):
        nanopub_service.add_nanopub_metadata(nanopub, introduces=DRAFT_IRI, agent_uri=None, creator_orcid_id=ORCID_ID,
                                             created_at=Literal("2026-11-27T21:00:00Z", datatype=XSD.dateTime))
    nanopub.sign()
    return nanopub


def network() -> network_support.FakeNetwork:
    return network_support.current()


def variables_of(turtle: str) -> List[str]:
    return sorted(str(s) for s in Graph().parse(data=turtle, format="turtle").subjects(RDF.type, IOP_VARIABLE))


class NetworkReaderTests(unittest.TestCase):
    """``services.nanopub_network`` against the fake network."""

    def test_the_network_says_what_is_current_replaced_retracted_forked_or_unknown(self):
        # Signing is deterministic: each needs content of its own to be a nanopublication of its own.
        first, second, alone, gone = (signed(variable=URIRef(f"{VARIABLE_BASE}20261129T10000{n}-0{n}")) for n in range(4))
        for nanopub in (first, second, alone, gone):
            network().publish(nanopub)
        network().supersede(first.source_uri, second.source_uri)
        network().retract(gone.source_uri)
        network().know(OTHER_HEAD)
        network().know(SECOND_HEAD)
        network().supersede(alone.source_uri, OTHER_HEAD)
        network().supersede(alone.source_uri, SECOND_HEAD)

        states = nanopub_network.chain_states([first.source_uri, second.source_uri, alone.source_uri, gone.source_uri, UNKNOWN,
                                               "https://w3id.org/np/RAworkspace"])
        self.assertEqual({uri: (s.status, s.heads) for uri, s in states.items()}, {
            first.source_uri: ("current", (second.source_uri,)),
            second.source_uri: ("current", (second.source_uri,)),
            alone.source_uri: ("forked", tuple(sorted((OTHER_HEAD, SECOND_HEAD), reverse=True))),
            gone.source_uri: ("retracted", ()),
            UNKNOWN: ("not_indexed", ()),
            # Not a nanopublication URI at all: not on the network, and nobody is asked about it.
            "https://w3id.org/np/RAworkspace": ("not_indexed", ()),
        })
        self.assertEqual(len(network().requests), 1)  # one request for all of them

    def test_an_answer_is_reused_until_it_is_forgotten_or_asked_for_fresh(self):
        nanopub = signed()
        network().publish(nanopub)
        uri = nanopub.source_uri
        nanopub_network.chain_states([uri])
        nanopub_network.chain_states([uri])
        self.assertEqual(len(network().requests), 1)
        nanopub_network.chain_states([uri], fresh=True)
        self.assertEqual(len(network().requests), 2)
        network().retract(uri)
        self.assertEqual(nanopub_network.chain_states([uri])[uri].status, "current")  # still the cached answer
        nanopub_network.forget([uri])
        self.assertEqual(nanopub_network.chain_states([uri])[uri].status, "retracted")

    def test_that_the_network_does_not_know_one_yet_is_reused_only_briefly(self):
        nanopub = signed()
        uri = nanopub.source_uri
        clock = [1000.0]
        with patch.object(nanopub_network.time, "monotonic", side_effect=lambda: clock[0]):
            self.assertEqual(nanopub_network.chain_states([uri])[uri].status, "not_indexed")
            network().publish(nanopub)  # the network has it now
            clock[0] += nanopub_network.NOT_KNOWN_CACHE_SECONDS - 1
            self.assertEqual(nanopub_network.chain_states([uri])[uri].status, "not_indexed")
            clock[0] += 2
            self.assertEqual(nanopub_network.chain_states([uri])[uri].status, "current")

    def test_an_outage_a_timeout_and_an_unreadable_answer_are_the_networks_problems(self):
        nanopub = signed()
        network().publish(nanopub)
        network().down = "query"
        with self.assertRaises(nanopub_network.NetworkProblem) as caught:
            nanopub_network.chain_states([nanopub.source_uri])
        self.assertEqual((caught.exception.service, caught.exception.reason), ("query", "unreachable"))
        network().down, network().timeout = None, "query"
        with self.assertRaises(nanopub_network.NetworkProblem) as caught:
            nanopub_network.chain_states([nanopub.source_uri])
        self.assertEqual(caught.exception.reason, "timeout")
        self.assertEqual(nanopub_network.NetworkHTTPException(caught.exception).status_code, 504)
        network().timeout = None
        with patch.object(network(), "get", return_value=network_support._response("x/repo/meta", 200, "<html>", "text/html")):
            with self.assertRaises(nanopub_network.NetworkProblem) as caught:
                nanopub_network.chain_states([nanopub.source_uri])
        self.assertEqual(caught.exception.reason, "bad_answer")
        answer = nanopub_network.NetworkHTTPException(caught.exception)
        self.assertEqual((answer.status_code, answer.detail["source"]), (502, "nanopub_network"))
        self.assertEqual(nanopub_network._cache, {})  # nothing is cached from a failed request

    def test_a_nanopublication_is_read_with_its_signature_checked_and_its_own_names_as_blank_nodes(self):
        with_constraint = PREPARED + (
            "<https://w3id.org/iadopt/variable/20261113T120000-07> <https://w3id.org/iadopt/ont/hasConstraint> _:c .\n"
            '_:c a <https://w3id.org/iadopt/ont/Constraint> ; <http://www.w3.org/2000/01/rdf-schema#label> "depth: 10 m" .\n'
        )
        nanopub = signed_turtle(with_constraint)
        network().publish(nanopub)
        variable = nanopub_network.read_variable(nanopub.source_uri)
        # Signing named the blank node inside the nanopublication; read back, it is a blank node again.
        self.assertTrue(any(str(o).startswith(nanopub.source_uri) for o in nanopub.assertion.objects()))
        constraints = list(variable.assertion.subjects(RDF.type, URIRef("https://w3id.org/iadopt/ont/Constraint")))
        self.assertEqual([type(node) for node in constraints], [BNode])
        self.assertEqual((variable.label, variable.public_key), ("dissolved oxygen in water", profile().public_key))

        network().trig[nanopub.source_uri] = network().trig[nanopub.source_uri].replace("dissolved oxygen", "tampered")
        with self.assertRaises(nanopub_network.NetworkProblem) as caught:
            nanopub_network.read_variable(nanopub.source_uri)
        self.assertEqual((caught.exception.service, caught.exception.reason), ("registry", "bad_answer"))
        with self.assertRaises(nanopub_network.NetworkProblem):
            nanopub_network.read_variable(UNKNOWN)

    def test_a_publication_the_network_does_not_show_is_waiting_at_first_and_missing_later(self):
        state = nanopub_network.ChainState(known=False, heads=())
        recent = nanopub_network.classify(state, recorded=[UNKNOWN], published_at="2026-11-29T10:00:00+00:00",
                                          now=_at("2026-11-29T10:05:00+00:00"))
        late = nanopub_network.classify(state, recorded=[UNKNOWN], published_at="2026-11-29T10:00:00+00:00",
                                        now=_at("2026-11-29T11:00:00+00:00"))
        self.assertEqual((recent["status"], late["status"]), ("waiting", "missing"))
        self.assertEqual(nanopub_network.classify(None, recorded=[], published_at=None)["status"], "unknown")


def _at(value: str) -> datetime:
    return datetime.fromisoformat(value)


class PublishingTestCase(RecordTestCase):
    """The routes with the real library; publishing signs and hands the nanopublication to the fake network."""

    index_on_publish = True
    network_shows_retractions = True

    def setUp(self) -> None:
        super().setUp()
        self.published: List[Nanopub] = []
        self.publish_error: Optional[Exception] = None
        self.answer_lost: Optional[str] = None
        """``arrived`` or ``gone``: the registry's answer is lost, after it stored the nanopublication or not."""

        def sign_only(nanopub: Nanopub) -> Tuple[str, str]:
            if self.publish_error:
                raise self.publish_error
            nanopub.sign()
            if self.answer_lost:
                if self.answer_lost == "arrived":
                    network().publish(nanopub, indexed=self.index_on_publish)
                raise requests.ConnectionError("fake registry: connection reset")
            self.published.append(nanopub)
            network().publish(nanopub, indexed=self.index_on_publish)
            for retracted in nanopub.assertion.objects(None, NPX.retracts):
                if self.network_shows_retractions:
                    network().retract(str(retracted))
            return nanopub.source_uri, SERVER

        self.real_send = nanopub_network.send
        for target, name, value in (
            (nanopub_router, "get_nanopub_profile", lambda: profile()),
            (nanopub_router, "get_nanopub_agent_uri", lambda: None),
            (publications_router, "get_nanopub_profile", lambda: profile()),
            (nanopub_service, "get_nanopub_agent_uri", lambda: None),
            (nanopub_service, "resolve_creator_metadata", lambda orcid: (f"https://orcid.org/{ORCID_ID}", "Test")),
            (nanopub_network, "service_public_key", lambda: profile().public_key),
            (nanopub_network, "send", sign_only),
        ):
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def as_user(self, username: str, password: str = "password-123") -> None:
        """Carry on as another account, in a browser of its own."""
        self.client = TestClient(main.app, headers={"User-Agent": "RecordTest/1.0"})
        self.login(username, password)

    def admin_retract(self, reference: str, status: int = 200) -> Dict[str, Any]:
        """Retract by a pasted link, as an admin."""
        response = self.client.post("/api/nanopub/retract", json={"nanopub_uri": reference, "creator_orcid_id": ORCID_ID})
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def publish_new(self, turtle: str = PREPARED) -> Tuple[str, Dict[str, Any]]:
        """Start a record, mark it and publish it; return the record id and the answer."""
        record_id = self.start(turtle)
        self.mark(record_id, 0)
        return record_id, self.publish(record_id, turtle)

    def publish(self, record_id: str, turtle: str, replaces: Optional[str] = None, status: int = 200) -> Dict[str, Any]:
        body: Dict[str, Any] = {"ttl": turtle, "creator_orcid_id": ORCID_ID, "record_id": record_id, "client": CLIENT}
        if replaces:
            body["replaces"] = replaces
        response = self.client.post("/api/nanopub/publish", json=body)
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def latest(self, record_id: str, status: int = 200) -> Dict[str, Any]:
        response = self.client.get(f"/api/publications/{record_id}/latest")
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def listed(self) -> Dict[str, Any]:
        response = self.client.get("/api/publications")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def resolve(self, reference: str, status: int = 200) -> Dict[str, Any]:
        response = self.client.post("/api/publications/resolve", json={"reference": reference})
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def retract(self, record_id: str, status: int = 200) -> Dict[str, Any]:
        response = self.client.post(f"/api/publications/{record_id}/retract", json={"creator_orcid_id": ORCID_ID})
        self.assertEqual(response.status_code, status, response.text)
        return response.json()


class NewVersionTests(PublishingTestCase):
    def test_a_new_version_from_another_machine_keeps_the_iri_and_replaces_the_current_one(self):
        self.login()
        record_id, first = self.publish_new()
        iri = first["variable_uri"]

        # Another machine has only the record id, from the account's list: the description comes from the network.
        [entry] = self.listed()["publications"]
        self.assertEqual((entry["record_id"], entry["variable_uri"], entry["network"]["status"]), (record_id, iri, "current"))
        latest = self.latest(record_id)
        self.assertEqual((latest["head"], latest["status"], latest["version"], latest["marked_version"], latest["mark_holds"]),
                         (first["nanopub_url"], "current", 0, 0, True))
        self.assertEqual(variables_of(latest["turtle"]), [iri])
        self.assertEqual(variables_of(latest["stored_turtle"]), [str(DRAFT_IRI)])
        self.assertTrue(latest["unchanged"])  # though the stored Turtle still names the draft's IRI

        # The workspace records the network's version, which differs from the stored one only in its IRI ...
        opened = self.step(record_id, type="metadata", version=0, turtle=latest["turtle"])
        self.assertEqual(opened.status_code, 201, opened.text)
        # ... then the change, marks it and publishes it as a new version of what it opened.
        edited = latest["turtle"].replace('"water"', '"sea water"')
        self.assertEqual(self.step(record_id, type="edit", version=opened.json()["version"], turtle=edited).json()["version"], 2)
        self.assertFalse(self.latest(record_id)["unchanged"])
        self.mark(record_id, 2)
        second = self.publish(record_id, edited, replaces=first["nanopub_url"])

        self.assertEqual(second["variable_uri"], iri)
        new = self.published[-1]
        self.assertEqual([str(o) for o in new.pubinfo.objects(None, NPX.supersedes)], [first["nanopub_url"]])
        self.assertEqual(network_support.head_of(first["nanopub_url"]), (second["nanopub_url"],))
        [entry] = self.listed()["publications"]
        self.assertEqual([p["nanopub_uri"] for p in entry["publications"]], [first["nanopub_url"], second["nanopub_url"]])
        self.assertEqual((entry["network"]["status"], entry["network"]["head"]), ("current", second["nanopub_url"]))

    def test_a_variable_with_parts_opened_from_the_network_keeps_its_mark(self):
        self.login()
        record_id, first = self.publish_new(WITH_PARTS)
        iri = first["variable_uri"]
        latest = self.latest(record_id)
        # The network names the parts after the variable's IRI; the record keeps the names the draft gave them.
        self.assertEqual(named_after_a_variable(Graph().parse(data=latest["turtle"], format="turtle")),
                         [iri, f"{iri}#hasObjectOfInterest", f"{iri}#hasObjectOfInterest-numerator"])
        self.assertTrue(latest["mark_holds"])

        # Opening it records the network's version as metadata, so the mark still holds ...
        opened = self.step(record_id, type="metadata", version=0, turtle=latest["turtle"])
        self.assertEqual(opened.status_code, 201, opened.text)
        self.assertEqual([v["kind"] for v in self.summary(record_id)["versions"]], ["imported", "metadata"])
        self.assertTrue(self.latest(record_id)["mark_holds"])
        # ... and it publishes as a new version without being marked again.
        second = self.publish(record_id, latest["turtle"], replaces=first["nanopub_url"])
        self.assertEqual(second["variable_uri"], iri)

    def test_a_new_version_replaces_the_one_the_network_holds_even_when_made_elsewhere(self):
        self.login()
        record_id, first = self.publish_new()
        network().know(OTHER_HEAD)
        network().supersede(first["nanopub_url"], OTHER_HEAD)
        nanopub_network.clear_cache()
        [entry] = self.listed()["publications"]
        self.assertEqual((entry["network"]["head"], entry["network"]["updated_elsewhere"]), (OTHER_HEAD, True))

        self.publish(record_id, PREPARED, replaces=OTHER_HEAD)
        self.assertEqual([str(o) for o in self.published[-1].pubinfo.objects(None, NPX.supersedes)], [OTHER_HEAD])

    def test_an_update_is_refused_when_it_is_not_the_current_version_or_there_is_none(self):
        self.login()
        record_id, first = self.publish_new()
        second = self.publish(record_id, PREPARED, replaces=first["nanopub_url"])
        self.assertEqual(len(self.published), 2)

        stale = self.publish(record_id, PREPARED, replaces=first["nanopub_url"], status=409)
        self.assertEqual(stale["detail"]["reason"], "newer_version")
        network().know(OTHER_HEAD)
        network().know(SECOND_HEAD)
        network().supersede(second["nanopub_url"], OTHER_HEAD)
        network().supersede(second["nanopub_url"], SECOND_HEAD)
        self.assertEqual(self.publish(record_id, PREPARED, status=409)["detail"]["reason"], "forked")
        network().retract(OTHER_HEAD)
        network().retract(SECOND_HEAD)
        self.assertEqual(self.publish(record_id, PREPARED, status=409)["detail"]["reason"], "retracted")
        self.assertEqual(self.latest(record_id, status=409)["detail"]["reason"], "retracted")
        self.assertEqual(len(self.published), 2)  # nothing more was published

    def test_an_update_waits_for_a_network_it_cannot_ask_and_a_first_publication_does_not_ask(self):
        self.login()
        network().down = "query"
        record_id, first = self.publish_new()  # a first publication asks the network nothing
        refused = self.publish(record_id, PREPARED, status=502)
        self.assertEqual((refused["detail"]["source"], refused["detail"]["service"]), ("nanopub_network", "query"))
        self.assertEqual(len(self.published), 1)
        self.assertEqual(self.latest(record_id, status=502)["detail"]["source"], "nanopub_network")
        [failed] = [e for e in self.audit("nanopub.publish") if e["status_code"] == 502]
        self.assertIn("isn't answering", failed["error"])

    def test_a_registry_that_does_not_take_the_nanopublication_is_the_networks_problem(self):
        self.login()
        record_id = self.start(PREPARED)
        self.mark(record_id, 0)
        refused = requests.Response()
        refused.status_code = 400
        self.publish_error = requests.HTTPError("bad nanopub", response=refused)
        answer = self.publish(record_id, PREPARED, status=502)
        self.assertEqual((answer["detail"]["service"], answer["detail"]["reason"]), ("registry", "rejected"))
        self.assertEqual(self.rows("SELECT * FROM record_events WHERE type = 'publish'"), [])


class WaitingTests(PublishingTestCase):
    index_on_publish = False  # the network has not indexed what was just published

    def test_a_variable_just_published_is_waiting_and_can_get_a_new_version_at_once(self):
        self.login()
        record_id, first = self.publish_new()
        [entry] = self.listed()["publications"]
        self.assertEqual(entry["network"]["status"], "waiting")
        latest = self.latest(record_id)
        self.assertEqual((latest["status"], latest["head"]), ("waiting", first["nanopub_url"]))
        self.publish(record_id, PREPARED, replaces=first["nanopub_url"])
        self.assertEqual([str(o) for o in self.published[-1].pubinfo.objects(None, NPX.supersedes)], [first["nanopub_url"]])


class ListTests(PublishingTestCase):
    def test_the_list_holds_only_the_accounts_own_variables_newest_first(self):
        self.login()
        first, _ = self.publish_new()
        second, _ = self.publish_new(EDITED)
        self.as_user("alice")
        theirs, _ = self.publish_new()
        self.assertEqual([e["record_id"] for e in self.listed()["publications"]], [theirs])
        self.as_user("bob")
        listed = self.listed()
        self.assertEqual([e["record_id"] for e in listed["publications"]], [second, first])
        self.assertEqual([e["label"] for e in listed["publications"]], ["dissolved oxygen in water"] * 2)
        self.assertIsNone(listed["network_problem"])

    def test_a_variable_with_labels_in_several_languages_is_named_by_the_one_the_page_shows(self):
        self.login()
        record_id, _ = self.publish_new(PREPARED.replace(
            'rdfs:label "dissolved oxygen in water" ;',
            '<http://www.w3.org/2004/02/skos/core#prefLabel> "Sauerstoff im Wasser"@de ;\n'
            '    rdfs:label "oxygène dans l’eau"@fr , "zuurstof in water"@nl , "oxygen in water"@en ;',
        ))

        nanopub = self.published[-1]
        [own] = nanopub.pubinfo.objects(URIRef(nanopub.source_uri), RDFS.label)
        [entry] = self.listed()["publications"]
        self.assertEqual([str(own), entry["label"], self.latest(record_id)["label"]], ["oxygen in water"] * 3)

    def test_the_list_still_comes_back_when_the_network_cannot_be_asked(self):
        self.login()
        record_id, _ = self.publish_new()
        nanopub_network.clear_cache()
        network().down = "query"
        listed = self.listed()
        self.assertEqual([(e["record_id"], e["network"]["status"]) for e in listed["publications"]], [(record_id, "unknown")])
        self.assertEqual((listed["network_problem"]["service"], listed["network_problem"]["reason"]), ("query", "unreachable"))

    def test_a_retracted_variable_stays_listed_as_retracted(self):
        self.login()
        record_id, first = self.publish_new()
        network().retract(first["nanopub_url"])
        nanopub_network.clear_cache()
        [entry] = self.listed()["publications"]
        self.assertEqual((entry["record_id"], entry["network"]["status"]), (record_id, "retracted"))


class ResolveTests(PublishingTestCase):
    def test_a_link_says_whose_variable_it_is(self):
        self.login()
        record_id, first = self.publish_new()
        np_uri, iri = first["nanopub_url"], first["variable_uri"]
        for reference in (np_uri, iri, code_of(np_uri),
                          f"https://nanodash.knowledgepixels.com/explore?7&id={np_uri}&context=https://w3id.org/spaces/I-ADOPT"):
            with self.subTest(reference=reference):
                found = self.resolve(reference)
                self.assertEqual((found["relation"], found["record_id"], found["status"], found["head"]),
                                 ("yours", record_id, "current", np_uri))
        self.assertEqual(variables_of(self.resolve(np_uri)["turtle"]), [iri])

        unowned = signed()
        network().publish(unowned)
        theirs = signed_turtle(PREPARED, other_profile())
        network().publish(theirs)
        self.assertEqual(self.resolve(unowned.source_uri)["relation"], "unowned")
        self.assertEqual(self.resolve(theirs.source_uri)["relation"], "another_key")
        network().retract(unowned.source_uri)
        gone = self.resolve(unowned.source_uri)
        self.assertEqual((gone["status"], gone["head"]), ("retracted", None))
        self.assertTrue(gone["turtle"])  # a retracted variable can still be copied

        self.as_user("alice")
        other = self.resolve(np_uri)
        self.assertEqual((other["relation"], other["record_id"]), ("another_account", None))

    def test_a_retracted_variable_is_copied_from_its_newest_version(self):
        self.login()
        record_id, first = self.publish_new()
        edited = EDITED.replace(str(DRAFT_IRI), first["variable_uri"])
        self.step(record_id, type="edit", version=0, turtle=edited)
        self.mark(record_id, 1)
        second = self.publish(record_id, edited, replaces=first["nanopub_url"])
        network().retract(second["nanopub_url"])
        # The variable's IRI names its first nanopublication; the copy is of the version that was retracted.
        found = self.resolve(first["variable_uri"])
        self.assertEqual((found["status"], found["relation"], found["record_id"]), ("retracted", "yours", record_id))
        self.assertIn('"sea water"', found["turtle"])

    def test_a_link_the_network_does_not_know_or_that_names_nothing_is_refused(self):
        self.login()
        unknown = self.resolve(UNKNOWN, status=404)
        self.assertEqual((unknown["detail"]["source"], unknown["detail"]["reason"]), ("nanopub_network", "not_found"))
        self.assertEqual(self.resolve("air temperature", status=400)["detail"], publications_router.NOT_A_LINK)
        self.assertEqual(self.resolve("https://[w3id.org/np/RA", status=400)["detail"], publications_router.NOT_A_LINK)
        network().down = "registry"
        nanopub = signed()
        network().know(nanopub.source_uri)
        self.assertEqual(self.resolve(nanopub.source_uri, status=502)["detail"]["service"], "registry")

    def test_a_variable_named_with_a_date_and_time_is_found_from_its_iri_or_its_nanodash_page(self):
        self.login()
        iri = f"{VARIABLE_BASE}20260316T134428-06"
        # Published twice from one draft, as before IRIs took the nanopublication's code; the later one was retracted.
        kept = signed(variable=URIRef(iri), created="2026-03-16T13:44:28Z")
        again = signed(variable=URIRef(iri), created="2026-03-16T13:45:20Z")
        network().publish(kept, date="2026-03-16T13:44:34.919Z")
        network().publish(again, date="2026-03-16T13:45:25.000Z")
        network().retract(again.source_uri)
        network().variables = [kept.source_uri]
        code, out = run_cli("publications", "adopt", "--username", "alice", "--apply")
        self.assertEqual(code, 0, out)

        self.as_user("alice")
        [entry] = self.listed()["publications"]
        page = f"https://nanodash.knowledgepixels.com/explore?id={iri}&context=https://w3id.org/spaces/I-ADOPT"
        for reference in (iri, page):
            with self.subTest(reference=reference):
                found = self.resolve(reference)
                self.assertEqual(
                    (found["relation"], found["record_id"], found["status"], found["nanopub_uri"], found["variable_uri"]),
                    ("yours", entry["record_id"], "current", kept.source_uri, iri),
                )
        # Published twice and both retracted: the newest is the one to copy.
        gone = f"{VARIABLE_BASE}20260327T055111-57"
        first = signed(variable=URIRef(gone), created="2026-03-27T05:51:28Z")
        last = signed(variable=URIRef(gone), created="2026-03-27T08:19:44Z")
        for nanopub, date in ((first, "2026-03-27T05:51:28.000Z"), (last, "2026-03-27T08:19:44.000Z")):
            network().publish(nanopub, date=date)
            network().retract(nanopub.source_uri)
        found = self.resolve(gone)
        self.assertEqual((found["status"], found["nanopub_uri"]), ("retracted", last.source_uri))

        unknown = self.resolve(f"{VARIABLE_BASE}20260101T000000-01", status=404)
        self.assertEqual((unknown["detail"]["source"], unknown["detail"]["reason"]), ("nanopub_network", "not_found"))


class RetractTests(PublishingTestCase):
    def test_the_owner_retracts_the_current_version_and_nobody_else_can(self):
        self.login()
        record_id, first = self.publish_new()
        self.as_user("alice")
        self.retract(record_id, status=404)
        self.as_user("bob")

        answer = self.retract(record_id)
        retraction = self.published[-1]
        self.assertEqual([str(o) for o in retraction.assertion.objects(None, NPX.retracts)], [first["nanopub_url"]])
        self.assertEqual(answer["retracted_nanopub_url"], first["nanopub_url"])
        self.assertEqual(self.retract(record_id, status=409)["detail"]["reason"], "retracted")
        [entry] = self.listed()["publications"]
        self.assertEqual(entry["network"]["status"], "retracted")
        [done] = [e for e in self.audit("nanopub.retract") if e["status_code"] == 200]
        self.assertEqual(json.loads(done["metadata"])["record_id"], record_id)

    def test_a_variable_that_would_retract_or_replace_someone_elses_is_refused(self):
        self.login()
        record_id, first = self.publish_new()
        self.as_user("alice")
        for word in (NPX.retracts, NPX.invalidates, NPX.supersedes):
            with self.subTest(word=word):
                turtle = f"{PREPARED}\n<https://example.org/x> <{word}> <{first['nanopub_url']}> .\n"
                mine = self.start(turtle)
                self.mark(mine, 0)
                self.assertIn("Take that line out", self.publish(mine, turtle, status=400)["detail"])

        self.as_user("bob")
        self.assertEqual(self.latest(record_id)["head"], first["nanopub_url"])
        self.assertEqual(len(self.published), 1)

    def test_a_registry_that_does_not_take_the_retraction_is_the_networks_problem(self):
        self.login()
        record_id, _ = self.publish_new()
        self.publish_error = requests.ConnectionError("down")
        answer = self.retract(record_id, status=502)
        # The registry did not take it, and reading it back finds nothing: nobody can say more than that.
        self.assertEqual((answer["detail"]["source"], answer["detail"]["reason"]), ("nanopub_network", "unconfirmed"))


class RetractionOnItsWayTests(PublishingTestCase):
    network_shows_retractions = False  # the network has not indexed the retraction yet

    def test_a_retraction_on_its_way_stops_new_versions_and_a_second_retraction(self):
        self.login()
        record_id, first = self.publish_new()
        self.retract(record_id)
        self.assertEqual(network_support.head_of(first["nanopub_url"]), (first["nanopub_url"],))  # still current there
        nanopub_network.clear_cache()
        [entry] = self.listed()["publications"]
        self.assertEqual(entry["network"]["status"], "retracting")
        # A new version now would bring the retracted variable back.
        self.assertEqual(self.publish(record_id, PREPARED, status=409)["detail"]["reason"], "retracted")
        self.assertEqual(self.latest(record_id, status=409)["detail"]["reason"], "retracted")
        self.assertEqual(self.retract(record_id, status=409)["detail"]["message"], "This variable was already retracted.")
        self.assertEqual(len(self.published), 2)  # the publication and one retraction
        # A link to it no longer opens as a new version: it is withdrawn, so it can only be copied.
        found = self.resolve(first["variable_uri"])
        self.assertEqual((found["status"], found["head"], found["relation"]), ("retracted", None, "yours"))

    def test_an_admins_retraction_on_its_way_holds_back_the_owners_new_version_too(self):
        self.login()
        record_id, first = self.publish_new()
        self.as_user("admin", "admin-password")
        self.admin_retract(first["nanopub_url"])
        self.as_user("bob")
        nanopub_network.clear_cache()
        self.assertEqual(self.listed()["publications"][0]["network"]["status"], "retracting")
        self.assertEqual(self.publish(record_id, PREPARED, status=409)["detail"]["reason"], "retracted")


class RobustnessTests(PublishingTestCase):
    def test_a_nanodash_page_of_the_variable_opens_it(self):
        self.login()
        record_id, first = self.publish_new()
        page = f"https://nanodash.knowledgepixels.com/explore?id={first['variable_uri']}&context=https://w3id.org/spaces/I-ADOPT"
        found = self.resolve(page)
        self.assertEqual((found["relation"], found["record_id"], found["nanopub_uri"]), ("yours", record_id, first["nanopub_url"]))

    def test_a_second_press_while_the_first_runs_sends_nothing(self):
        self.login()
        record_id, _ = self.publish_new()
        with nanopub_network.only_one_send(f"record:{record_id}"):
            refused = self.publish(record_id, PREPARED, status=409)
            self.assertEqual(refused["detail"]["reason"], "in_progress")
            self.assertEqual(self.retract(record_id, status=409)["detail"]["reason"], "in_progress")
            # Retraction by link too, however the link is written: it names the same record.
            self.as_user("admin", "admin-password")
            first = str(self.published[0].source_uri)
            for link in (first, code_of(first)):
                self.assertEqual(self.admin_retract(link, status=409)["detail"]["reason"], "in_progress")
        self.assertEqual(len(self.published), 1)
        self.as_user("bob")
        self.retract(record_id)  # free again once the first has ended

    def test_sending_waits_only_so_long_for_the_registry(self):
        nanopub = signed_turtle(PREPARED)
        session = MagicMock()
        session.post.side_effect = requests.Timeout("fake registry: no answer")
        with patch.object(nanopub_network, "get_http_session", return_value=session), self.assertRaises(requests.Timeout):
            self.real_send(nanopub)
        self.assertEqual(session.post.call_args.kwargs["timeout"], nanopub_network.SEND_TIMEOUT_SECONDS)

    def test_a_publication_whose_answer_was_lost_counts_when_the_registry_has_it(self):
        self.login()
        record_id = self.start(PREPARED)
        self.mark(record_id, 0)
        self.answer_lost = "arrived"
        published = self.publish(record_id, PREPARED)
        [recorded] = self.rows("SELECT nanopub_uri FROM record_events WHERE type = 'publish'")
        self.assertEqual(recorded["nanopub_uri"], published["nanopub_url"])
        # Lost and not stored: nobody can say whether it arrived, and the record holds nothing new.
        other = self.start(EDITED)
        self.mark(other, 0)
        self.answer_lost = "gone"
        answer = self.publish(other, EDITED, status=502)
        self.assertEqual((answer["detail"]["service"], answer["detail"]["reason"]), ("registry", "unconfirmed"))
        self.assertIn("Open https://w3id.org/np/RA", answer["detail"]["message"])
        self.assertEqual(len(self.rows("SELECT * FROM record_events WHERE type = 'publish'")), 1)

    def test_a_new_version_needs_a_publication_of_the_record_and_a_head_this_service_signed(self):
        self.login()
        record_id = self.start(PREPARED)
        self.mark(record_id, 0)
        self.assertEqual(self.publish(record_id, PREPARED, replaces=OTHER_HEAD, status=409)["detail"]["reason"], "not_published")
        first = self.publish(record_id, PREPARED)
        # After a change of the service's key, the network would not count a new version as one.
        with patch.object(nanopub_network, "service_public_key", lambda: other_profile().public_key):
            refused = self.publish(record_id, PREPARED, replaces=first["nanopub_url"], status=409)
        self.assertEqual(refused["detail"]["reason"], "another_key")
        self.assertEqual(len(self.published), 1)

    def test_a_creator_without_a_public_name_is_refused_as_the_persons_to_fix(self):
        self.login()
        record_id = self.start(PREPARED)
        self.mark(record_id, 0)
        no_name = "No public creator name could be resolved from the selected ORCID. Use an ORCID with a public name."
        with patch.object(nanopub_service, "resolve_creator_metadata", side_effect=RuntimeError(no_name)):
            self.assertEqual(self.publish(record_id, PREPARED, status=400)["detail"], no_name)
        self.assertEqual(self.published, [])
        self.assertEqual([e["status_code"] for e in self.audit("nanopub.publish")], [400])

    def test_an_orcid_outage_is_answered_as_orcids_to_try_again(self):
        self.login()
        published_id, published = self.publish_new()
        record_id = self.start(PREPARED)
        self.mark(record_id, 0)
        outage = OrcidUnavailable()
        with patch.object(nanopub_service, "resolve_creator_metadata", side_effect=outage):
            self.assertEqual(self.publish(record_id, PREPARED, status=502)["detail"], str(outage))
            self.assertEqual(self.retract(published_id, status=502)["detail"], str(outage))
            self.as_user("admin", "admin-password")
            self.assertEqual(self.admin_retract(published["nanopub_url"], status=502)["detail"], str(outage))
        self.assertEqual(len(self.published), 1)
        self.assertEqual(sorted(e["status_code"] for e in self.audit("nanopub.publish")), [200, 502])
        self.assertEqual([e["status_code"] for e in self.audit("nanopub.retract")], [502, 502])

    def test_the_owners_retraction_is_audited_whatever_happens(self):
        self.login()
        record_id, _ = self.publish_new()
        self.retract("0123456789abcdef", status=404)
        with patch.object(nanopub_service, "resolve_creator_metadata", side_effect=RuntimeError("A creator ORCID is required.")):
            self.assertEqual(self.retract(record_id, status=400)["detail"], "A creator ORCID is required.")
        with patch.object(publications_router, "build_retraction_nanopub", side_effect=ValueError("bad signature")):
            self.assertIn("bad signature", self.retract(record_id, status=500)["detail"])
        self.assertEqual(sorted(e["status_code"] for e in self.audit("nanopub.retract")), [400, 404, 500])

    def test_an_admin_retracts_by_link_the_current_version_of_the_variable(self):
        self.login()
        record_id, first = self.publish_new()
        second = self.publish(record_id, PREPARED, replaces=first["nanopub_url"])
        self.as_user("admin", "admin-password")
        # The variable's IRI names its first version, which the second replaced: the second is retracted.
        answer = self.admin_retract(first["variable_uri"])
        self.assertEqual(answer["retracted_nanopub_url"], second["nanopub_url"])
        self.assertEqual(self.admin_retract(first["nanopub_url"], status=409)["detail"]["reason"], "retracted")
        self.as_user("bob")
        self.assertEqual(self.listed()["publications"][0]["network"]["status"], "retracted")

    def test_an_admin_retracts_by_link_only_what_the_registry_shows_signed_with_the_services_key(self):
        self.login()
        theirs = network().publish(signed_turtle(PREPARED, other_profile()))
        self.as_user("admin", "admin-password")
        self.assertIn("not signed with the key currently configured", self.admin_retract(theirs, status=400)["detail"])
        registry = settings.nanopub_publish_server.rstrip("/") + "/" + code_of(theirs) + ".trig"
        self.assertIn(registry, network().requests)
        self.assertEqual(self.admin_retract("https://[w3id.org/np/RA", status=400)["detail"],
                         nanopub_service.UNSUPPORTED_REFERENCE)
        # A well-formed link the network does not have is named so, not as an outage.
        self.assertEqual(self.admin_retract(OTHER_HEAD, status=502)["detail"]["reason"], "not_found")
        self.assertEqual(self.published, [])

    def test_the_agent_intro_is_read_from_the_registry_with_a_time_out(self):
        intro = Nanopub(assertion=Graph().add((URIRef(AGENT), RDFS.label, Literal("I-ADOPT service"))), conf=conf())
        intro.provenance.add((intro.assertion.identifier, PROV.wasAttributedTo, URIRef(f"https://orcid.org/{ORCID_ID}")))
        intro.pubinfo.add((intro.metadata.namespace[""], NPX.introduces, URIRef(AGENT)))
        intro.sign()
        network().publish(intro)
        registry = settings.nanopub_publish_server.rstrip("/") + "/" + code_of(intro.source_uri) + ".trig"
        with patch.object(settings, "nanopub_agent_intro_uri", intro.source_uri), \
                patch.object(nanopub_service, "_nanopub_agent_uri_cache", None), \
                patch.object(nanopub_service, "_nanopub_agent_label_cache", None):
            network().timeout = "registry"
            with self.assertRaises(nanopub_network.NetworkProblem):
                read_agent_uri()
            network().timeout = None
            self.assertEqual(read_agent_uri(), AGENT)
            self.assertEqual(read_agent_uri(), AGENT)  # read once it is known
        self.assertEqual(network().requests.count(registry), 2)


class AdoptionTests(PublishingTestCase):
    def test_adopt_lists_then_attaches_the_variables_no_record_holds(self):
        self.login()
        _, mine = self.publish_new()
        older = [signed(variable=URIRef(f"{VARIABLE_BASE}2026061{n}T120000-0{n}")) for n in (1, 2)]
        for nanopub in older:
            network().publish(nanopub, date="2026-06-18T14:11:29.275Z")
        network().variables = [*(n.source_uri for n in older), mine["nanopub_url"]]

        code, out = run_cli("publications", "adopt", "--username", "alice")
        self.assertEqual(code, 0, out)
        self.assertIn("2 variables would go under alice", out)
        self.assertEqual(self.rows("SELECT * FROM record_items WHERE user_id = ?", self.alice["id"]), [])

        code, out = run_cli("publications", "adopt", "--username", "alice", "--apply")
        self.assertEqual(code, 0, out)
        self.assertIn("Attached 2 of 2 variables to alice", out)
        self.assertEqual(run_cli("publications", "adopt", "--username", "alice")[1].strip(),
                         "Every variable this service signed is in a record. Nothing to attach.")

        self.as_user("alice")
        listed = self.listed()["publications"]
        self.assertEqual(sorted(e["publications"][0]["nanopub_uri"] for e in listed), sorted(n.source_uri for n in older))
        self.assertEqual({e["network"]["status"] for e in listed}, {"current"})
        self.assertEqual({e["publications"][0]["published_at"][:10] for e in listed}, {"2026-11-27"})
        latest = self.latest(listed[0]["record_id"])  # an attached variable can get a new version like any other
        self.assertEqual(latest["head"], listed[0]["publications"][0]["nanopub_uri"])

        summary, jsonld = self.export()
        attached = [row for row in summary if row["username"] == "alice"]
        self.assertEqual([row["started from"] for row in attached], ["attached after publication"] * 2)
        notes = [g["steps"][0].get("note") for g in jsonld if g["creator"]["username"] == "alice"]
        self.assertEqual(notes, [ADOPTED_NOTE] * 2)

    def export(self) -> Tuple[List[Dict[str, str]], List[Dict[str, Any]]]:
        from app.record_export import write_export

        conn = sqlite3.connect(self.store.db_path)
        conn.row_factory = sqlite3.Row
        target = io.BytesIO()
        try:
            write_export(conn, target, exported_at=datetime(2026, 11, 29, tzinfo=timezone.utc))
        finally:
            conn.close()
        with zipfile.ZipFile(io.BytesIO(target.getvalue())) as archive:
            summary = list(csv.DictReader(io.StringIO(archive.read("summary.csv").decode("utf-8"))))
            jsonld = json.loads(archive.read("records.jsonld"))["@graph"]
        return summary, jsonld
