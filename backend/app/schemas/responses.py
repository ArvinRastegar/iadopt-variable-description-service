"""Response body models for the I-ADOPT API.

Every model here is shaped to serialize **byte-identically** to the dict the
corresponding route returns today (field order preserved, nullable fields kept as
``Optional[...] = None`` so FastAPI emits explicit ``null``). Adding these as
``response_model=`` lets the OpenAPI schema describe every route without changing
any output.

Two fields are intentionally left as free-form dicts (documented, not closed):
``DecomposeResponse.parsed_json`` and ``DecomposeResponse.enriched_json``: the model
can answer in several shapes and linking adds ``*URI`` keys only where it finds them,
so a closed schema could refuse a valid answer. Audit ``request_payload``/``response_payload``/
``metadata`` are JSON-serialized **strings** (or null), not nested objects, per the
storage format in ``AuthStore._payload_to_text``.
"""

from __future__ import annotations

from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

# --------------------------------------------------------------------------- #
# Decomposition
# --------------------------------------------------------------------------- #


class DecomposeResponse(BaseModel):
    """The complete result of a decomposition pipeline run.

    Attributes:
        raw_llm_output: The raw model output (reasoning + content) as displayed.
        parsed_json: The parsed/coerced LLM prediction (free-form; see domain docs).
        schema_valid: Whether the prediction passed schema + semantic validation.
        validation_errors: Human-readable validation error lines (empty if valid).
        enriched_json: The prediction plus dynamic entity-link ``*URI`` keys: Wikidata, QUDT
            or OM IRIs (free-form).
        ttl: The generated I-ADOPT Turtle serialization.
        record_id: The decomposition record this run started, whose version 0 is ``ttl``;
            ``None`` when nothing is recorded.
        model_provider: The provider whose model answered: the requested one, or ``openrouter`` when a run on
            PSNC went to the fallback.
        model_name: The model that answered.
    """

    raw_llm_output: str
    parsed_json: Dict[str, Any]
    schema_valid: bool
    validation_errors: List[str]
    enriched_json: Dict[str, Any]
    ttl: str
    record_id: Optional[str] = None
    model_provider: Optional[str] = None
    model_name: Optional[str] = None


class ProviderConfig(BaseModel):
    """One provider's entry in the model-options ``providers`` map.

    Attributes:
        label: Human-readable provider label (e.g. ``"PSNC"``).
        default_model_name: The provider's default model.
        model_names: All model names the provider exposes to the UI.
    """

    label: str
    default_model_name: str
    model_names: List[str]


class ModelOptionsResponse(BaseModel):
    """Backend-managed model options for the frontend dropdown (``/api/model-options``).

    Attributes:
        default_model_provider: The default provider key.
        default_model_name: The default model for the default provider.
        model_names: Allowed model names for the default provider.
        providers: Per-provider configuration, keyed by provider name.
    """

    default_model_provider: str
    default_model_name: str
    model_names: List[str]
    providers: Dict[str, ProviderConfig]


# --------------------------------------------------------------------------- #
# Nanopub
# --------------------------------------------------------------------------- #


class NanopubPreparationOptionsResponse(BaseModel):
    """Metadata constants for preparing pasted Turtle (``/api/nanopub/preparation-options``).

    Attributes:
        conforms_to_uri: The I-ADOPT ``dct:conformsTo`` target URI.
        created_with_label: The ``pav:createdWith`` label.
    """

    conforms_to_uri: str
    created_with_label: str


class PublishNanopubResponse(BaseModel):
    """Result of publishing a nanopublication (``/api/nanopub/publish``).

    Attributes:
        nanopub_url: The URI of the newly published nanopub.
        published_to: The registry/server it was published to.
        variable_identifier: The variable identifier extracted from the assertion.
        variable_uri: The variable resource URI.
    """

    nanopub_url: str
    published_to: str
    variable_identifier: str
    variable_uri: str


class RetractNanopubResponse(BaseModel):
    """Result of retracting a nanopublication (``/api/nanopub/retract``).

    Attributes:
        retraction_url: The URI of the published retraction nanopub.
        published_to: The registry/server it was published to.
        retracted_nanopub_url: The canonical URI of the retracted nanopub.
    """

    retraction_url: str
    published_to: str
    retracted_nanopub_url: str


