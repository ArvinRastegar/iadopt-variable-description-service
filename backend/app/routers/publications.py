"""Publication routes: an account's published variables, opening one from a link, and retracting one.

This service keeps who owns a variable and the history of the work; the nanopub network says which version is
current and whether it was retracted (``services.nanopub_network``). When the network cannot answer, a list still
comes back from this service with ``network_problem`` set, and the other routes answer 502 or 504 with
``detail.source`` set to ``nanopub_network``, so a page can tell the network's problems from this service's errors.

A new version, and a retraction, count only when signed with the key that signed the version they replace, so this
service can act only on what it signed, and it checks itself who owns it: every account publishes with its key.
"""

from __future__ import annotations

import logging
import time
import urllib.parse
from typing import Any, Dict, Iterator, List, Optional

import requests
from fastapi import APIRouter, Depends, HTTPException, Path, Request
from rdflib.namespace import RDF

from ..access.dependencies import require
from ..access.policy import Capability
from ..auth import utc_iso
from ..core.config import settings
from ..core.dependencies import API_PREFIX, auth_store, record_store, require_current_user
from ..records import parse_turtle, same_description
from ..schemas import (
    ContinuePublicationResponse,
    PublicationsResponse,
    ResolvedPublicationResponse,
    ResolvePublicationRequest,
    RetractNanopubResponse,
    RetractOwnRequest,
)
from ..services import nanopub_network
from ..services.nanopub_network import NetworkHTTPException, NetworkProblem
from ..services.nanopub_service import build_retraction_nanopub, get_nanopub_profile, normalize_target_nanopub_uri
from ..services.orcid import OrcidUnavailable

logger = logging.getLogger(__name__)

router = APIRouter()

RECORD_ID_PATH = Path(..., pattern=r"^[0-9a-f]{16}$", description="The record's id.")

RETRACTED = (
    "This variable was retracted, so it can't get a new version. Open it as a copy to publish a new variable from it."
)
FORKED = (
    "The nanopublication network holds two current versions of this variable, so this service can't tell which one "
    "is meant. Ask an admin to retract the one you don't want, or open it as a copy."
)
NEWER = (
    "A newer version of this variable was published since you opened it. Open the latest version from your "
    "Publications and make your change there."
)
MISSING = (
    "The nanopublication network doesn't show this variable's latest version, although this service published it a "
    "while ago. Try again later; nothing was changed."
)
RETRACTING = (
    "This variable was retracted moments ago, and the network doesn't show the retraction yet. A retracted variable "
    "gets no new version."
)
ANOTHER_KEY = (
    "This variable was signed with another key than the one this service signs with now, so this service can neither "
    "replace nor retract it: the network counts a new version or a retraction only from the key that signed it. Open "
    "it as a copy, or ask an admin."
)
UNCONFIRMED = (
    "The nanopublication network didn't answer, so it is not known whether the {what} arrived. Open {link} in a few "
    "minutes before you try again."
)
NOT_A_LINK = "This doesn't look like a link to a nanopublication or a variable."
NOT_A_VARIABLE = "This link names no variable. A variable set or a retraction, for example, can't be opened here."
NOT_KNOWN = (
    "The nanopublication network doesn't know this nanopublication. Check the link; a new one can take a few minutes "
    "to appear."
)


class Refusal(HTTPException):
    """A 409 that says why, with a ``reason`` a page can act on (``retracted``, ``forked``, ``newer_version``…)."""

    def __init__(self, message: str, reason: str) -> None:
        """Refuse.

        Args:
            message: A sentence for the person.
            reason: A word for the page.
        """
        super().__init__(status_code=409, detail={"message": message, "reason": reason})


