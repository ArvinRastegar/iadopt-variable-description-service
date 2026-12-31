"""Variable sets: the groups a variable can belong to, such as the variables of one community.

A set is a nanopublication of its own, an ``iop:VariableSet`` with a name, a description and the community that
declares it, one of the published FAIR Implementation Communities. A variable names its sets in its own description, as
``member of`` (``http://purl.obolibrary.org/obo/RO_0002350``), so the workspace and the publish route treat them like the
rest of the description. This service offers only the sets signed with its own key, which only an admin can make. A set
is permanent and public; an admin takes one out of the list with ``POST /api/nanopub/retract``.
"""

from __future__ import annotations

import time
from typing import Any, Dict, Iterator, List, Optional

import requests
from fastapi import APIRouter, Depends, HTTPException, Request

from ..access.dependencies import require
from ..access.policy import Capability
from ..core.dependencies import API_PREFIX, auth_store, record_store, require_current_user
from ..core.text import name_key
from ..schemas import CommunitiesResponse, CreateVariableSetRequest, VariableSet, VariableSetsResponse
from ..services import nanopub_network
from ..services.nanopub_network import NetworkHTTPException, NetworkProblem
from ..services.nanopub_service import NEW_SET_URI, as_published, build_variable_set_nanopub, get_nanopub_profile
from ..services.orcid import OrcidUnavailable
from .publications import UNCONFIRMED

router = APIRouter()

SAME_NAME = "There is already a variable set with this name."
NO_COMMUNITY = "The network does not list this community. Choose one from the list."
STILL_SENDING = (
    "A variable set is still being sent. Wait a minute, then look whether it is in the list before you try again."
)


def _one_new_set_at_a_time() -> Iterator[None]:
    with nanopub_network.only_one_send("variable-set", STILL_SENDING):
        yield


def _offered_sets() -> List[Dict[str, Any]]:
    """The variable sets people can choose from: the current ones this service signed, by name.

    A network that cannot be asked raises the :class:`NetworkProblem` of the request.
    """
    try:
        key = nanopub_network.service_public_key()
    except RuntimeError:  # signing is not configured, so this service signed none
        return []
    return [
        listed
        for listed in nanopub_network.variable_sets(key)
        # The network still lists a set whose retraction is on its way.
        if not record_store.retracted_recently(listed["nanopub_url"], within_seconds=nanopub_network.WAITING_SECONDS)
    ]


@router.get(
    f"{API_PREFIX}/variable-sets",
    response_model=VariableSetsResponse,
    dependencies=[Depends(require(Capability.SAVE_AND_REVIEW))],
    tags=["Variable sets"],
)
def list_variable_sets() -> VariableSetsResponse:
    """List the variable sets a variable can belong to, by name, as the nanopublication network has them.

    Raises:
        NetworkHTTPException: When the network cannot be asked.
        HTTPException: 502 when this service's key is only known with ORCID's help and ORCID gives no answer.
    """
    try:
        return VariableSetsResponse.model_validate({"sets": _offered_sets()})
    except NetworkProblem as problem:
        raise NetworkHTTPException(problem) from problem
    except OrcidUnavailable as e:
        raise HTTPException(status_code=502, detail=str(e)) from e


@router.get(
    f"{API_PREFIX}/variable-sets/communities",
    response_model=CommunitiesResponse,
    dependencies=[Depends(require(Capability.CREATE_SETS))],
    tags=["Variable sets"],
)
def list_communities() -> CommunitiesResponse:
    """List the communities that can declare a new variable set, by name, as the nanopublication network has them.

    Raises:
        NetworkHTTPException: When the network cannot be asked.
    """
    try:
        return CommunitiesResponse.model_validate({"communities": nanopub_network.communities()})
    except NetworkProblem as problem:
        raise NetworkHTTPException(problem) from problem