class VariableSet(BaseModel):
    """A variable set: a named group that variables can belong to.

    Attributes:
        uri: The set's IRI, which its variables name.
        label: Its name.
        description: What belongs in it.
        nanopub_url: The nanopublication that describes it.
        declared_by: The IRI of the community that declares it.
    """

    uri: str
    label: str
    description: str
    nanopub_url: str
    declared_by: Optional[str] = None


class Community(BaseModel):
    """A published FAIR Implementation Community, which can declare a variable set.

    Attributes:
        uri: Its IRI.
        label: Its name; with the date it was published when several communities have this name.
    """

    uri: str
    label: str


class CommunitiesResponse(BaseModel):
    """Body of ``GET /api/variable-sets/communities``.

    Attributes:
        communities: The published FAIR Implementation Communities, by name.
    """

    communities: List[Community]


class VariableSetsResponse(BaseModel):
    """Body of ``GET /api/variable-sets``: the sets a variable can belong to, by name.

    Attributes:
        sets: The current sets this service published.
    """

    sets: List[VariableSet]


# --------------------------------------------------------------------------- #
# Auth / users
# --------------------------------------------------------------------------- #


class PublicUser(BaseModel):
    """The public projection of a user (``_public_user``), shared by auth/admin routes.

    Field order matches ``app.main._public_user`` exactly.

    Attributes:
        id: User id.
        username: Login name.
        display_name: Display name (falls back to username).
        email: Email address (empty string when unset).
        roles: Assigned roles (subset of ``{"admin", "user"}``).
        is_active: Whether the account is active.
        auth_provider: Authentication provider (``"local"`` or ``"oidc"``).
        external_subject: External subject identifier, if any.
        role: ``user``, ``admin`` or ``owner``, derived for every request.
    """

    id: int
    username: str
    display_name: str
    email: str
    roles: List[str]
    is_active: bool
    auth_provider: str
    external_subject: Optional[str]
    role: str


class AuthUserResponse(BaseModel):
    """Body of ``/api/auth/login``.

    Attributes:
        user: The authenticated user's public projection.
        auth_enabled: Whether authentication is enabled on this deployment.
    """

    user: PublicUser
    auth_enabled: bool


class CapabilityDecision(BaseModel):
    """What the session may do with one capability.

    Attributes:
        allowed: Whether the capability is granted.
        reason: The reason code of a refusal, else ``None``.
        message: The message of a refusal, else ``None``.
        uses_left_today: For ``decompose`` only: the uses left under a daily cap, else ``None``.
        resets_at: For ``decompose`` only: when the daily count resets (ISO-8601), else ``None``.
    """

    allowed: bool
    reason: Optional[str]
    message: Optional[str]
    uses_left_today: Optional[int] = None
    resets_at: Optional[str] = None


class CurrentUserResponse(AuthUserResponse):
    """Body of ``/api/auth/me``.

    Attributes:
        capabilities: What the session may do, keyed by capability name.
        sign_in: What started the session, ``password`` or ``rohub``; ``None`` for the development user.
        csrf_token: What an unsafe request with a ROHub session must carry in ``X-CSRF-Token``;
            ``None`` otherwise.
    """

    capabilities: Dict[str, CapabilityDecision]
    sign_in: Optional[str]
    csrf_token: Optional[str]


class SavedOrcid(BaseModel):
    """One ORCID iD saved to the signed-in account.

    Attributes:
        orcid: Canonical ``https://orcid.org/<iD>`` URI.
        name: Public name from the ORCID record, when it could be resolved.
        created_at: When the iD was saved (ISO-8601 UTC).
        last_used_at: When it was last saved or used to publish or retract (ISO-8601 UTC).
    """

    orcid: str
    name: Optional[str]
    created_at: str
    last_used_at: str


class SavedOrcidsResponse(BaseModel):
    """Body of the ``/api/auth/me/orcids`` routes: the account's iDs, most recently used first."""

    orcids: List[SavedOrcid]


# --------------------------------------------------------------------------- #
# Decomposition records
# --------------------------------------------------------------------------- #


class RecordStartedResponse(BaseModel):
    """Body of ``POST /api/records``.

    Attributes:
        record_id: The new record's id.
        version: Its first version number (always 0).
    """

    record_id: str
    version: int


class RecordEventResponse(BaseModel):
    """Body of ``POST /api/records/{record_id}/events``.

    Attributes:
        record_id: The record's id.
        event: The step's number in the record.
        version: The version the record is on after the step.
        mark_holds: Whether the version most recently marked as best still covers that version (they differ at most
            in nanopublication metadata and names that publishing replaces); false when none is marked.
    """

    record_id: str
    event: int
    version: int
    mark_holds: bool


