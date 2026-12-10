"""Authentication routes: login, the owner's login, verify, me, logout, and the account's saved ORCID iDs.

Local username/password authentication, the owner's own password sign-in in every mode
(``components/owner-sign-in.md``) and, where it is switched on, the trip to ROHub and back
(``app.oidc.flow``), both with HMAC-signed session cookies backed by the ``auth_store`` singleton in
``core.dependencies``.
"""

from __future__ import annotations

import time
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse

from ..access.dependencies import AccessRefused, require
from ..access.policy import AccessState, Capability, Decision, decide
from ..access.state import access_state
from ..accounts import AccountRefused
from ..auth import PASSWORD, ROHUB
from ..core.dependencies import (
    API_PREFIX,
    OWNER_LOGIN_PATH,
    PASSWORD_BY_COMMAND,
    account_store,
    auth_store,
    public_user,
    require_current_user,
)
from ..guards import OWNER_SIGN_IN, PASSWORD_CHANGE, account_key, refuse_if_limited
from ..oidc import flow
from ..oidc.settings import current as sign_in_settings
from ..schemas import AuthUserResponse, CurrentUserResponse, SavedOrcidsResponse, SignOutResponse
from ..schemas.requests import ChangePasswordRequest, LoginRequest, OwnerLoginRequest, SaveOrcidRequest
from ..services.orcid import cached_orcid_display_name, canonical_orcid_uri

router = APIRouter()

END_SESSION_PATH = f"{API_PREFIX}/auth/end-session"

PASSWORDS_NEED_ACCOUNTS = {
    "detail": "Passwords need accounts, and authentication is disabled.",
    "reason": "accounts_disabled",
}


async def request_body(request: Request) -> bytes:
    """FastAPI dependency: the request's body as it came.

    Args:
        request: The request.
    """
    return await request.body()


@router.post(f"{API_PREFIX}/auth/login", response_model=AuthUserResponse, tags=["Auth"])
def login(req: LoginRequest, request: Request) -> JSONResponse:
    """Authenticate a user and set the session cookie; audit success/failure.

    It also ends a ROHub session of the same browser, and answers 401 for invalid credentials. The
    authentication middleware refuses it where only ROHub signs people in.
    """
    start = time.perf_counter()
    if not auth_store.enabled:
        return password_sign_in(request, req.username, auth_store.user_from_request(request), None, start)
    user, cookie = auth_store.authenticate(req.username, req.password, request) or (None, None)
    return password_sign_in(request, req.username, user, cookie, start)


@router.post(OWNER_LOGIN_PATH, response_model=AuthUserResponse, tags=["Auth"])
def owner_login(req: OwnerLoginRequest, request: Request) -> JSONResponse:
    """Sign the owner in with their password, in every sign-in mode (owner-sign-in, section 3).

    Only the account the owner binding resolves to signs in here. Every other request with a valid body
    gets the password route's refusal, 401, after the same work; the limit counts it after the body's
    validation and answers 429 beyond it. With authentication disabled it answers as the password route
    does.
    """
    start = time.perf_counter()
    if not auth_store.enabled:
        return password_sign_in(request, req.username, auth_store.user_from_request(request), None, start, route="owner")
    refuse_if_limited(OWNER_SIGN_IN, request)
    user, cookie = auth_store.authenticate_owner(req.username, req.password, request) or (None, None)
    return password_sign_in(request, req.username, user, cookie, start, route="owner")


def password_sign_in(
    request: Request,
    username: str,
    user: Optional[Dict[str, Any]],
    cookie: Optional[str],
    start: float,
    *,
    route: Optional[str] = None,
) -> JSONResponse:
    """Answer a password sign-in: set its session's cookie and clear a ROHub one of the same browser, or refuse; audit.

    Args:
        request: The request.
        username: The name as given, for the audit.
        user: The account that signed in, or ``None``.
        cookie: The cookie value of the session the sign-in started; ``None`` with authentication disabled.
        start: When the request began, for its latency.
        route: ``owner`` for the owner's route, recorded in the audit's metadata.

    Raises:
        HTTPException: 401 without an account.
    """
    metadata = {"route": route} if route else None
    if not user:
        auth_store.audit_event(
            action="auth.login_failed",
            request=request,
            status_code=401,
            latency_ms=round((time.perf_counter() - start) * 1000),
            request_payload={"username": username},
            metadata=metadata,
            error="Invalid username or password.",
        )
        raise HTTPException(status_code=401, detail="Invalid username or password.")

    response = JSONResponse({"user": public_user(user), "auth_enabled": auth_store.enabled})
    if cookie is not None:
        # The store ended the browser's ROHub session with the account's others.
        auth_store.clear_rohub_cookie(request, response)
        auth_store.set_session_cookie(response, cookie)
    auth_store.audit_event(
        action="auth.login",
        user=user,
        request=request,
        status_code=200,
        latency_ms=round((time.perf_counter() - start) * 1000),
        request_payload={"username": username},
        response_payload={"user": public_user(user)},
        metadata=metadata,
    )
    return response