def network_head(publications: List[Dict[str, Any]], *, replaces: Optional[str] = None) -> Dict[str, Any]:
    """The nanopublication a new version of a published variable replaces: the current one, as the network says.

    Args:
        publications: The record's publications, oldest first, each with ``nanopub_uri`` and ``published_at``.
        replaces: The nanopublication the person opened, when they say; another current one is a refusal.

    Returns:
        ``{"head", "status"}``: ``status`` is ``current``, or ``waiting`` when this service published the latest one
        moments ago and the network does not show it yet; ``head`` is then that latest one. A network that cannot
        be asked raises the :class:`NetworkProblem` of the request.

    Raises:
        Refusal: When the variable was retracted (also moments ago, before the network shows it), is forked, was
            signed with another key than the service's now, or has a newer version than ``replaces``.
        NetworkProblem: When the network no longer shows what this service published a while ago.
    """
    latest = publications[-1]
    uri = str(latest["nanopub_uri"])
    state = nanopub_network.chain_states([uri], fresh=True)[uri]
    status = nanopub_network.classify(
        state, recorded=[str(p["nanopub_uri"]) for p in publications], published_at=latest.get("published_at")
    )
    if status["status"] == "retracted":
        raise Refusal(RETRACTED, "retracted")
    if status["status"] == "forked":
        raise Refusal(FORKED, "forked")
    if status["status"] == "missing":
        raise NetworkProblem("query", "missing", MISSING)
    # A version signed with another key (as before a key change) cannot be replaced or retracted from here.
    if state.public_key:
        try:
            ours: Optional[str] = nanopub_network.service_public_key()
        except RuntimeError:  # signing is not configured: publishing will say so
            ours = None
        if ours and state.public_key != ours:
            raise Refusal(ANOTHER_KEY, "another_key")
    head = str(status["head"]) if status["status"] == "current" else uri
    if record_store.retracted_recently(head, within_seconds=nanopub_network.WAITING_SECONDS):
        raise Refusal(RETRACTING, "retracted")
    if replaces and replaces != head:
        raise Refusal(NEWER, "newer_version")
    return {"head": head, "status": status["status"]}


def _problem_info(problem: NetworkProblem) -> Dict[str, str]:
    return {"service": problem.service, "reason": problem.reason, "message": problem.message}


@router.get(
    f"{API_PREFIX}/publications",
    response_model=PublicationsResponse,
    dependencies=[Depends(require(Capability.SAVE_AND_REVIEW))],
    tags=["Publications"],
)
def list_publications(user: Dict[str, Any] = Depends(require_current_user)) -> PublicationsResponse:
    """List the signed-in account's published variables, with what the network says about each.

    The list is this service's (who owns what); each status is the network's. When the network cannot be asked,
    the list still comes back, every status is ``unknown`` and ``network_problem`` says why.
    """
    chains = record_store.published_chains(user=user)
    problem: Optional[NetworkProblem] = None
    states: Dict[str, nanopub_network.ChainState] = {}
    latest = [str(chain["publications"][-1]["nanopub_uri"]) for chain in chains]
    if latest:
        try:
            states = nanopub_network.chain_states(latest)
        except NetworkProblem as caught:
            problem = caught
    items = []
    for chain in chains:
        publications = chain["publications"]
        uri = str(publications[-1]["nanopub_uri"])
        network = nanopub_network.classify(
            None if problem else states.get(uri),
            recorded=[str(p["nanopub_uri"]) for p in publications],
            published_at=str(publications[-1]["published_at"]),
        )
        # A retraction on its way: the network holds the version as current until it shows the retraction.
        head = network["head"] or (uri if network["status"] == "waiting" else None)
        if head and network["status"] in ("current", "waiting") and record_store.retracted_recently(
            head, within_seconds=nanopub_network.WAITING_SECONDS
        ):
            network = {**network, "status": "retracting"}
        items.append({**chain, "network": network})
    return PublicationsResponse.model_validate(
        {
            "publications": items,
            "network_problem": _problem_info(problem) if problem else None,
            "checked_at": utc_iso(),
        }
    )