class RecordVersion(BaseModel):
    """One version of a record.

    Attributes:
        number: The version number (0, 1, 2, ...).
        kind: ``model_draft``, ``imported``, ``edited`` or ``metadata``.
        content_sha256: SHA-256 of the version's canonical graph.
        parent: The number of the version it was made from, or ``None`` for version 0.
        created_at: When it was stored (ISO-8601 UTC).
    """

    number: int
    kind: str
    content_sha256: str
    parent: Optional[int]
    created_at: str


class RecordPublication(BaseModel):
    """One publication of a record's version.

    Attributes:
        version: The published version number.
        nanopub_uri: The nanopublication's URI.
        orcid: The ORCID iD of the person who published it.
        published_at: When it was published (ISO-8601 UTC).
    """

    version: int
    nanopub_uri: str
    orcid: str
    published_at: str


class NetworkStatus(BaseModel):
    """What the nanopub network says about a published variable.

    Attributes:
        status: ``current``; ``waiting`` (this service published it moments ago and the network does not show it
            yet); ``missing`` (published longer ago, and the network still does not show it); ``retracting`` (this
            service retracted it moments ago and the network does not show the retraction yet); ``retracted``;
            ``forked`` (two or more current versions); or ``unknown`` (the network could not be asked).
        head: The current version when there is exactly one.
        heads: Every current version when there are several.
        updated_elsewhere: Whether the current version is one this service did not publish.
    """

    status: str
    head: Optional[str] = None
    heads: List[str] = Field(default_factory=list)
    updated_elsewhere: bool = False


class NetworkProblemInfo(BaseModel):
    """Why the nanopub network could not answer.

    Attributes:
        service: ``query`` or ``registry``.
        reason: ``unreachable``, ``timeout``, ``rejected``, ``bad_answer``, ``missing`` or ``not_found``.
        message: A sentence for the person.
    """

    service: str
    reason: str
    message: str


class PublicationVersion(BaseModel):
    """One nanopublication a record published, as this service recorded it.

    Attributes:
        nanopub_uri: The nanopublication's URI.
        published_at: When it was published (ISO-8601 UTC).
        orcid: The ORCID iD of the person who published it, if recorded.
        version: The record's version it published.
    """

    nanopub_uri: str
    published_at: str
    orcid: Optional[str] = None
    version: int


class PublishedVariableSummary(BaseModel):
    """One of an account's published variables.

    Attributes:
        record_id: The record the variable belongs to.
        label: The variable's label, from the version this service last published.
        variable_uri: The variable's IRI.
        publications: Its publications from this service, oldest first.
        network: What the network says about it.
    """

    record_id: str
    label: Optional[str]
    variable_uri: Optional[str]
    publications: List[PublicationVersion]
    network: NetworkStatus


class PublicationsResponse(BaseModel):
    """Body of ``GET /api/publications``: the signed-in account's published variables.

    Attributes:
        publications: Most recently published first.
        network_problem: Set when the network could not be asked; each variable's status is then ``unknown``.
        checked_at: When the answer was put together (ISO-8601 UTC).
    """

    publications: List[PublishedVariableSummary]
    network_problem: Optional[NetworkProblemInfo] = None
    checked_at: str


class ResolvedPublicationResponse(BaseModel):
    """Body of ``POST /api/publications/resolve``: what a link names and what the person may do with it.

    Attributes:
        nanopub_uri: The nanopublication the link names.
        status: ``current``, ``waiting``, ``retracted`` or ``forked`` (see :class:`NetworkStatus`).
        head: The current version when there is exactly one.
        relation: ``yours`` (a variable of this account's), ``another_account`` (published here by another
            account), ``unowned`` (signed by this service, in no account) or ``another_key`` (signed with another
            key, as in Nanodash: this service can only copy it).
        record_id: The account's record, when the variable is ``yours``.
        variable_uri: The variable's IRI.
        label: The variable's label.
        turtle: The current version's description as Turtle (the version the link names, once retracted), for a copy.
    """

    nanopub_uri: str
    status: str
    head: Optional[str] = None
    relation: str
    record_id: Optional[str] = None
    variable_uri: Optional[str] = None
    label: Optional[str] = None
    turtle: str


