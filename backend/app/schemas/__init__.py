"""Pydantic v2 contracts for the I-ADOPT API.

This package is the single source of truth for the data shapes that cross the
service's boundaries: HTTP request bodies and HTTP response bodies. It re-exports
the models the routers import from it.

Layering: ``schemas`` is a leaf — it depends only on ``app.core.config`` (also a
leaf), never on routers/services. This keeps the dependency direction
(routers → services → clients → core/schemas) acyclic.
"""

from __future__ import annotations

from .requests import CatalogueLookupRequest, ResolvePublicationRequest, RetractOwnRequest
from .responses import (
    AccountHistoryResponse,
    AdminStatsResponse,
    AlertTestResponse,
    AuditResponse,
    AuthUserResponse,
    CatalogueLookupResponse,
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
)

__all__ = [
    # requests
    "CatalogueLookupRequest",
    "ResolvePublicationRequest",
    "RetractOwnRequest",
    # responses
    "AccountHistoryResponse",
    "AdminStatsResponse",
    "AlertTestResponse",
    "AuditResponse",
    "AuthUserResponse",
    "CatalogueLookupResponse",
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
]
