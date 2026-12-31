"""Nanopublication signing, publishing, and retraction (security-sensitive).

Owns the signing ``Profile`` (built from ``NANOPUB_PRIVATE_KEY`` / ``_PUBLIC_KEY``),
the software-agent URI/label resolution, the publish-metadata assembly, and the
retraction nanopub construction plus its key-ownership guard.

SECURITY: this module loads the private signing key and builds publications that
write IRREVERSIBLY to the public nanopub registry. Key handling is isolated here.

Depends on ``core.text``, ``core.config``, and ``services.orcid``.
"""

from __future__ import annotations

import re
import urllib.parse
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from nanopub import Nanopub, NanopubConf, Profile
from nanopub.namespaces import NPX, NTEMPLATE
from rdflib import Graph, Literal, URIRef
from rdflib.namespace import DCTERMS, FOAF, PROV, RDF, RDFS, SKOS, XSD

from ..core.config import settings
from ..core.text import normalize_text
from . import nanopub_network
from .orcid import lookup_orcid_display_name, normalize_orcid, resolve_creator_metadata
from .rdf_ttl import ARTIFACT_CODE_PLACEHOLDER, DRAFT_VARIABLE_URI, shown_label, variable_part_fragment

IADOPT_VARIABLE_CLASS = URIRef("https://w3id.org/iadopt/ont/Variable")

NEW_VARIABLE_URI = URIRef(DRAFT_VARIABLE_URI)
"""The IRI a record's first publication gives its variable, ``https://w3id.org/iadopt/variable/<artifact code>``
once signed: opaque and never the same twice, and it names the nanopublication that introduced it."""

NEW_SET_URI = NEW_VARIABLE_URI
"""The IRI a new variable set gets: made like a variable's, so that it opens the nanopublication in the same way."""

FAIR_DIGITAL_OBJECT = URIRef("https://w3id.org/fdof/ontology#FAIRDigitalObject")
DECLARED_BY = URIRef("https://w3id.org/fair/fip/terms/declared-by")
"""From a variable set to the community that declares it."""

SET_PREFIXES = {
    "iop": "https://w3id.org/iadopt/ont/",
    "fdof": "https://w3id.org/fdof/ontology#",
    "fip": "https://w3id.org/fair/fip/terms/",
}
"""The short names people know these vocabularies by, for reading a set's nanopublication."""

# Lazily-resolved, process-wide caches.
_nanopub_profile: Optional[Profile] = None
_nanopub_agent_uri_cache: Optional[str] = None
_nanopub_agent_label_cache: Optional[str] = None


def normalize_env_multiline(value: Optional[str]) -> Optional[str]:
    r"""Turn ``\n`` escapes in a ``.env`` value into real newlines before key parsing.

    Args:
        value: Raw env value or ``None``.

    Returns:
        The de-escaped, stripped value, or ``None``.
    """
    if value is None:
        return None
    return value.strip().replace("\\n", "\n")


def normalize_nanopub_key(value: Optional[str]) -> Optional[str]:
    """Normalize a PEM block or base64 body to the base64 form ``nanopub-py`` expects.

    Tolerates surrounding quotes (Portainer/Swarm pass values verbatim) and strips
    PEM armor lines.

    Args:
        value: The raw key value from the environment.

    Returns:
        The concatenated base64 key body, or ``None`` if empty.
    """
    normalized = normalize_env_multiline(value)
    if not normalized:
        return None

    # python-dotenv strips surrounding quotes from `.env` values, but Portainer/Swarm pass environment
    # values verbatim. Drop any quotes that were copied along with the key so the PEM armor below is
    # still recognized (otherwise the markers stay glued to the base64 body and decoding fails).
    normalized = normalized.strip()
    while len(normalized) >= 2 and normalized[0] == normalized[-1] and normalized[0] in ("'", '"'):
        normalized = normalized[1:-1].strip()

    lines = [line.strip() for line in normalized.splitlines() if line.strip()]
    if not lines:
        return None

    # Strip PEM armor wherever it appears, tolerating stray characters left around the markers.
    lines = [line for line in lines if "-----BEGIN " not in line and "-----END " not in line]

    return "".join(lines)