class CatalogueEntry(BaseModel):
    """A variable of the I-ADOPT catalogue.

    Attributes:
        nanopub_uri: Its current nanopublication.
        variable_uri: The variable's IRI.
        label: The variable's label.
        text: Its ``skos:definition``, else its ``rdfs:comment``.
        text_field: ``skos:definition`` or ``rdfs:comment``.
    """

    nanopub_uri: str
    variable_uri: str
    label: Optional[str] = None
    text: str
    text_field: str


class CatalogueNeighbour(CatalogueEntry):
    """A catalogue variable near a definition.

    Attributes:
        similarity: The cosine of the two texts' embeddings, rounded to 9 places. It orders the list; it never says
            that two variables are the same.
    """

    similarity: float


class CatalogueInfo(BaseModel):
    """The catalogue a lookup compared with.

    Attributes:
        variables: How many variables were compared.
        listed_at: When the nanopub network listed them (ISO-8601 UTC).
        unread: Listed, but not read from the network or without a text, so not compared.
        query: The version of the catalogue's query that listed them.
    """

    variables: int
    listed_at: str
    unread: int
    query: str


class LookupProblem(BaseModel):
    """Why a lookup lists no similar variables.

    Attributes:
        source: The provider asked last: ``psnc``, or ``openrouter`` on the fallback.
        reason: ``not_configured``, ``timeout``, ``unreachable``, ``refused`` or ``bad_answer``.
        message: Sentences for the person.
    """

    source: str
    reason: str
    message: str


class CatalogueLookupResponse(BaseModel):
    """Body of ``POST /api/catalogue/lookup``: whether a definition's variable is already in the I-ADOPT catalogue.

    Attributes:
        exact: The variables whose text is the definition, case, spaces and punctuation aside but not the signs that
            carry a value. Only these already exist.
        nearest: When there is no such variable, up to three whose similarity reaches the cutoff, the most similar
            first, for the person to judge; when none reaches it, the closest one alone, as an example. Empty when
            they could not be listed.
        similar: Whether the variables in ``nearest`` reach the cutoff; ``false`` for the closest shown as an example.
        nearest_problem: Why ``nearest`` is empty although the catalogue holds variables.
        catalogue: What was compared.
        catalogue_problem: Set when the list compared with is the one from before the network failed to list the
            catalogue (or gave an empty or much shorter list), or when it misses variables the network listed but did
            not give.
    """

    exact: List[CatalogueEntry]
    nearest: List[CatalogueNeighbour]
    similar: bool = False
    nearest_problem: Optional[LookupProblem] = None
    catalogue: CatalogueInfo
    catalogue_problem: Optional[NetworkProblemInfo] = None


class ContinuePublicationResponse(BaseModel):
    """Body of ``GET /api/publications/{record_id}/latest``: what the workspace needs to make a new version.

    Attributes:
        record_id: The record.
        version: The record's latest version number.
        stored_turtle: That version's Turtle, as this service stored it.
        turtle: The current version's description, as the network holds it.
        head: The current version's nanopublication, which a new version replaces.
        status: ``current``, or ``waiting`` when the network does not show the latest publication yet.
        variable_uri: The variable's IRI, which a new version keeps.
        label: The variable's label.
        marked_version: The version most recently marked as best.
        mark_holds: Whether that mark still covers the latest version.
        unchanged: Whether that version describes the same variable as the network's, apart from what preparing and
            publishing it add or change.
    """

    record_id: str
    version: int
    stored_turtle: str
    turtle: str
    head: str
    status: str
    variable_uri: Optional[str]
    label: Optional[str]
    marked_version: Optional[int]
    mark_holds: bool
    unchanged: bool


class RecordSummaryResponse(BaseModel):
    """Body of ``GET /api/records/{record_id}``.

    Attributes:
        record_id: The record's id.
        origin: ``decompose`` or ``import``.
        created_at: When the record started (ISO-8601 UTC).
        current_version: The latest version number, or ``None`` before the first version.
        best_version: The version most recently marked as best, or ``None``.
        versions: Every version, oldest first.
        publications: Every publication, oldest first.
        event_count: How many steps and milestones the record holds.
    """

    record_id: str
    origin: str
    created_at: str
    current_version: Optional[int]
    best_version: Optional[int]
    versions: List[RecordVersion]
    publications: List[RecordPublication]
    event_count: int


class StatusOkResponse(BaseModel):
    """A bare ``{"status": "ok"}`` acknowledgement (events, livez, health)."""

    status: str


class SignOutResponse(StatusOkResponse):
    """Body of ``/api/auth/logout``.

    Attributes:
        end_session_url: Where the page goes next to sign out at ROHub; ``None`` for a password session.
    """

    end_session_url: Optional[str]


