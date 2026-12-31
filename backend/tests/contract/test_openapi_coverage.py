"""Assert the OpenAPI schema fully describes the functional API surface.

Every functional route is in the schema with a ``response_model``.
This test locks that in: it fails if a functional route silently drops out of the
schema (e.g. a stray ``include_in_schema=False``).

The three meta-endpoints ``/api/docs``, ``/api/redoc``, ``/api/openapi.json`` are
intentionally excluded — they serve the documentation itself.
"""

from __future__ import annotations

import app.main as m  # type: ignore[import-not-found]

EXPECTED_PATHS = {
    "/api/admin/audit",
    "/api/admin/stats",
    "/api/admin/model-check",
    # Gatus's checks on the admin page, and the owner's test alert through Gatus.
    "/api/admin/monitoring",
    "/api/admin/alerts/test",
    "/api/admin/users",
    "/api/admin/users/{user_id}",
    # An account's history, blocks, approval and admin role.
    "/api/admin/users/{user_id}/history",
    "/api/admin/users/{user_id}/block",
    "/api/admin/users/{user_id}/unblock",
    # The approval of accounts.
    "/api/admin/users/{user_id}/approve",
    "/api/admin/users/{user_id}/withdraw-approval",
    "/api/admin/users/{user_id}/grant-admin",
    "/api/admin/users/{user_id}/revoke-admin",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/me",
    "/api/auth/me/orcids",
    "/api/auth/me/orcids/{orcid_id}",
    # An account changes its own password.
    "/api/auth/me/password",
    "/api/auth/verify",
    # The identity provider's sign-in and sign-out.
    "/api/auth/verify/admin",
    "/api/auth/callback",
    "/api/auth/end-session",
    "/api/auth/backchannel-logout",
    "/api/decompose",
    "/api/decompose/stream",
    "/api/events",
    "/api/health",
    "/api/livez",
    "/api/model-options",
    "/api/nanopub/preparation-options",
    "/api/nanopub/publish",
    "/api/nanopub/retract",
    "/api/readyz",
    "/api/records",
    "/api/records/{record_id}",
    "/api/records/{record_id}/events",
    # An account's published variables.
    "/api/publications",
    "/api/publications/resolve",
    "/api/publications/{record_id}/latest",
    "/api/publications/{record_id}/retract",
    "/api/variable-sets",
    "/api/variable-sets/communities",
}

# Every functional route now declares a response_model → these schemas must exist.
EXPECTED_SCHEMAS = {
    "DecomposeRequest",
    "DecomposeResponse",
    "ModelOptionsResponse",
    "NanopubPreparationOptionsResponse",
    "PublishNanopubRequest",
    "PublishNanopubResponse",
    "RetractNanopubRequest",
    "RetractNanopubResponse",
    "LoginRequest",
    "ChangePasswordRequest",
    "AuthUserResponse",
    "PublicUser",
    "SaveOrcidRequest",
    "SavedOrcid",
    "SavedOrcidsResponse",
    "FrontendEventRequest",
    "AdminCreateUserRequest",
    "AdminUpdateUserRequest",
    "UserResponse",
    "UsersResponse",
    "AuditResponse",
    "AuditEvent",
    "AdminStatsResponse",
    "ModelCheckResponse",
    "MonitoringResponse",
    "MonitorCheck",
    "AlertTestResponse",
    "ReadyzResponse",
    "StatusOkResponse",
    "StartRecordRequest",
    "RecordEventRequest",
    "RecordChange",
    "ClientInfo",
    "RecordStartedResponse",
    "RecordEventResponse",
    "RecordSummaryResponse",
    "PublicationsResponse",
    "ResolvePublicationRequest",
    "ResolvedPublicationResponse",
    "ContinuePublicationResponse",
    "RetractOwnRequest",
    "CreateVariableSetRequest",
    "VariableSet",
    "VariableSetsResponse",
    "Community",
    "CommunitiesResponse",
}


def test_openapi_documents_all_functional_routes():
    """All functional routes appear in the OpenAPI paths."""
    spec = m.app.openapi()
    documented = set(spec["paths"].keys())
    missing = EXPECTED_PATHS - documented
    assert not missing, f"functional routes missing from OpenAPI: {sorted(missing)}"


def test_meta_endpoints_remain_hidden():
    """The documentation meta-endpoints stay out of the schema by design."""
    spec = m.app.openapi()
    documented = set(spec["paths"].keys())
    for hidden in ("/api/docs", "/api/redoc", "/api/openapi.json"):
        assert hidden not in documented


def test_openapi_exposes_contract_schemas():
    """The request/response models are present as component schemas."""
    spec = m.app.openapi()
    schemas = set(spec.get("components", {}).get("schemas", {}).keys())
    missing = EXPECTED_SCHEMAS - schemas
    assert not missing, f"expected component schemas missing: {sorted(missing)}"