def get_nanopub_profile() -> Profile:
    """Build (once) and return the signing profile from the configured key + ORCID.

    Returns:
        The cached ``nanopub.Profile``.

    Raises:
        RuntimeError: If required signing configuration is missing, or no signing
            name can be resolved.

    Side effects:
        May read the agent-intro nanopub (:func:`get_nanopub_agent_uri`) and/or perform an ORCID lookup, whose
        ``OrcidUnavailable`` passes through when ORCID gives no answer for the signing ORCID.
    """
    global _nanopub_profile

    if _nanopub_profile is None:
        missing = []
        if not settings.nanopub_private_key:
            missing.append("NANOPUB_PRIVATE_KEY")
        if not settings.nanopub_orcid_id:
            missing.append("NANOPUB_ORCID_ID")
        if missing:
            raise RuntimeError(f"Missing nanopub publishing configuration: {', '.join(missing)}")

        agent_uri = get_nanopub_agent_uri()
        signing_uri = agent_uri or normalize_orcid(settings.nanopub_orcid_id)
        signing_name = get_nanopub_agent_label() if agent_uri else lookup_orcid_display_name(signing_uri)
        if not signing_name:
            raise RuntimeError(
                "No signing profile name is available from the configured software-agent intro or ORCID."
            )

        _nanopub_profile = Profile(
            # `nanopub-py` names this argument `orcid_id`, but it writes it directly to `npx:signedBy`.
            # When the private/public key pair belongs to the service, the signer URI must be the service URI.
            orcid_id=signing_uri,  # type: ignore[arg-type]  # validated non-None above via missing-config check
            name=signing_name,
            private_key=normalize_nanopub_key(settings.nanopub_private_key),
            public_key=normalize_nanopub_key(settings.nanopub_public_key),
        )

    return _nanopub_profile


def get_nanopub_agent_uri() -> Optional[str]:
    """Resolve and cache the software-agent concept URI from its introduction nanopub.

    Returns:
        The agent concept URI, or ``None`` if no intro URI is configured.

    Raises:
        RuntimeError: If the configured intro is no nanopublication reference or introduces no concept.

    Side effects:
        Reads the introduction nanopub from the registry (``NANOPUB_PUBLISH_SERVER``) with
        :func:`nanopub_network.read_nanopub`, which has a time-out, until it is resolved; its ``NetworkProblem``
        passes through, and the next request asks again.
    """
    global _nanopub_agent_uri_cache, _nanopub_agent_label_cache

    if _nanopub_agent_uri_cache:
        return _nanopub_agent_uri_cache

    if not settings.nanopub_agent_intro_uri:
        return None

    intro_nanopub = nanopub_network.read_nanopub(normalize_target_nanopub_uri(settings.nanopub_agent_intro_uri))
    introduced_concept = intro_nanopub.introduces_concept
    if introduced_concept is None:
        raise RuntimeError(
            "Configured NANOPUB_AGENT_INTRO_URI does not introduce a concept. "
            "Provide a valid introduction nanopub for the software agent."
        )

    _nanopub_agent_uri_cache = str(introduced_concept)
    concept_ref = URIRef(_nanopub_agent_uri_cache)
    for graph in (intro_nanopub.assertion, intro_nanopub.pubinfo, intro_nanopub.rdf):
        for predicate in (RDFS.label, SKOS.prefLabel, FOAF.name):
            label = graph.value(concept_ref, predicate)
            if label and str(label).strip():
                _nanopub_agent_label_cache = str(label).strip()
                return _nanopub_agent_uri_cache
    return _nanopub_agent_uri_cache


def get_nanopub_agent_label() -> Optional[str]:
    """Return the software-agent label, falling back to a slug of its URI.

    Returns:
        The label, or ``None`` if no agent URI is configured.
    """
    agent_uri = get_nanopub_agent_uri()
    if not agent_uri:
        return None
    if _nanopub_agent_label_cache:
        return _nanopub_agent_label_cache
    slug = urllib.parse.unquote(agent_uri.rstrip("/#").rsplit("/", 1)[-1].rsplit("#", 1)[-1])
    return normalize_text(slug.replace("_", " ").replace("-", " "))


def nanopub_created_literal() -> Literal:
    """Create a single ``xsd:dateTime`` literal for the publication timestamp."""
    created_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    return Literal(created_at.replace("+00:00", "Z"), datatype=XSD.dateTime)


