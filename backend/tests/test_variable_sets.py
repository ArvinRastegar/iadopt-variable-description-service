"""Variable sets: an admin publishes one, and everyone chooses from the current ones (issue 42).

The nanopub network is the fake of ``network_support``; signing runs with the real library and keys made in memory.
Nothing is published: sending only signs the nanopublication and hands it to the fake network.
"""

from __future__ import annotations

from typing import Any, Dict, List
from unittest.mock import patch

import requests
from nanopub.namespaces import NPX, NTEMPLATE
from rdflib import Dataset, Graph, Literal, URIRef
from rdflib.namespace import DCTERMS, PROV, RDF, RDFS
from test_publications import PublishingTestCase, network, other_profile
from test_records import PREPARED
from test_variable_ids import DRAFT_IRI, ORCID_ID, VARIABLE_BASE, code_of, profile

from app.core.config import settings
from app.routers import nanopub as nanopub_router
from app.routers import publications as publications_router
from app.routers import variable_sets as variable_sets_router
from app.services import nanopub_network, nanopub_service
from app.services.orcid import OrcidUnavailable

VARIABLE_SET = URIRef("https://w3id.org/iadopt/ont/VariableSet")
FAIR_DIGITAL_OBJECT = URIRef("https://w3id.org/fdof/ontology#FAIRDigitalObject")
DECLARED_BY = URIRef("https://w3id.org/fair/fip/terms/declared-by")
MEMBER_OF = URIRef("http://purl.obolibrary.org/obo/RO_0002350")
COMMUNITY = "https://example.org/communities#soil"
SOIL = {"label": "Soil variables", "description": "Variables that describe soil and its properties.", "declared_by": COMMUNITY}
QUERY_SERVICE = """
prefix npa: <http://purl.org/nanopub/admin/> prefix npx: <http://purl.org/nanopub/x/>
prefix np: <http://www.nanopub.org/nschema#> prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>
prefix iop: <https://w3id.org/iadopt/ont/> prefix : <https://example.org/>
prefix dct: <http://purl.org/dc/terms/> prefix fip: <https://w3id.org/fair/fip/terms/>
npa:graph {
  :current npx:hasNanopubType iop:VariableSet ; npa:hasValidSignatureForPublicKey "ours" ; np:hasAssertion :a1 .
  :retracted npx:hasNanopubType iop:VariableSet ; npa:hasValidSignatureForPublicKey "ours" ; np:hasAssertion :a2 .
  :elsewhere npx:hasNanopubType iop:VariableSet ; npa:hasValidSignatureForPublicKey "theirs" ; np:hasAssertion :a3 .
  :retraction npx:invalidates :retracted ; npa:hasValidSignatureForPublicKey "ours" .
  :attempt npx:invalidates :current ; npa:hasValidSignatureForPublicKey "theirs" .
  :c1 npx:hasNanopubType fip:FAIR-Implementation-Community ; npa:hasValidSignatureForPublicKey "a" ; np:hasAssertion :g1 ; dct:created "2024-05-02T10:00:00Z" .
  :c2 npx:hasNanopubType fip:FAIR-Implementation-Community ; npa:hasValidSignatureForPublicKey "a" ; np:hasAssertion :g2 ; dct:created "2023-01-01T00:00:00Z" .
  :c3 npx:hasNanopubType fip:FAIR-Implementation-Community ; npa:hasValidSignatureForPublicKey "b" ; np:hasAssertion :g3 ; dct:created "2025-01-01T00:00:00Z" .
  :c4 npx:hasNanopubType fip:FAIR-Implementation-Community ; npa:hasValidSignatureForPublicKey "b" ; np:hasAssertion :g4 ; dct:created "2025-06-07T08:09:10Z" .
  :end npx:invalidates :c3 ; npa:hasValidSignatureForPublicKey "b" .
  :try npx:invalidates :c1 ; npa:hasValidSignatureForPublicKey "b" .
}
:g1 { :marine a fip:FAIR-Implementation-Community ; rdfs:label "Marine  planning" . :paper rdfs:label "A paper" }
:g2 { :marine a fip:FAIR-Implementation-Community ; rdfs:label "Earlier name" . :air a fip:FAIR-Implementation-Community ; rdfs:label "Air" }
:g3 { :gone a fip:FAIR-Implementation-Community ; rdfs:label "Gone" }
:g4 { :twin a fip:FAIR-Implementation-Community ; rdfs:label "marine planning" }
:h1 { :current np:hasAssertion :a1 } :a1 {
  :soil a iop:VariableSet ; rdfs:label "Soil" ; rdfs:comment "About soil." ; fip:declared-by :marine
}
:h2 { :retracted np:hasAssertion :a2 } :a2 { :old a iop:VariableSet ; rdfs:label "Old" ; rdfs:comment "Retracted." }
:h3 { :elsewhere np:hasAssertion :a3 } :a3 {
  :air a iop:VariableSet ; rdfs:label "Air" ; rdfs:comment "Another key's." .
  :soil a iop:VariableSet ; rdfs:label "Renamed" . :current np:hasAssertion :a2 , :a3 .
}
"""
"""What the query service holds about three sets and four communities, in the shape its ``full`` repository has. The set
of another key also claims the text of the current one."""