@router.get(
    f"{API_PREFIX}/auth/verify",
    status_code=204,
    dependencies=[Depends(require(Capability.SESSION))],
    tags=["Auth"],
)
def verify_auth() -> Response:
    """Return 204 if the request carries a valid session, else 401 (nginx auth_request)."""
    return Response(status_code=204)


@router.get(
    f"{API_PREFIX}/auth/verify/admin",
    status_code=204,
    dependencies=[Depends(require(Capability.VIEW_ACTIVITY))],
    tags=["Auth"],
)
def verify_admin() -> Response:
    """Return 204 for an admin or the owner, 401 without a session, 403 otherwise (nginx auth_request)."""
    return Response(status_code=204)


@router.get(
    f"{API_PREFIX}/auth/login",
    status_code=303,
    response_class=Response,
    dependencies=[Depends(flow.rohub_switched_on)],
    tags=["Auth"],
)
def start_rohub_sign_in(request: Request) -> Response:
    """Send the browser to ROHub to sign in; ``redirect`` is the page of the application to come back to."""
    return flow.start(request)


@router.get(
    f"{API_PREFIX}/auth/callback",
    status_code=303,
    response_class=Response,
    dependencies=[Depends(flow.rohub_switched_on)],
    tags=["Auth"],
)
def finish_rohub_sign_in(request: Request) -> Response:
    """Take the browser back from ROHub and start its session, or send it to the sign-in page with a code."""
    return flow.finish(request)


@router.get(
    END_SESSION_PATH,
    status_code=303,
    response_class=Response,
    dependencies=[Depends(flow.rohub_switched_on)],
    tags=["Auth"],
)
def end_rohub_session(request: Request) -> Response:
    """Send the browser to ROHub's sign-out page."""
    return flow.end_session(request)


@router.post(
    f"{API_PREFIX}/auth/backchannel-logout",
    dependencies=[Depends(flow.rohub_switched_on)],
    tags=["Auth"],
)
def rohub_backchannel_logout(request: Request, body: bytes = Depends(request_body)) -> Response:
    """End the sessions ROHub's logout token names; called by ROHub itself."""
    return flow.backchannel_logout(request, body)


def capability_entry(capability: Capability, decision: Decision) -> Dict[str, Any]:
    """Return one capability's entry in ``GET /api/auth/me`` (access-policy, section 7).

    Args:
        capability: The capability.
        decision: Its decision for the session.
    """
    entry: Dict[str, Any] = {"allowed": decision.allowed, "reason": decision.reason, "message": decision.message}
    if capability is Capability.DECOMPOSE:
        entry["uses_left_today"] = decision.uses_left_today
        entry["resets_at"] = decision.resets_at.isoformat() if decision.resets_at else None
    return entry


@router.get(
    f"{API_PREFIX}/auth/me",
    response_model=CurrentUserResponse,
    # Only decompose has uses_left_today and resets_at.
    response_model_exclude_unset=True,
    dependencies=[Depends(require(Capability.SESSION))],
    tags=["Auth"],
)
def current_user(
    request: Request,
    user: Dict[str, Any] = Depends(require_current_user),
    state: AccessState = Depends(access_state),
) -> Dict[str, Any]:
    """Return the authenticated user, whether auth is enabled, what the session may do, and its CSRF token."""
    session = auth_store.session_of(request)
    return {
        "user": public_user(user),
        "auth_enabled": auth_store.enabled,
        "capabilities": {
            capability.value: capability_entry(capability, decision) for capability, decision in decide(state).items()
        },
        "sign_in": session.kind if session else None,
        "csrf_token": session.csrf_token if session else None,
    }


@router.post(
    f"{API_PREFIX}/auth/logout",
    response_model=SignOutResponse,
    dependencies=[Depends(require(Capability.SESSION))],
    tags=["Auth"],
)
def logout(request: Request, user: Dict[str, Any] = Depends(require_current_user)) -> JSONResponse:
    """Delete the browser's sessions, clear their cookies, and audit the logout; nothing is asked of ROHub."""
    session = auth_store.session_of(request)
    auth_store.delete_session(request)
    response = JSONResponse(
        {"status": "ok", "end_session_url": END_SESSION_PATH if session and session.kind == ROHUB else None}
    )
    if session is None or session.kind == PASSWORD or auth_store.cookie_name in request.cookies:
        auth_store.clear_session_cookie(response)
    auth_store.clear_rohub_cookie(request, response)
    auth_store.audit_event(action="auth.logout", user=user, request=request, status_code=200)
    return response