def extract_variable_uri(assertion_graph: Graph) -> URIRef:
    """Find the ``iop:Variable`` resource URI in the assertion graph.

    Args:
        assertion_graph: The parsed Turtle assertion.

    Returns:
        The variable resource URI.

    Raises:
        RuntimeError: If no URI-subject variable resource is present.
    """
    for subject in assertion_graph.subjects(RDF.type, IADOPT_VARIABLE_CLASS):
        if isinstance(subject, URIRef):
            return subject

    raise RuntimeError("The Turtle assertion does not contain an `iop:Variable` resource with a URI subject.")


def extract_assertion_label(assertion_graph: Graph, variable_uri: URIRef) -> Optional[str]:
    """Return the variable's ``rdfs:label`` to reuse as the nanopub label, if present."""
    return shown_label(assertion_graph, variable_uri, RDFS.label)


def extract_variable_identifier(assertion_graph: Graph, variable_uri: URIRef) -> str:
    """Return the variable identifier (``dct:identifier`` or the URI's last segment)."""
    identifier = assertion_graph.value(variable_uri, DCTERMS.identifier)
    if identifier is not None and str(identifier).strip():
        return str(identifier).strip()
    return str(variable_uri).rstrip("/").rsplit("/", 1)[-1]


def with_variable_uri(assertion_graph: Graph, variable_uri: URIRef, new_uri: URIRef) -> Graph:
    """Return a copy of the assertion in which the variable has another IRI, wherever it occurs, and so do its parts.

    A part is a resource named after a variable, ``https://w3id.org/iadopt/variable/<name>#<part>``: a draft's own
    (``<name>`` is the placeholder, or a date and time in drafts made before), or a copied variable's. Each part gets
    ``<new_uri>#<part>``, so the variable's parts carry the variable's own IRI.

    Args:
        assertion_graph: The parsed Turtle assertion.
        variable_uri: The variable's IRI in it.
        new_uri: The IRI the variable gets.

    Returns:
        A new graph with the same prefixes; ``assertion_graph`` is left as it is.

    Raises:
        ValueError: When two resources would get the same IRI, such as the same part of two variables.
    """

    def renamed(term: Any) -> Any:
        if term == variable_uri:
            return new_uri
        fragment = variable_part_fragment(term) if isinstance(term, URIRef) else None
        return URIRef(f"{new_uri}#{fragment}") if fragment is not None else term

    names: Dict[Any, Any] = {}
    for term in sorted({term for s, _, o in assertion_graph for term in (s, o)}, key=str):
        earlier = names.setdefault(renamed(term), term)
        if earlier == term:
            continue
        if renamed(term) == new_uri:  # the variable always gets new_uri, so the other resource must change
            other = earlier if term == variable_uri else term
            raise ValueError(
                f"<{other}> in the Turtle would be published under the variable's own IRI. Give it another name in the Turtle."
            )
        fragment = str(renamed(term))[len(new_uri) + 1 :]
        raise ValueError(
            f"Two resources in the Turtle would both be published as the variable's #{fragment}: <{earlier}> and <{term}>. "
            "Give one of them another name in the Turtle."
        )
    renamed_graph = Graph()
    for prefix, namespace in assertion_graph.namespaces():
        renamed_graph.bind(prefix, namespace, override=True, replace=True)
    for s, p, o in assertion_graph:
        renamed_graph.add((renamed(s), p, renamed(o)))
    return renamed_graph


def as_published(text: str, nanopub_uri: str) -> str:
    """Return a text as signing wrote it: the artifact-code placeholder replaced by the nanopublication's code.

    Args:
        text: An IRI or identifier that may hold :data:`ARTIFACT_CODE_PLACEHOLDER`.
        nanopub_uri: The signed nanopublication's URI, whose last segment is its artifact code.

    Returns:
        The text with the code in place of the placeholder; unchanged when it holds none.
    """
    code = nanopub_uri.strip().rstrip("/#").rsplit("/", 1)[-1]
    return text.replace(ARTIFACT_CODE_PLACEHOLDER, code)


UNSUPPORTED_REFERENCE = (
    "Unsupported nanopub reference. Provide a `https://w3id.org/np/RA...` URI, "
    "a raw `RA...` identifier, or a Nanodash explore URL."
)