class VariableSetTests(PublishingTestCase):
    def setUp(self) -> None:
        super().setUp()
        patcher = patch.object(variable_sets_router, "get_nanopub_profile", lambda: profile())
        patcher.start()
        self.addCleanup(patcher.stop)
        network().communities = [{"community": COMMUNITY, "label": "Soil community", "date": "2024-05-02T10:00:00Z"}]
        self.as_user("admin", "admin-password")

    def query_service(self):
        """Answer the queries from :data:`QUERY_SERVICE` instead of the fake network, with a real SPARQL engine."""
        held = Dataset()
        held.parse(data=QUERY_SERVICE, format="trig")

        def answer(url, params, *, what):
            self.assertTrue(url.endswith("/repo/full"), url)  # `meta` holds no assertions
            return [{name: str(value) for name, value in row.asdict().items()} for row in held.query(params["query"])]

        return patch.object(nanopub_network, "_rows", answer)

    def create(self, status: int = 200, **changes: str) -> Dict[str, Any]:
        response = self.client.post("/api/variable-sets", json={**SOIL, "creator_orcid_id": ORCID_ID, **changes})
        self.assertEqual(response.status_code, status, response.text)
        return response.json()

    def sets(self) -> List[Dict[str, str]]:
        response = self.client.get("/api/variable-sets")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["sets"]

    def test_an_admin_publishes_a_set_that_everyone_can_choose(self):
        created = self.create(label="  Soil \u00a0 variables ")
        [nanopub] = self.published
        soil, creator = URIRef(created["uri"]), URIRef(f"https://orcid.org/{ORCID_ID}")
        self.assertEqual(created, {**SOIL, "uri": VARIABLE_BASE + code_of(nanopub.source_uri), "nanopub_url": nanopub.source_uri})
        [date] = nanopub.pubinfo.objects(URIRef(nanopub.source_uri), DCTERMS.created)
        # The set says what it is and nothing about its members, which name it themselves.
        self.assertEqual(set(nanopub.assertion), {
            (soil, RDF.type, FAIR_DIGITAL_OBJECT),
            (soil, RDF.type, VARIABLE_SET),
            (soil, RDFS.label, Literal(SOIL["label"])),
            (soil, RDFS.comment, Literal(SOIL["description"])),
            (soil, DECLARED_BY, URIRef(COMMUNITY)),
            (soil, DCTERMS.identifier, soil),
            (soil, DCTERMS.created, date),
            (soil, DCTERMS.creator, creator),
            (soil, PROV.wasAttributedTo, creator),
        })
        self.assertEqual(list(nanopub.pubinfo.objects(None, NPX.introduces)), [soil])
        self.assertEqual(list(nanopub.pubinfo.objects(URIRef(nanopub.source_uri), RDFS.label)), [Literal(SOIL["label"])])
        self.assertEqual(list(nanopub.provenance.objects(None, PROV.wasAttributedTo)), [creator])
        # The template the service names for a variable is not one a set follows.
        self.assertEqual(list(nanopub.pubinfo.objects(None, NTEMPLATE["wasCreatedFromTemplate"])), [])
        self.assertEqual([e["status_code"] for e in self.audit("nanopub.publish_set")], [200])
        self.as_user("bob")
        self.assertEqual(self.sets(), [created])

    def test_the_sets_come_by_name_and_only_from_this_services_key(self):
        water, air = self.create(label="Water"), self.create(label="air")
        theirs = nanopub_service.build_variable_set_nanopub(
            "Someone else's", "Made elsewhere.", COMMUNITY, other_profile(), ORCID_ID)
        theirs.sign()
        network().publish(theirs)
        self.assertEqual(self.sets(), [air, water])

    def test_the_query_finds_the_current_sets_of_one_key(self):
        with self.query_service():
            self.assertEqual(nanopub_network.variable_sets("ours"), [{
                "uri": "https://example.org/soil", "label": "Soil", "description": "About soil.",
                "nanopub_url": "https://example.org/current", "declared_by": "https://example.org/marine",
            }])

    def test_the_query_finds_the_current_communities_of_everybody(self):
        # One described again has its newest name, and two of the same name are told apart by their dates.
        with self.query_service():
            self.assertEqual(nanopub_network.communities(), [
                {"uri": "https://example.org/air", "label": "Air"},
                {"uri": "https://example.org/marine", "label": "Marine planning (published 2024-05-02 10:00)"},
                {"uri": "https://example.org/twin", "label": "marine planning (published 2025-06-07 08:09)"},
            ])

    def test_a_set_is_declared_by_one_of_the_published_communities(self):
        listed = self.client.get("/api/variable-sets/communities")
        self.assertEqual(listed.json(), {"communities": [{"uri": COMMUNITY, "label": "Soil community"}]})
        unknown = self.create(declared_by="https://example.org/communities#other", status=400)
        self.assertEqual(unknown["detail"], variable_sets_router.NO_COMMUNITY)
        self.assertEqual(self.published, [])

    def test_a_new_set_is_listed_before_the_network_shows_it_but_not_for_ever(self):
        self.index_on_publish = False
        clock = [1000.0]
        with patch.object(nanopub_network.time, "monotonic", side_effect=lambda: clock[0]):
            created = self.create()
            self.assertEqual(self.sets(), [created])
            clock[0] += nanopub_network.WAITING_SECONDS + 1
            self.assertEqual(self.sets(), [])
            network().know(created["nanopub_url"])
            self.assertEqual(self.sets(), [created])

    def test_a_retracted_set_leaves_the_list_at_once(self):
        self.network_shows_retractions = False
        created = self.create()
        self.assertEqual(self.admin_retract(created["uri"])["retracted_nanopub_url"], created["nanopub_url"])
        self.assertEqual(self.sets(), [])

    def test_the_network_decides_about_a_set_whose_retraction_got_no_answer(self):
        created = self.create()
        self.answer_lost = "gone"
        self.assertEqual(self.admin_retract(created["uri"], status=502)["detail"]["reason"], "unconfirmed")
        self.assertEqual(self.sets(), [created])
        network().retract(created["nanopub_url"])
        self.assertEqual(self.sets(), [])

    def test_two_sets_cannot_have_the_same_name(self):
        self.create()
        self.create(label="Moor-B\u00f6den")
        for same in ("soil VARIABLES", "Soil  variables", "Soil\u00a0variables", "Moor-Bo\u0308den",
                     # A zero-width space, a joiner, a mark, a filler, a control character, a wide letter and another
                     # hyphen: nobody sees the difference.
                     "Soil\u200b variables", "Moor-Bo\u200d\u0308den", "Soil\ufe0f variables", "Soil\u3164 variables",
                     "Soil\u0007 variables", "\uff33oil variables", "Moor\u2011B\u00f6den"):
            with self.subTest(ascii(same)):
                self.assertEqual(self.create(label=same, status=409)["detail"], variable_sets_router.SAME_NAME)
        self.assertEqual(len(self.published), 2)

    def test_a_name_is_published_without_the_characters_nobody_sees(self):
        self.assertEqual(self.create(label="\ufeffWater\ufe0f quality")["label"], "Water quality")
        persian = "\u0622\u0628\u200c\u0647\u0627"  # written with a joiner, which stays
        self.assertEqual(self.create(label=persian)["label"], persian)

    def test_a_set_needs_a_name_a_description_and_a_community_and_waits_for_the_one_being_sent(self):
        for unfit in ({"label": "  "}, {"label": "\u001c"}, {"label": "\u200d\u3164"}, {"label": "a" * 121},
                      {"description": "  "}, {"declared_by": ""}):
            self.create(status=422, **unfit)
        with nanopub_network.only_one_send("variable-set"):
            self.assertEqual(self.create(status=409)["detail"]["message"], variable_sets_router.STILL_SENDING)
        self.assertEqual(self.published, [])

    def test_what_the_network_does_not_do_is_named_as_the_networks_and_audited(self):
        network().down = "query"
        for path in ("/api/variable-sets", "/api/variable-sets/communities"):
            self.assertEqual(self.client.get(path).json()["detail"]["source"], "nanopub_network")
        self.assertEqual(self.create(status=502)["detail"]["reason"], "unreachable")
        network().down = None
        refused = requests.Response()
        refused.status_code = 400
        self.publish_error = requests.HTTPError("bad nanopub", response=refused)
        self.assertEqual(self.create(status=502)["detail"]["reason"], "rejected")
        self.publish_error, self.answer_lost = None, "gone"
        lost = self.create(status=502)["detail"]
        self.assertEqual(lost["reason"], "unconfirmed")
        self.assertIn("whether the variable set arrived. Open https://w3id.org/np/RA", lost["message"])
        self.assertEqual(self.sets(), [])
        self.answer_lost = "arrived"
        created = self.create()
        self.assertEqual(self.sets(), [created])
        self.assertEqual([e["status_code"] for e in self.audit("nanopub.publish_set")], [200, 502, 502, 502])

    def test_an_outage_of_orcid_is_named_and_audited(self):
        with patch.object(nanopub_network, "service_public_key", side_effect=OrcidUnavailable):
            response = self.client.get("/api/variable-sets")
            self.assertEqual((response.status_code, response.json()), (502, {"detail": str(OrcidUnavailable())}))
            self.assertEqual(self.create(status=502), response.json())
        self.assertEqual([e["status_code"] for e in self.audit("nanopub.publish_set")], [502])
        self.assertEqual(self.published, [])

    def test_a_creator_the_admin_can_fix_is_a_400_and_missing_signing_a_500(self):
        with patch.object(nanopub_service, "resolve_creator_metadata", side_effect=RuntimeError("No public creator name.")):
            self.assertEqual(self.create(status=400)["detail"], "No public creator name.")
        unset = RuntimeError("Missing nanopub publishing configuration: NANOPUB_PRIVATE_KEY")
        with patch.object(variable_sets_router, "get_nanopub_profile", side_effect=unset), \
                patch.object(nanopub_network, "service_public_key", side_effect=unset):
            self.assertEqual(self.sets(), [])  # a service that cannot sign has published none
            self.assertEqual(self.create(status=500)["detail"], str(unset))
        self.assertEqual(self.published, [])

    def test_a_variable_that_joins_a_set_is_published_with_it_once_that_version_is_the_best(self):
        soil = self.create()["uri"]
        self.as_user("bob")
        record_id = self.start(PREPARED)
        self.mark(record_id, 0)
        joined = Graph().parse(data=PREPARED, format="turtle").add((DRAFT_IRI, MEMBER_OF, URIRef(soil))).serialize(format="turtle")
        self.assertEqual(self.publish(record_id, joined, status=409)["detail"][:4], "This")
        step = self.step(record_id, type="edit", version=0, turtle=joined, changes=[])
        self.mark(record_id, step.json()["version"])
        published = self.publish(record_id, joined)
        self.assertEqual(list(self.published[-1].assertion.triples((None, MEMBER_OF, None))),
                         [(URIRef(published["variable_uri"]), MEMBER_OF, URIRef(soil))])
        # A set names no template; a variable still names the service's.
        self.assertEqual(list(self.published[-1].pubinfo.objects(None, NTEMPLATE["wasCreatedFromTemplate"])),
                         [URIRef(settings.nanopub_template_uri)])

    def test_nobody_adds_a_set_to_the_list_by_publishing_a_variable(self):
        self.as_user("bob")
        both = Graph().parse(data=PREPARED, format="turtle").add((DRAFT_IRI, RDF.type, VARIABLE_SET)).serialize(format="turtle")
        record_id = self.start(both)
        self.mark(record_id, 0)
        self.assertEqual(self.publish(record_id, both, status=400)["detail"], nanopub_router.DESCRIBES_A_SET)
        self.assertEqual(self.published, [])
        self.assertEqual([e["status_code"] for e in self.audit("nanopub.publish")], [400])

    def test_a_link_to_a_set_opens_no_variable(self):
        created = self.create()
        for link in (created["uri"], created["nanopub_url"]):
            self.assertEqual(self.resolve(link, status=400)["detail"], publications_router.NOT_A_VARIABLE)