@router.post(
    f"{API_PREFIX}/publications/resolve",
    response_model=ResolvedPublicationResponse,
    dependencies=[Depends(require(Capability.SAVE_AND_REVIEW))],
    tags=["Publications"],
)
def resolve_publication(
    req: ResolvePublicationRequest,
    user: Dict[str, Any] = Depends(require_current_user),
) -> ResolvedPublicationResponse:
    """Say what a link names: its current version, whose it is here, and its description for a copy.

    Raises:
        HTTPException: 400 for a reference that names no nanopublication or no variable; 404, marked as the network's,
            when the network does not know it.
        NetworkHTTPException: When the network cannot be asked.
    """
    reference = req.reference.strip()
    # A variable published before IRIs took their first nanopublication's code is named with a date and time, and only
    # the network knows its nanopublications; a Nanodash page names the variable in its `id`.
    try:
        dated = urllib.parse.parse_qs(urllib.parse.urlparse(reference).query).get("id", [reference])[0].strip()
    except ValueError:  # a host with an unclosed bracket names no variable; it is refused below as no link
        dated = ""
    if nanopub_network.DATED_VARIABLE.match(dated):
        nanopub_uri = ""
    else:
        dated = ""
        try:
            nanopub_uri = normalize_target_nanopub_uri(req.reference)
        except RuntimeError as e:
            raise HTTPException(status_code=400, detail=NOT_A_LINK) from e
        if not nanopub_network.NANOPUB_URI.match(nanopub_uri):
            raise HTTPException(status_code=400, detail=NOT_A_LINK)
    try:
        if dated:
            nanopub_uri = nanopub_network.introducing_nanopub(dated) or ""
            if not nanopub_uri:
                raise HTTPException(
                    status_code=404,
                    detail={"message": NOT_KNOWN, "source": "nanopub_network", "service": "query", "reason": "not_found"},
                )
        state = nanopub_network.chain_states([nanopub_uri], fresh=True)[nanopub_uri]
        owner = record_store.owner_of([nanopub_uri])
        if state.status == "not_indexed":
            # Only a publication of this account's, moments old, may be unknown to the network and still be opened.
            if owner is None or owner["user_id"] != int(user["id"]):
                raise HTTPException(
                    status_code=404,
                    detail={"message": NOT_KNOWN, "source": "nanopub_network", "service": "query", "reason": "not_found"},
                )
            status, head = "waiting", nanopub_uri
        elif state.status == "current":
            status, head = "current", str(state.head)
        else:
            status, head = state.status, None
        if owner is None and state.heads:
            members = nanopub_network.chain_members(list(state.heads))
            owner = record_store.owner_of(sorted({member for listed in members.values() for member in listed}))
        if head:
            source = head
            # Retracted moments ago by this service: the network still shows it as current, but it is withdrawn.
            if record_store.retracted_recently(head, within_seconds=nanopub_network.WAITING_SECONDS):
                status, head = "retracted", None
        elif state.heads:  # forked: a copy of one of the current versions
            source = state.heads[0]
        elif state.status == "retracted":  # a copy of the version that was retracted, the newest of the chain
            source = nanopub_network.newest_version(nanopub_uri)
            owner = owner or record_store.owner_of([source])
        else:
            source = nanopub_uri
        variable = nanopub_network.read_variable(source)
    except NetworkProblem as problem:
        raise NetworkHTTPException(problem) from problem
    if (None, RDF.type, nanopub_network.IADOPT_VARIABLE) not in variable.assertion:
        raise HTTPException(status_code=400, detail=NOT_A_VARIABLE)
    try:
        ours = variable.public_key == nanopub_network.service_public_key()
    except RuntimeError:  # signing is not configured here: only records can tell
        ours = owner is not None
    if not ours:
        relation = "another_key"
    elif owner is None:
        relation = "unowned"
    elif owner["user_id"] == int(user["id"]):
        relation = "yours"
    else:
        relation = "another_account"
    return ResolvedPublicationResponse(
        nanopub_uri=nanopub_uri,
        status=status,
        head=head,
        relation=relation,
        record_id=owner["record_id"] if relation == "yours" and owner else None,
        variable_uri=variable.variable_uri,
        label=variable.label,
        turtle=variable.turtle(),
    )


@router.get(
    f"{API_PREFIX}/publications/{{record_id}}/latest",
    response_model=ContinuePublicationResponse,
    dependencies=[Depends(require(Capability.SAVE_AND_REVIEW))],
    tags=["Publications"],
)
def latest_publication(
    record_id: str = RECORD_ID_PATH,
    user: Dict[str, Any] = Depends(require_current_user),
) -> ContinuePublicationResponse:
    """Return the current version of one of the account's published variables, to make a new version of it.

    The description comes from the network, which has the final say; the record's own state comes from this
    service, so the workspace carries on with the same record and a new version keeps the variable's IRI. A record
    that is not this account's, or never published, answers 404; a retracted or forked variable answers 409.

    Raises:
        NetworkHTTPException: When the network cannot be asked or no longer shows the variable.
    """
    state = record_store.continue_state(user=user, record_id=record_id)
    try:
        target = network_head(state["publications"])
        variable = nanopub_network.read_variable(target["head"])
    except NetworkProblem as problem:
        raise NetworkHTTPException(problem) from problem
    described = variable.turtle()
    return ContinuePublicationResponse(
        record_id=state["record_id"],
        version=state["version"],
        stored_turtle=state["turtle"],
        turtle=described,
        head=target["head"],
        status=target["status"],
        variable_uri=variable.variable_uri or state["variable_uri"],
        label=variable.label,
        marked_version=state["marked_version"],
        mark_holds=state["mark_holds"],
        unchanged=same_description(parse_turtle(state["turtle"]), parse_turtle(described)),
    )