class ReadyzResponse(BaseModel):
    """Body of ``/api/readyz`` on success.

    Attributes:
        status: Literal ``"ready"`` on success.
        checks: Per-check readiness booleans.
    """

    status: str
    checks: Dict[str, bool]


class AccountIdentity(BaseModel):
    """An identity-provider identity that leads to an account.

    Attributes:
        issuer: The provider's issuer URL.
        subject: The subject the provider gives the person.
        last_login_at: The last login through it (ISO-8601 UTC), or ``None``.
    """

    issuer: str
    subject: str
    last_login_at: Optional[str]


class AdminUser(PublicUser):
    """An account as admins see it.

    Attributes:
        blocked: Whether the account is blocked.
        email_verified: Whether the identity provider verified the email; ``None`` when unknown.
        local: Whether the account has a usable password.
        identities: The identity-provider identities that lead to it.
        created_at: When the account was created (ISO-8601 UTC).
        last_login_at: The account's last login (ISO-8601 UTC), or ``None``.
        approval: ``approved`` by an admin, ``waiting``, or ``not_needed`` for a local account, an
            admin and the owner.
        approved_at: When it was approved (ISO-8601 UTC), or ``None``.
        approved_by: The username of who approved it, or ``None``.
    """

    blocked: bool
    email_verified: Optional[bool]
    local: bool
    identities: List[AccountIdentity]
    created_at: str
    last_login_at: Optional[str]
    approval: str
    approved_at: Optional[str]
    approved_by: Optional[str]


class UserResponse(BaseModel):
    """Body of the admin routes that change one account: ``{"user": ...}``."""

    user: AdminUser


class UsersResponse(BaseModel):
    """Body of ``/api/admin/users``: ``{"users": [...]}``."""

    users: List[AdminUser]


class AccountChange(BaseModel):
    """One change in an account's history.

    Attributes:
        action: What changed, such as ``blocked`` or ``admin_granted``.
        actor: The username of the account that acted, or ``offline`` or ``bootstrap``.
        reason: The reason given, if any.
        details: What else belongs to the change.
        created_at: When it happened (ISO-8601 UTC).
    """

    action: str
    actor: str
    reason: Optional[str]
    details: Dict[str, Any]
    created_at: str


class AccountHistoryResponse(BaseModel):
    """Body of ``/api/admin/users/{user_id}/history``, newest change first."""

    history: List[AccountChange]


# --------------------------------------------------------------------------- #
# Admin: audit + stats
# --------------------------------------------------------------------------- #


class AuditEvent(BaseModel):
    """One audit log row (``AuthStore._event_from_row``).

    Field order matches the source dict exactly. Note that ``request_payload``,
    ``response_payload`` and ``metadata`` are JSON-serialized **strings** (or null),
    while ``metadata_json`` is the parsed object.

    Attributes:
        id: Event id.
        created_at: ISO-8601 creation timestamp.
        user_id: Acting user id, or ``None`` for unauthenticated events.
        username: Acting username (empty string when unknown).
        action: Action name (e.g. ``"auth.login"``, ``"decompose"``).
        method: HTTP method.
        path: Request path.
        status_code: HTTP status code, or ``None``.
        latency_ms: Server-side latency in ms, or ``None``.
        ip_address: Client IP (empty string when unknown).
        user_agent: Client user agent (empty string when unknown).
        request_payload: JSON string of the request payload, or ``None``.
        response_payload: JSON string of the response payload, or ``None``.
        metadata: JSON string of metadata, or ``None``.
        metadata_json: Parsed metadata object (``{}`` when absent/unparseable).
        error: Error message, or ``None``.
    """

    id: int
    created_at: str
    user_id: Optional[int]
    username: str
    action: str
    method: str
    path: str
    status_code: Optional[int]
    latency_ms: Optional[int]
    ip_address: str
    user_agent: str
    request_payload: Optional[str]
    response_payload: Optional[str]
    metadata: Optional[str]
    metadata_json: Dict[str, Any]
    error: Optional[str]


class AuditResponse(BaseModel):
    """Body of ``/api/admin/audit``: ``{"events": [...]}``."""

    events: List[AuditEvent]


class ReadinessSummary(BaseModel):
    """The ``readiness`` block appended to admin stats.

    Attributes:
        status: ``"ready"`` or ``"not_ready"``.
        checks: Per-check readiness booleans.
    """

    status: str
    checks: Dict[str, bool]


