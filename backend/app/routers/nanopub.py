"""Nanopub routes: preparation options, publish, and retract.

Publish and retract write IRREVERSIBLY to the public nanopub registry; the heavy
lifting (signing, metadata, key-ownership guard) lives in ``services.nanopub_service``.
A new version of a published variable replaces the version the network holds as current,
and the network's problems answer 502/504 marked as the network's.
"""

from __future__ import annotations

import time
from typing import Any, Dict, Iterator, Optional

import requests
from fastapi import APIRouter, Depends, HTTPException, Request
from nanopub import Nanopub, NanopubConf
from nanopub.namespaces import NPX
from rdflib import Graph, Literal, URIRef
from rdflib.namespace import RDF, RDFS

from ..access.dependencies import require
from ..access.policy import Capability
from ..core.config import settings
from ..core.dependencies import API_PREFIX, auth_store, record_store, require_current_user
from ..core.logging import get_logger
from ..schemas import (
    NanopubPreparationOptionsResponse,
    PublishNanopubResponse,
    RetractNanopubResponse,
)
from ..schemas.common import canonical_orcid_uri
from ..schemas.requests import PublishNanopubRequest, RetractNanopubRequest
from ..services import nanopub_network
from ..services.nanopub_network import NetworkHTTPException, NetworkProblem
from ..services.orcid import OrcidUnavailable
from ..services.nanopub_service import (
    NEW_VARIABLE_URI,
    add_nanopub_metadata,
    as_published,
    assert_retraction_allowed,
    build_retraction_nanopub,
    extract_assertion_label,
    extract_variable_identifier,
    extract_variable_uri,
    get_nanopub_agent_uri,
    get_nanopub_profile,
    nanopub_created_literal,
    normalize_target_nanopub_uri,
    with_variable_uri,
)
from .publications import UNCONFIRMED, network_head

router = APIRouter()
logger = get_logger(__name__)

DESCRIBES_A_SET = (
    "This Turtle describes a variable set (iop:VariableSet), and only an admin publishes sets, on the admin page. "
    "Take it out in the Turtle tab, then mark the version as best again."
)
WITHDRAWS_ANOTHER = (
    "This Turtle retracts or replaces a publication (npx:retracts, npx:invalidates or npx:supersedes). "
    "Take that line out in the Turtle tab, then mark the version as best again."
)


def _one_publication_per_record(req: PublishNanopubRequest) -> Iterator[None]:
    with nanopub_network.only_one_send(f"record:{req.record_id}" if req.record_id else None):
        yield


@router.get(
    f"{API_PREFIX}/nanopub/preparation-options",
    response_model=NanopubPreparationOptionsResponse,
    tags=["Nanopub"],
)
def nanopub_preparation_options() -> NanopubPreparationOptionsResponse:
    """Expose the metadata constants the frontend needs to enrich pasted Turtle for nanopublication.

    These values are the single source of truth shared with the backend's own TTL generator, so
    pasted-Turtle preparation and generated Turtle stay byte-for-byte aligned.
    """
    return NanopubPreparationOptionsResponse(
        conforms_to_uri=settings.iadopt_variable_conforms_to,
        created_with_label=settings.iadopt_created_with_label,
    )


