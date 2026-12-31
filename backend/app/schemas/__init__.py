"""Pydantic v2 contracts for the I-ADOPT API.

This package is the single source of truth for the data shapes that cross the
service's boundaries: HTTP request bodies and HTTP response bodies. It re-exports
the models the routers import from it.

Layering: ``schemas`` is a leaf — it depends only on ``app.core.config`` and
``app.core.text`` (also leaves), never on routers/services. This keeps the dependency direction
(routers → services → clients → core/schemas) acyclic.
"""

from __future__ import annotations

from .requests import CatalogueLookupRequest, CreateVariableSetRequest, ResolvePublicationRequest, RetractOwnRequest
from .responses import (
    AccountHistoryResponse,
    AdminStatsResponse,
    AlertTestResponse,
    AuditResponse,
    AuthUserResponse,
    CatalogueLookupResponse,
    CommunitiesResponse,
    ContinuePublicationResponse,
    CurrentUserResponse,
    DecomposeResponse,
    ModelCheckResponse,
    ModelOptionsResponse,
    MonitoringResponse,
    NanopubPreparationOptionsResponse,
    PublicationsResponse,
    PublishNanopubResponse,
    ReadyzResponse,
    RecordEventResponse,
    RecordStartedResponse,
    RecordSummaryResponse,
    ResolvedPublicationResponse,
    RetractNanopubResponse,
    SavedOrcidsResponse,
    SignOutResponse,
    StatusOkResponse,
    UserResponse,
    UsersResponse,
    VariableSet,
    VariableSetsResponse,
)

__all__ = [
    # requests
    "CatalogueLookupRequest",
    "CreateVariableSetRequest",
    "ResolvePublicationRequest",
    "RetractOwnRequest",
    # responses
    "AccountHistoryResponse",
    "AdminStatsResponse",
    "AlertTestResponse",
    "AuditResponse",
    "AuthUserResponse",
    "CatalogueLookupResponse",
    "CommunitiesResponse",
    "ContinuePublicationResponse",
    "CurrentUserResponse",
    "DecomposeResponse",
    "ModelCheckResponse",
    "ModelOptionsResponse",
    "MonitoringResponse",
    "NanopubPreparationOptionsResponse",
    "PublicationsResponse",
    "PublishNanopubResponse",
    "ReadyzResponse",
    "RecordEventResponse",
    "RecordStartedResponse",
    "RecordSummaryResponse",
    "ResolvedPublicationResponse",
    "RetractNanopubResponse",
    "SavedOrcidsResponse",
    "SignOutResponse",
    "StatusOkResponse",
    "UserResponse",
    "UsersResponse",
    "VariableSet",
    "VariableSetsResponse",
]