def _one_retraction_per_record(record_id: str = RECORD_ID_PATH) -> Iterator[None]:
    # The key publishing the record holds too, so the two cannot cross.
    with nanopub_network.only_one_send(f"record:{record_id}"):
        yield


@router.post(
    f"{API_PREFIX}/publications/{{record_id}}/retract",
    response_model=RetractNanopubResponse,
    dependencies=[Depends(require(Capability.RETRACT_OWN)), Depends(_one_retraction_per_record)],
    tags=["Publications"],
)
def retract_own_publication(
    req: RetractOwnRequest,
    request: Request,
    record_id: str = RECORD_ID_PATH,
    user: Dict[str, Any] = Depends(require_current_user),
) -> RetractNanopubResponse:
    """Retract one of the account's published variables: its current version, as the network says.

    Retracting the current version withdraws the variable; the versions before it were already replaced. The
    retraction is signed with the service's key, which signed the variable, and every attempt is kept in the audit
    log. A record that is not this account's, or never published, answers 404; a forked variable answers 409. When
    the registry's answer is lost, the retraction is read back: if it arrived, the answer is a success.

    Raises:
        Refusal: When the variable was already retracted, or was signed with another key.
        NetworkProblem: When the network cannot be asked, refuses the retraction, or leaves unknown whether it
            arrived (``unconfirmed``); it is answered as a :class:`NetworkHTTPException`.
        HTTPException: 400 for a creator ORCID the person can fix; 502 when ORCID gives no answer; 500 when signing
            is not configured or the retraction fails otherwise.
    """
    start = time.perf_counter()
    audit_payload = {"record_id": record_id, "creator_orcid_id": req.creator_orcid_id}

    def audit(status_code: int, *, error: Optional[str] = None, response: Optional[Dict[str, Any]] = None,
              target: Optional[str] = None) -> None:
        auth_store.audit_event(
            action="nanopub.retract",
            user=user,
            request=request,
            status_code=status_code,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload=audit_payload,
            response_payload=response,
            metadata={"record_id": record_id, "target_nanopub_uri": target} if target else {"record_id": record_id},
            error=error,
        )

    target: Optional[str] = None
    try:
        state = record_store.continue_state(user=user, record_id=record_id)
        try:
            target = str(network_head(state["publications"])["head"])
        except Refusal as refused:
            if isinstance(refused.detail, dict) and refused.detail.get("reason") == "retracted":
                raise Refusal("This variable was already retracted.", "retracted") from refused
            raise
        nanopub = nanopub_network.read_nanopub(target)
        try:
            profile = get_nanopub_profile()
        except RuntimeError as e:  # signing is not configured: this service's problem
            raise HTTPException(status_code=500, detail=str(e)) from e
        if (nanopub.metadata.public_key or "").strip() != (profile.public_key or "").strip():
            raise Refusal(ANOTHER_KEY, "another_key")
        try:
            retraction = build_retraction_nanopub(target, profile, creator_orcid_id=req.creator_orcid_id)
        except RuntimeError as e:  # the creator's ORCID, which the person can fix
            raise HTTPException(status_code=400, detail=str(e)) from e
        try:
            published = nanopub_network.send(retraction)
        except requests.RequestException as error:
            if not nanopub_network.arrived(retraction.source_uri):
                reason, message = nanopub_network.failure(error, what="publish the retraction")
                if reason != "rejected":
                    reason, message = "unconfirmed", UNCONFIRMED.format(what="retraction", link=retraction.source_uri)
                raise NetworkProblem("registry", reason, message) from error
            published = (str(retraction.source_uri), settings.nanopub_publish_server)
    except NetworkProblem as problem:
        answer = NetworkHTTPException(problem)
        audit(answer.status_code, error=problem.message, target=target)
        raise answer from problem
    except HTTPException as refused:
        audit(refused.status_code, error=str(refused.detail), target=target)
        raise
    except OrcidUnavailable as e:  # ORCID's outage, not the person's mistake: the same request may work later
        audit(502, error=str(e), target=target)
        raise HTTPException(status_code=502, detail=str(e)) from e
    except Exception as e:  # nothing else may leave this irreversible route without an audit row
        audit(500, error=f"Retraction failed: {e}", target=target)
        raise HTTPException(status_code=500, detail=f"Retraction failed: {e}") from e
    nanopub_network.forget([*(p["nanopub_uri"] for p in state["publications"]), target])
    response = RetractNanopubResponse(
        retraction_url=str(published[0]), published_to=str(published[1]), retracted_nanopub_url=str(target)
    )
    audit(200, response=response.model_dump(), target=target)
    return response