@router.post(
    f"{API_PREFIX}/nanopub/publish",
    response_model=PublishNanopubResponse,
    dependencies=[Depends(require(Capability.PUBLISH)), Depends(_one_publication_per_record)],
    tags=["Nanopub"],
)
def publish_nanopub(
    req: PublishNanopubRequest,
    request: Request,
    user: Dict[str, Any] = Depends(require_current_user),
) -> PublishNanopubResponse:
    """Publish the exact TTL currently shown in the frontend as a signed nanopublication.

    Publishing needs a signed-in account and the record ``record_id``: the TTL must be the
    version most recently marked as best in that record, plus at most nanopublication
    metadata. The publication is then added to the record. The audit entry keeps
    the ORCID iD and record, not the Turtle, which the record holds.

    Only the IRIs of the variable and its parts are not the shown ones: the record's first
    publication gives the variable ``https://w3id.org/iadopt/variable/<artifact code>``, which
    signing makes from the nanopublication's own code, and every later publication from the record
    keeps that IRI and supersedes the version the network holds as current: normally the record's
    latest nanopublication, or a newer one made elsewhere with this service's key. A part named
    after a variable (``https://w3id.org/iadopt/variable/<name>#<part>``) becomes
    ``<the variable's IRI>#<part>``. The response names the IRI as published.

    Raises:
        HTTPException: 400 on an empty/unparseable TTL payload, when it describes a variable set,
            when it retracts or replaces a nanopublication, when two of its resources would be
            published under one IRI, or when ORCID shows no public name for the creator's iD; 409
            without an account, when the TTL is not the version marked as best, or when the
            variable was retracted, is forked or has a newer version than ``replaces``; 502 when
            ORCID gives no answer; 500 on a record failure or missing signing configuration.
        NetworkProblem: When the network cannot be asked or does not take the nanopublication;
            it is answered 502/504, marked as the network's.
    """
    start = time.perf_counter()
    audit_payload = req.model_dump(exclude={"ttl"})
    ttl = req.ttl.strip()
    if not ttl:
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=400,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            error="TTL payload is empty.",
        )
        raise HTTPException(status_code=400, detail="TTL payload is empty.")

    assertion_graph = Graph()
    try:
        assertion_graph.parse(data=ttl, format="turtle")
    except Exception as e:
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=400,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            error=f"Could not parse Turtle payload: {e}",
        )
        raise HTTPException(status_code=400, detail=f"Could not parse Turtle payload: {e}") from e

    try:
        if not record_store.applies_to(user):
            raise HTTPException(
                status_code=409,
                detail="Publishing needs a signed-in account, so that the version can be marked as best first.",
            )
        if not req.record_id:
            raise HTTPException(status_code=409, detail="Mark this version as best before publishing.")
        if (None, RDF.type, nanopub_network.IADOPT_VARIABLE_SET) in assertion_graph:
            raise HTTPException(status_code=400, detail=DESCRIBES_A_SET)
        # One key signs everyone's publications, so the network would let this one retract another person's.
        if any((None, word, None) in assertion_graph for word in (NPX.retracts, NPX.invalidates, NPX.supersedes)):
            raise HTTPException(status_code=400, detail=WITHDRAWS_ANOTHER)
        record_target = record_store.publish_target(user=user, record_id=req.record_id, graph=assertion_graph)
        # A new version replaces the one the network holds as current; a first publication asks nothing.
        supersedes: Optional[str] = None
        if req.replaces and not record_target.get("supersedes"):
            # A new version of a publication this record does not hold would mint a second variable instead.
            raise HTTPException(
                status_code=409,
                detail={
                    "message": "This service has no publication of this record for a new version to replace. "
                    "Open the variable again from your Publications.",
                    "reason": "not_published",
                },
            )
        if record_target.get("supersedes"):
            latest = {
                "nanopub_uri": record_target["supersedes"],
                "published_at": record_target.get("supersedes_published_at"),
            }
            supersedes = network_head([latest], replaces=req.replaces)["head"]
    except NetworkProblem as problem:
        answer = NetworkHTTPException(problem)
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=answer.status_code,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            error=problem.message,
        )
        raise answer from problem
    except HTTPException as e:
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=e.status_code,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            error=str(e.detail),
        )
        raise
    except Exception as e:
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=500,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            error=f"Could not check the record: {e}",
        )
        raise HTTPException(status_code=500, detail=f"Could not check the record: {e}") from e

    try:
        profile = get_nanopub_profile()
        # The record's first publication mints the variable's IRI from its own artifact code; later ones keep that IRI
        # and replace the record's latest publication. The IRIs the Turtle gives the variable and its parts are draft
        # names: they get the variable's IRI here.
        variable_uri = URIRef(record_target["variable_uri"]) if record_target.get("variable_uri") else NEW_VARIABLE_URI
        try:
            published_graph = with_variable_uri(assertion_graph, extract_variable_uri(assertion_graph), variable_uri)
        except ValueError as e:
            auth_store.audit_event(
                action="nanopub.publish",
                user=user,
                request=request,
                status_code=400,
                latency_ms=round((time.perf_counter() - start) * 1000),
                request_payload=audit_payload,
                error=str(e),
            )
            raise HTTPException(status_code=400, detail=str(e)) from e
        assertion_label = extract_assertion_label(published_graph, variable_uri)
        created_at = nanopub_created_literal()
        agent_uri = get_nanopub_agent_uri()

        nanopub_conf = NanopubConf(
            profile=profile,
            use_server=settings.nanopub_publish_server,
            add_prov_generated_time=False,
            add_pubinfo_generated_time=False,
            attribute_assertion_to_profile=False,
            attribute_publication_to_profile=False,
        )
        nanopub = Nanopub(assertion=published_graph, conf=nanopub_conf)
        try:
            add_nanopub_metadata(
                nanopub,
                introduces=variable_uri,
                created_at=created_at,
                agent_uri=agent_uri,
                creator_orcid_id=req.creator_orcid_id,
                supersedes=supersedes,
                template_uri=settings.nanopub_template_uri,
            )
        except RuntimeError as e:  # the creator's ORCID, which the person can fix
            auth_store.audit_event(
                action="nanopub.publish",
                user=user,
                request=request,
                status_code=400,
                latency_ms=round((time.perf_counter() - start) * 1000),
                request_payload=audit_payload,
                error=str(e),
            )
            raise HTTPException(status_code=400, detail=str(e)) from e

        if assertion_label:
            # Carry the assertion label into the nanopub pubinfo so the resulting publication is easier to inspect.
            nanopub.pubinfo.add((nanopub.metadata.namespace[""], RDFS.label, Literal(assertion_label)))

        try:
            publish_result = nanopub_network.send(nanopub)
        except requests.RequestException as error:
            # The answer is lost, not necessarily the nanopublication: it counts when the registry holds it.
            if not nanopub_network.arrived(nanopub.source_uri):
                reason, message = nanopub_network.failure(error, what="publish the nanopublication")
                if reason != "rejected":
                    reason, message = "unconfirmed", UNCONFIRMED.format(what="nanopublication", link=nanopub.source_uri)
                raise NetworkProblem("registry", reason, message) from error
            publish_result = (str(nanopub.source_uri), settings.nanopub_publish_server)
        nanopub_url = str(publish_result[0])
        published_to = str(publish_result[1])
        nanopub_network.forget([supersedes, record_target.get("supersedes"), nanopub_url])
        published_uri = as_published(str(variable_uri), nanopub_url)
        variable_identifier = as_published(extract_variable_identifier(published_graph, variable_uri), nanopub_url)

        response_payload = PublishNanopubResponse(
            nanopub_url=nanopub_url,
            published_to=published_to,
            variable_identifier=variable_identifier,
            variable_uri=published_uri,
        )
        # The nanopublication exists now, whatever happens here: a failed record write is logged, not raised.
        try:
            record_store.record_publish(
                user=user,
                request=request,
                target=record_target,
                turtle=ttl,
                nanopub_uri=nanopub_url,
                orcid=canonical_orcid_uri(req.creator_orcid_id),
                client=req.client.model_dump(exclude_none=True) if req.client else None,
                variable_uri=published_uri,
            )
        except Exception:
            logger.exception("Could not add the publication to record %s.", req.record_id)
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=200,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            response_payload=response_payload.model_dump(),
            metadata={"variable_identifier": variable_identifier, "variable_uri": published_uri},
        )
        return response_payload
    except HTTPException:
        raise
    except NetworkProblem as problem:
        answer = NetworkHTTPException(problem)
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=answer.status_code,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            error=problem.message,
        )
        raise answer from problem
    except OrcidUnavailable as e:  # ORCID's outage, not the person's mistake: the same request may work later
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=502,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            error=str(e),
        )
        raise HTTPException(status_code=502, detail=str(e)) from e
    except RuntimeError as e:
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=500,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            error=str(e),
        )
        raise HTTPException(status_code=500, detail=str(e)) from e
    except Exception as e:
        auth_store.audit_event(
            action="nanopub.publish",
            user=user,
            request=request,
            status_code=500,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            error=f"Nanopub publish failed: {e}",
        )
        raise HTTPException(status_code=500, detail=f"Nanopub publish failed: {e}") from e