def _sign_and_send(req: CreateVariableSetRequest) -> Dict[str, Any]:
    """Publish a new set and return it, as :class:`VariableSet` describes it.

    When the registry's answer is lost, the set is read back: if it arrived, this is a success.

    Raises:
        NetworkProblem: When the network cannot list the sets there are, refuses the new one, or leaves unknown
            whether it arrived (``unconfirmed``).
        HTTPException: 409 when a set has this name already; 400 for a community the network does not list or a
            creator ORCID the person can fix; 500 when signing is not configured.
    """
    if any(name_key(listed["label"]) == name_key(req.label) for listed in _offered_sets()):
        raise HTTPException(status_code=409, detail=SAME_NAME)
    if not any(community["uri"] == req.declared_by for community in nanopub_network.communities()):
        raise HTTPException(status_code=400, detail=NO_COMMUNITY)
    try:
        profile = get_nanopub_profile()
    except RuntimeError as e:  # signing is not configured: this service's problem
        raise HTTPException(status_code=500, detail=str(e)) from e
    try:
        nanopub = build_variable_set_nanopub(
            req.label, req.description, req.declared_by, profile, req.creator_orcid_id
        )
    except RuntimeError as e:  # the creator's ORCID, which the person can fix
        raise HTTPException(status_code=400, detail=str(e)) from e
    try:
        nanopub_network.send(nanopub)
    except requests.RequestException as error:
        if not nanopub_network.arrived(nanopub.source_uri):
            reason, message = nanopub_network.failure(error, what="publish the variable set")
            if reason != "rejected":
                reason, message = "unconfirmed", UNCONFIRMED.format(what="variable set", link=nanopub.source_uri)
            raise NetworkProblem("registry", reason, message) from error
    nanopub_url = str(nanopub.source_uri)
    return {
        "uri": as_published(str(NEW_SET_URI), nanopub_url),
        "label": req.label,
        "description": req.description,
        "nanopub_url": nanopub_url,
        "declared_by": req.declared_by,
    }


@router.post(
    f"{API_PREFIX}/variable-sets",
    response_model=VariableSet,
    dependencies=[Depends(require(Capability.CREATE_SETS)), Depends(_one_new_set_at_a_time)],
    tags=["Variable sets"],
)
def create_variable_set(
    req: CreateVariableSetRequest,
    request: Request,
    user: Dict[str, Any] = Depends(require_current_user),
) -> VariableSet:
    """Publish a new variable set, signed with this service's key: an admin's route. It cannot be undone.

    Raises:
        HTTPException: What :func:`_sign_and_send` raises, a :class:`NetworkProblem` as a
            :class:`NetworkHTTPException`; 409 while another set is being sent; 502 when ORCID gives no answer; 500
            when the publication fails otherwise.
    """
    start = time.perf_counter()

    def audit(status_code: int, *, error: Optional[str] = None, response: Optional[Dict[str, Any]] = None) -> None:
        auth_store.audit_event(
            action="nanopub.publish_set",
            user=user,
            request=request,
            status_code=status_code,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=req.model_dump(),
            response_payload=response,
            error=error,
        )

    try:
        new = _sign_and_send(req)
    except NetworkProblem as problem:
        answer = NetworkHTTPException(problem)
        audit(answer.status_code, error=problem.message)
        raise answer from problem
    except HTTPException as refused:
        audit(refused.status_code, error=str(refused.detail))
        raise
    except OrcidUnavailable as e:  # ORCID's outage, not the admin's mistake: the same request may work later
        audit(502, error=str(e))
        raise HTTPException(status_code=502, detail=str(e)) from e
    except Exception as e:  # nothing else may leave this irreversible route without an audit row
        audit(500, error=f"Publishing the variable set failed: {e}")
        raise HTTPException(status_code=500, detail=f"Publishing the variable set failed: {e}") from e
    nanopub_network.add_new_set(new)
    audit(200, response=new)
    return VariableSet.model_validate(new)