def normalize_target_nanopub_uri(raw_value: str) -> str:
    """Normalize a nanopub reference to its canonical ``https://w3id.org/np/RA...`` URI.

    Accepts saved nanopub URLs, raw ``RA...`` identifiers, or Nanodash explore links.

    Args:
        raw_value: The user-provided reference.

    Returns:
        The canonical nanopub URI.

    Raises:
        RuntimeError: If empty or not a recognizable nanopub reference.
    """
    candidate = (raw_value or "").strip()
    if not candidate:
        raise RuntimeError("No nanopub URI was provided for retraction.")

    # Support Nanodash explore URLs such as `.../explore?id=RA...` by extracting the underlying nanopub identifier.
    try:
        parsed = urllib.parse.urlparse(candidate)
    except ValueError as e:  # a host with an unclosed bracket
        raise RuntimeError(UNSUPPORTED_REFERENCE) from e
    if parsed.scheme and parsed.netloc:
        query_id = urllib.parse.parse_qs(parsed.query).get("id", [])
        if query_id and query_id[0]:
            candidate = query_id[0].strip()
            # A Nanodash page of a variable names the variable's IRI, which ends in its first nanopub's code.
            if not candidate.startswith("https://w3id.org/np/"):
                code_match = re.search(r"(RA[A-Za-z0-9_-]{43})", candidate)
                if code_match:
                    candidate = code_match.group(1)
        else:
            trusty_match = re.search(r"(RA[A-Za-z0-9_-]+)", candidate)
            if trusty_match:
                candidate = trusty_match.group(1)

    if re.fullmatch(r"RA[A-Za-z0-9_-]+", candidate):
        return f"https://w3id.org/np/{candidate}"

    if candidate.startswith("https://w3id.org/np/"):
        return candidate

    raise RuntimeError(UNSUPPORTED_REFERENCE)


def public_key_prefix(public_key: Optional[str], prefix_length: int = 32) -> str:
    """Return a short prefix of a public key for safe display in error messages."""
    clean_key = (public_key or "").strip()
    if not clean_key:
        return "missing"
    return clean_key[:prefix_length]


def assert_retraction_allowed(target_nanopub_uri: str, profile: Profile) -> None:
    """Verify the target nanopub was signed with the configured key before retracting.

    Args:
        target_nanopub_uri: The canonical URI of the nanopub to retract.
        profile: The configured signing profile.

    Raises:
        RuntimeError: If the URI is not a nanopublication's, the target exposes no public key, the
            profile has no public key, or the keys do not match.

    Side effects:
        Reads the target from the registry (``NANOPUB_PUBLISH_SERVER``) with :func:`nanopub_network.read_nanopub`,
        whose ``NetworkProblem`` passes through when the registry cannot give it.
    """
    try:
        target_nanopub = nanopub_network.read_nanopub(target_nanopub_uri)
    except ValueError as e:
        raise RuntimeError(f"Could not load the target nanopub for retraction: {e}") from e

    target_public_key = (target_nanopub.metadata.public_key or "").strip()
    profile_public_key = (profile.public_key or "").strip()

    if not target_public_key:
        raise RuntimeError(
            "The target nanopub does not expose a public key, so retraction ownership cannot be verified."
        )

    if not profile_public_key:
        raise RuntimeError("The configured nanopub profile does not expose a public key.")

    if target_public_key != profile_public_key:
        raise RuntimeError(
            "The target nanopub was not signed with the key currently configured in this backend, so it cannot be "
            "retracted here. "
            f"Target key prefix: {public_key_prefix(target_public_key)} ; "
            f"current key prefix: {public_key_prefix(profile_public_key)}."
        )