@router.post(
    f"{API_PREFIX}/auth/me/password",
    status_code=204,
    response_class=Response,
    dependencies=[Depends(require(Capability.SESSION))],
    tags=["Auth"],
)
def change_password(
    req: ChangePasswordRequest, request: Request, user: Dict[str, Any] = Depends(require_current_user)
) -> Response:
    """Change the signed-in account's own password, given its current one (password-change, section 3).

    A change ends every session of the account and starts a new one for this browser. The limit counts
    each request with a valid body, per account, before a password is checked. A change and a wrong
    current password are audited, without either password.

    Raises:
        AccessRefused: 409 without accounts, 400 where only ROHub signs people in or for an account without
            a password, 403 for a wrong current password.
    """
    start = time.perf_counter()
    if not auth_store.enabled:
        raise AccessRefused(409, PASSWORDS_NEED_ACCOUNTS)
    if not sign_in_settings().password:
        raise AccessRefused(400, PASSWORD_BY_COMMAND)
    refuse_if_limited(PASSWORD_CHANGE, request, account_key(user["id"]))
    try:
        cookie = account_store.change_own_password(user["id"], req.current_password, req.new_password, request)
    except AccountRefused as e:
        if e.reason == "wrong_password":
            auth_store.audit_event(
                action="auth.password_change_failed",
                user=user,
                request=request,
                status_code=e.status_code,
                latency_ms=round((time.perf_counter() - start) * 1000),
                error=e.message,
            )
        raise AccessRefused(e.status_code, {"detail": e.message, "reason": e.reason}) from e
    response = Response(status_code=204)
    # The change ended the browser's ROHub session with the account's others.
    auth_store.clear_rohub_cookie(request, response)
    auth_store.set_session_cookie(response, cookie)
    auth_store.audit_event(
        action="auth.password_changed",
        user=user,
        request=request,
        status_code=204,
        latency_ms=round((time.perf_counter() - start) * 1000),
    )
    return response


@router.get(
    f"{API_PREFIX}/auth/me/orcids",
    response_model=SavedOrcidsResponse,
    dependencies=[Depends(require(Capability.ACCOUNT_DATA))],
    tags=["Auth"],
)
def saved_orcids(user: Dict[str, Any] = Depends(require_current_user)) -> Dict[str, Any]:
    """Return the ORCID iDs the signed-in user saved, most recently used first."""
    return {"orcids": auth_store.list_orcids(user["id"])}


@router.post(
    f"{API_PREFIX}/auth/me/orcids",
    response_model=SavedOrcidsResponse,
    dependencies=[Depends(require(Capability.ACCOUNT_DATA))],
    tags=["Auth"],
)
def save_orcid(
    req: SaveOrcidRequest,
    request: Request,
    user: Dict[str, Any] = Depends(require_current_user),
) -> Dict[str, Any]:
    """Save an ORCID iD to the signed-in account, or mark a saved one as just used.

    A newly saved iD is audited; marking one as used is not. The public name comes from
    the names publish and retract already resolved in this process, so this route never
    calls ORCID.

    Raises:
        HTTPException: 400 on a malformed iD or a full list.
    """
    try:
        orcid = canonical_orcid_uri(req.orcid)
        orcids, created = auth_store.save_orcid(user["id"], orcid, cached_orcid_display_name(orcid))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    if created:
        auth_store.audit_event(
            action="auth.orcid_saved",
            user=user,
            request=request,
            status_code=200,
            request_payload=req.model_dump(),
            response_payload={"orcid": orcid},
        )
    return {"orcids": orcids}


@router.delete(
    f"{API_PREFIX}/auth/me/orcids/{{orcid_id}}",
    response_model=SavedOrcidsResponse,
    dependencies=[Depends(require(Capability.ACCOUNT_DATA))],
    tags=["Auth"],
)
def remove_saved_orcid(
    orcid_id: str,
    request: Request,
    user: Dict[str, Any] = Depends(require_current_user),
) -> Dict[str, Any]:
    """Remove a saved ORCID iD, given as the bare iD, from the signed-in account; audit it.

    Raises:
        HTTPException: 400 on a malformed iD; 404 if it is not saved.
    """
    try:
        orcid = canonical_orcid_uri(orcid_id)
        orcids = auth_store.remove_orcid(user["id"], orcid)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except LookupError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    auth_store.audit_event(
        action="auth.orcid_removed",
        user=user,
        request=request,
        status_code=200,
        request_payload={"orcid_id": orcid_id},
        response_payload={"orcid": orcid},
    )
    return {"orcids": orcids}