@router.post(
    f"{API_PREFIX}/nanopub/retract",
    response_model=RetractNanopubResponse,
    dependencies=[Depends(require(Capability.RETRACT_ANY))],
    tags=["Nanopub"],
)
def retract_nanopub(
    req: RetractNanopubRequest,
    request: Request,
    user: Dict[str, Any] = Depends(require_current_user),
) -> RetractNanopubResponse:
    """Publish a signed nanopub retraction for a pasted reference: an admin's tool.

    A pasted reference may name anyone's publication, so only ``retract_any`` may use this route;
    an account retracts its own variables with ``POST /api/publications/{record_id}/retract``.
    Only a nanopublication signed with this service's key can be retracted at all. A link to a
    version that a newer one replaced (a variable's IRI names its first version) retracts the
    chain's current version, as the network says, since retracting a replaced one changes nothing.

    Raises:
        HTTPException: 400 on a reference that names no nanopublication, a key-ownership failure or
            a creator iD without a public name; 409 when the chain was already retracted; 502 when
            ORCID gives no answer; 500 on another retraction failure.
        NetworkProblem: When the network cannot be asked or does not have the target (``not_found``),
            does not take the retraction or leaves unknown whether it arrived; it is answered 502/504,
            marked as the network's.
    """
    start = time.perf_counter()
    try:
        target_nanopub_uri = normalize_target_nanopub_uri(req.nanopub_uri)
        if nanopub_network.NANOPUB_URI.match(target_nanopub_uri):
            chain = nanopub_network.chain_states([target_nanopub_uri], fresh=True)[target_nanopub_uri]
            if chain.status == "retracted":
                raise HTTPException(
                    status_code=409, detail={"message": "This nanopublication was already retracted.", "reason": "retracted"}
                )
            if chain.status == "current" and chain.head:
                target_nanopub_uri = chain.head
        profile = get_nanopub_profile()
        assert_retraction_allowed(target_nanopub_uri, profile)
        # One send at a time for what the link names, however it was written; a record's own routes hold the same key.
        owner = record_store.owner_of([target_nanopub_uri])
        with nanopub_network.only_one_send(f"record:{owner['record_id']}" if owner else f"np:{target_nanopub_uri}"):
            retraction = build_retraction_nanopub(
                target_nanopub_uri,
                profile,
                creator_orcid_id=req.creator_orcid_id,
            )

            # Publishing the custom retraction nanopub creates a new nanopub whose assertion retracts the target URI.
            try:
                publish_result = nanopub_network.send(retraction)
            except requests.RequestException as error:
                if not nanopub_network.arrived(retraction.source_uri):
                    reason, message = nanopub_network.failure(error, what="publish the retraction")
                    if reason != "rejected":
                        reason, message = "unconfirmed", UNCONFIRMED.format(what="retraction", link=retraction.source_uri)
                        nanopub_network.forget([target_nanopub_uri])  # it may have arrived: the network decides
                    raise NetworkProblem("registry", reason, message) from error
                publish_result = (str(retraction.source_uri), settings.nanopub_publish_server)
        nanopub_network.forget([target_nanopub_uri])
        response_payload = RetractNanopubResponse(
            retraction_url=str(publish_result[0]),
            published_to=str(publish_result[1]),
            retracted_nanopub_url=target_nanopub_uri,
        )
        auth_store.audit_event(
            action="nanopub.retract",
            user=user,
            request=request,
            status_code=200,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=req.model_dump(),
            response_payload=response_payload.model_dump(),
            metadata={"target_nanopub_uri": target_nanopub_uri},
        )
        return response_payload
    except NetworkProblem as problem:
        answer = NetworkHTTPException(problem)
        auth_store.audit_event(
            action="nanopub.retract",
            user=user,
            request=request,
            status_code=answer.status_code,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=req.model_dump(),
            error=problem.message,
        )
        raise answer from problem
    except HTTPException as refused:
        auth_store.audit_event(
            action="nanopub.retract",
            user=user,
            request=request,
            status_code=refused.status_code,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=req.model_dump(),
            error=str(refused.detail),
        )
        raise
    except OrcidUnavailable as e:  # ORCID's outage, not the admin's mistake: the same request may work later
        auth_store.audit_event(
            action="nanopub.retract",
            user=user,
            request=request,
            status_code=502,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=req.model_dump(),
            error=str(e),
        )
        raise HTTPException(status_code=502, detail=str(e)) from e
    except RuntimeError as e:
        auth_store.audit_event(
            action="nanopub.retract",
            user=user,
            request=request,
            status_code=400,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=req.model_dump(),
            error=str(e),
        )
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        auth_store.audit_event(
            action="nanopub.retract",
            user=user,
            request=request,
            status_code=500,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=req.model_dump(),
            error=f"Nanopub retract failed: {e}",
        )
        raise HTTPException(status_code=500, detail=f"Nanopub retract failed: {e}") from e