def build_retraction_nanopub(
    target_nanopub_uri: str,
    profile: Profile,
    creator_orcid_id: str,
) -> Nanopub:
    """Build the retraction nanopub mirroring the Nanodash-style pubinfo shape.

    Args:
        target_nanopub_uri: The nanopub being retracted.
        profile: The signing profile.
        creator_orcid_id: The publishing person's ORCID.

    Returns:
        The unsigned retraction ``Nanopub`` ready to publish.

    Side effects:
        Resolves creator metadata (possible ORCID lookup) and the agent URI.
    """
    resolved_orcid, resolved_profile_name = resolve_creator_metadata(creator_orcid_id)
    orcid_uri = URIRef(resolved_orcid)
    agent_uri = get_nanopub_agent_uri()
    pubinfo_creator_uri = URIRef(agent_uri) if agent_uri else orcid_uri
    target_identifier = target_nanopub_uri.rsplit("/", 1)[-1]
    retraction_label = f"Retraction of {target_identifier[:10]}"

    assertion_graph = Graph()
    assertion_graph.add((orcid_uri, NPX.retracts, URIRef(target_nanopub_uri)))

    nanopub = Nanopub(
        assertion=assertion_graph,
        conf=NanopubConf(
            profile=profile,
            use_server=settings.nanopub_publish_server,
            add_prov_generated_time=False,
            add_pubinfo_generated_time=False,
            attribute_assertion_to_profile=False,
            attribute_publication_to_profile=False,
        ),
    )

    # The registries accept retractions when they mirror the current Nanodash-style pubinfo shape.
    nanopub.provenance.add((nanopub.assertion.identifier, PROV.wasAttributedTo, orcid_uri))
    if agent_uri:
        nanopub.provenance.add((nanopub.assertion.identifier, PROV.wasGeneratedBy, URIRef(agent_uri)))
    nanopub.pubinfo.add((orcid_uri, FOAF.name, Literal(resolved_profile_name)))
    nanopub.pubinfo.add((nanopub.metadata.namespace[""], DCTERMS.created, nanopub_created_literal()))
    nanopub.pubinfo.add((nanopub.metadata.namespace[""], DCTERMS.creator, pubinfo_creator_uri))
    nanopub.pubinfo.add((nanopub.metadata.namespace[""], DCTERMS.license, URIRef(settings.nanopub_license_uri)))
    nanopub.pubinfo.add((nanopub.metadata.namespace[""], NPX.hasNanopubType, NPX.retracts))
    nanopub.pubinfo.add((nanopub.metadata.namespace[""], NPX["wasCreatedAt"], URIRef(settings.nanopub_was_created_at)))
    nanopub.pubinfo.add((nanopub.metadata.namespace[""], RDFS.label, Literal(retraction_label)))

    if settings.nanopub_retract_provenance_template_uri:
        nanopub.pubinfo.add(
            (
                nanopub.metadata.namespace[""],
                NTEMPLATE["wasCreatedFromProvenanceTemplate"],
                URIRef(settings.nanopub_retract_provenance_template_uri),
            )
        )

    for template_uri in settings.nanopub_retract_pubinfo_template_uris:
        nanopub.pubinfo.add(
            (
                nanopub.metadata.namespace[""],
                NTEMPLATE["wasCreatedFromPubinfoTemplate"],
                URIRef(template_uri),
            )
        )

    if settings.nanopub_retract_template_uri:
        nanopub.pubinfo.add(
            (
                nanopub.metadata.namespace[""],
                NTEMPLATE["wasCreatedFromTemplate"],
                URIRef(settings.nanopub_retract_template_uri),
            )
        )

    return nanopub


def build_variable_set_nanopub(
    label: str, description: str, declared_by: str, profile: Profile, creator_orcid_id: str
) -> Nanopub:
    """Build the nanopublication of a new variable set, an ``iop:VariableSet``.

    It has a name, a description and the community that declares it, and as a FAIR Digital Object its own identifier,
    date and creator.

    It says nothing about its members: each variable names the sets it is a ``member of`` in its own description, so
    a set stays as it is when a variable joins it.

    Args:
        label: The set's name.
        description: What belongs in it.
        declared_by: The IRI of the community that declares it.
        profile: The signing profile.
        creator_orcid_id: The publishing person's ORCID.

    Returns:
        The unsigned ``Nanopub`` ready to publish; the set is :data:`NEW_SET_URI` until it is signed.

    Side effects:
        Resolves creator metadata (possible ORCID lookup) and the agent URI.
    """
    created_at = nanopub_created_literal()
    creator = URIRef(resolve_creator_metadata(creator_orcid_id)[0])
    assertion_graph = Graph()
    for predicate, value in (
        (RDF.type, FAIR_DIGITAL_OBJECT),
        (RDF.type, nanopub_network.IADOPT_VARIABLE_SET),
        (RDFS.label, Literal(label)),
        (RDFS.comment, Literal(description)),
        (DECLARED_BY, URIRef(declared_by)),
        (DCTERMS.identifier, NEW_SET_URI),
        (DCTERMS.created, created_at),
        (DCTERMS.creator, creator),
        (PROV.wasAttributedTo, creator),
    ):
        assertion_graph.add((NEW_SET_URI, predicate, value))

    nanopub = Nanopub(
        assertion=assertion_graph,
        conf=NanopubConf(
            profile=profile,
            use_server=settings.nanopub_publish_server,
            add_prov_generated_time=False,
            add_pubinfo_generated_time=False,
            attribute_assertion_to_profile=False,
            attribute_publication_to_profile=False,
        ),
    )
    add_nanopub_metadata(
        nanopub,
        introduces=NEW_SET_URI,
        created_at=created_at,
        agent_uri=get_nanopub_agent_uri(),
        creator_orcid_id=creator_orcid_id,
    )
    nanopub.pubinfo.add((nanopub.metadata.namespace[""], RDFS.label, Literal(label)))
    for prefix, namespace in SET_PREFIXES.items():
        nanopub.rdf.bind(prefix, namespace)
    return nanopub