class AdminStatsResponse(BaseModel):
    """Body of ``/api/admin/stats``.

    Field order matches ``AuthStore.stats()`` with ``readiness`` appended last.

    Attributes:
        auth_enabled: Whether auth is enabled.
        total_users: Total user count.
        active_users: Active user count.
        active_usernames_30d: Sorted usernames seen in recent events.
        event_count_30d: Number of recent events considered.
        failures_30d: Events with a status of 400 or more, or an error.
        average_latency_ms_30d: Recency-weighted mean latency (integer ms): each event weighs half as
            much as the one ``LATENCY_HALF_LIFE_ACTIONS`` (20) newer; ``0`` when none.
        events_by_action_30d: Event counts keyed by action.
        model_usage_30d: Usage counts keyed by ``"provider / model"``.
        readiness: Readiness summary (added by the route).
    """

    auth_enabled: bool
    total_users: int
    active_users: int
    active_usernames_30d: List[str]
    event_count_30d: int
    failures_30d: int
    average_latency_ms_30d: int
    events_by_action_30d: Dict[str, int]
    model_usage_30d: Dict[str, int]
    readiness: ReadinessSummary


class ModelCheckEntry(BaseModel):
    """One measurement of the owner's model check: a check object of the IETF health-check draft.

    The JSON names are the draft's (``componentId``, ``observedValue`` and so on); Python reads them in snake case.

    Attributes:
        component_id: What was measured: a host and port, or a model's name.
        component_type: ``network``, ``chat model`` or ``embedding model``.
        status: ``pass``, ``warn`` or ``fail``.
        observed_value: How long it took.
        observed_unit: Always ``ms``.
        time: When it was sent, UTC ISO 8601.
        output: Unless it passed, what happened and what it most likely means.
    """

    model_config = ConfigDict(populate_by_name=True)

    component_id: str = Field(alias="componentId")
    component_type: str = Field(alias="componentType")
    status: Literal["pass", "warn", "fail"]
    observed_value: int = Field(alias="observedValue")
    observed_unit: str = Field(alias="observedUnit")
    time: str
    output: Optional[str] = None


class ModelCheckResponse(BaseModel):
    """Body of ``POST /api/admin/model-check``, in the shape of the IETF health-check draft.

    Attributes:
        status: ``fail`` when a measurement failed, else ``warn`` when one was slow, else ``pass``.
        time: When the check began, UTC ISO 8601.
        checks: Per ``<provider>:<measurement>`` key, such as ``psnc:chat``, a list holding its check object.
    """

    status: Literal["pass", "warn", "fail"]
    time: str
    checks: Dict[str, List[ModelCheckEntry]]


class MonitorCheck(BaseModel):
    """One check of Gatus with its latest result, as the admin page's Monitoring card shows it.

    Attributes:
        key: Gatus's key, ``<group>_<name>``.
        group: Such as ``Outside services``.
        name: Such as ``PSNC model API``.
        up: Whether its latest result passed; ``None`` before its first result.
        since: When it last turned up or down, UTC ISO 8601; ``None`` before its first result.
        checked: When its latest result came, UTC ISO 8601.
        duration_ms: How long Gatus's request took; ``None`` for the results runs push.
        errors: What went wrong in the latest result: a failed request, or what a run pushed.
        failed_conditions: The latest result's conditions that did not hold, as Gatus writes them with what it found,
            such as ``[STATUS] (503) == 200``.
    """

    key: str
    group: str
    name: str
    up: Optional[bool] = None
    since: Optional[str] = None
    checked: Optional[str] = None
    duration_ms: Optional[int] = None
    errors: List[str] = Field(default_factory=list)
    failed_conditions: List[str] = Field(default_factory=list)


class MonitoringResponse(BaseModel):
    """Body of ``GET /api/admin/monitoring``: Gatus's checks, as the backend reads them in the cluster.

    Attributes:
        configured: Whether ``MONITOR_URL`` is set.
        problem: Why Gatus's checks could not be read; ``None`` when they were, or when the monitor is not set up.
        checks: Every check but the owner's test check, in Gatus's order.
    """

    configured: bool
    problem: Optional[str] = None
    checks: List[MonitorCheck]


class AlertTestResponse(BaseModel):
    """Body of ``POST /api/admin/alerts/test``.

    Attributes:
        sent: Whether Gatus took the test alert, which it then posts to the team's chat.
        detail: Unless it did, what went wrong; it never holds the token.
    """

    sent: bool
    detail: Optional[str] = None
