"""Catalogue route: whether a definition's variable is already in the I-ADOPT catalogue (issue 7).

The lookup itself is ``services.catalogue_lookup``. It sends one embedding request for the definition (and, the
first time, for the catalogue's texts) to PSNC, or to OpenRouter when PSNC gives no vectors or is held back while runs
may fall back there, so it is open to the accounts that may decompose. Nothing of it is kept:
neither the definition nor the answer goes into a record or the audit log.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from ..access.dependencies import require
from ..access.policy import Capability
from ..core.dependencies import API_PREFIX
from ..schemas import CatalogueLookupRequest, CatalogueLookupResponse
from ..services import catalogue_lookup
from ..services.nanopub_network import NetworkHTTPException, NetworkProblem

router = APIRouter()

NO_DEFINITION = "Enter a definition to look for in the catalogue."


@router.post(
    f"{API_PREFIX}/catalogue/lookup",
    response_model=CatalogueLookupResponse,
    dependencies=[Depends(require(Capability.DECOMPOSE))],
    tags=["Catalogue"],
)
def lookup_definition(req: CatalogueLookupRequest) -> CatalogueLookupResponse:
    """Say whether a definition's variable already exists in the I-ADOPT catalogue, or which come nearest.

    Only a variable whose text is the same definition already exists. Otherwise up to three similar ones are listed
    for the person to judge, or the closest as an example when none is similar; their similarity never says that a
    variable exists. When PSNC gives no vectors, the answer still says whether the same definition is there, and
    ``nearest_problem`` says why nothing similar is listed.

    Raises:
        HTTPException: 400 for a definition of nothing but spaces.
        NetworkHTTPException: 502 or 504, marked as the network's, when the network cannot list the catalogue and
            no earlier list is at hand.
    """
    if not req.definition.strip():
        raise HTTPException(status_code=400, detail=NO_DEFINITION)
    try:
        answer = catalogue_lookup.lookup(req.definition)
    except NetworkProblem as problem:
        raise NetworkHTTPException(problem) from problem
    return CatalogueLookupResponse.model_validate(answer)