def add_nanopub_metadata(
    nanopub: Nanopub,
    *,
    introduces: URIRef,
    created_at: Literal,
    agent_uri: Optional[str],
    creator_orcid_id: str,
    supersedes: Optional[str] = None,
    template_uri: Optional[str] = None,
) -> None:
    """Add provenance + pubinfo template metadata to a publish nanopub before signing.

    Args:
        nanopub: The nanopub being assembled (mutated in place).
        introduces: The IRI it introduces: the variable's or the variable set's.
        created_at: The publication timestamp literal.
        agent_uri: The software-agent URI, or ``None``.
        creator_orcid_id: The publishing person's ORCID.
        supersedes: The nanopublication this one replaces (the record's latest), or ``None`` for a record's first.
        template_uri: The Nanodash template its assertion follows, or ``None``: there is none for a variable set.

    Side effects:
        Resolves creator metadata (possible ORCID lookup).
    """
    nanopub_uri = nanopub.metadata.namespace[""]
    resolved_orcid, resolved_profile_name = resolve_creator_metadata(creator_orcid_id)
    orcid_uri = URIRef(resolved_orcid)
    pubinfo_creator_uri = URIRef(agent_uri) if agent_uri else orcid_uri

    # The provenance graph must describe who is responsible for the assertion and which software agent generated it.
    nanopub.provenance.add((nanopub.assertion.identifier, PROV.wasAttributedTo, orcid_uri))
    if agent_uri:
        nanopub.provenance.add((nanopub.assertion.identifier, PROV.wasGeneratedBy, URIRef(agent_uri)))

    # The publication info graph mirrors the creator, license, template, and software metadata requested by the user.
    nanopub.pubinfo.add((orcid_uri, FOAF.name, Literal(resolved_profile_name)))
    nanopub.pubinfo.add((nanopub_uri, DCTERMS.created, created_at))
    nanopub.pubinfo.add((nanopub_uri, DCTERMS.creator, pubinfo_creator_uri))
    nanopub.pubinfo.add((nanopub_uri, DCTERMS.license, URIRef(settings.nanopub_license_uri)))
    nanopub.pubinfo.add((nanopub_uri, NPX.introduces, introduces))
    if supersedes:
        # A new version of the record's variable: the network then lists this one and no longer the one before.
        nanopub.pubinfo.add((nanopub_uri, NPX.supersedes, URIRef(supersedes)))
    nanopub.pubinfo.add((nanopub_uri, NPX["wasCreatedAt"], URIRef(settings.nanopub_was_created_at)))

    if template_uri:
        nanopub.pubinfo.add((nanopub_uri, NTEMPLATE["wasCreatedFromTemplate"], URIRef(template_uri)))

    if settings.nanopub_provenance_template_uri:
        nanopub.pubinfo.add(
            (
                nanopub_uri,
                NTEMPLATE["wasCreatedFromProvenanceTemplate"],
                URIRef(settings.nanopub_provenance_template_uri),
            )
        )

    for template_uri in settings.nanopub_pubinfo_template_uris:
        nanopub.pubinfo.add((nanopub_uri, NTEMPLATE["wasCreatedFromPubinfoTemplate"], URIRef(template_uri)))
