import { readNdjson } from '@/lib/ndjson';
import { bareOrcid } from '@/lib/orcid';

/*
 * Thin client for the backend API. Request bodies and paths are the ones the previous frontend
 * sent, with these additions: the saved ORCID iD routes (`/auth/me/orcids`), the
 * decomposition record of a signed-in account: the `/records` routes, `client` on
 * decompose and publish, and `record_id` on publish; and what the session may do
 * (`capabilities` of `/auth/me`) with the admin page's role, block and history routes; and the
 * owner's own sign-in (`/auth/owner-login`). With a session that has a CSRF token (one ROHub
 * started, or the owner's where only ROHub signs everybody else in), every unsafe request carries
 * it; it stays in this module's memory.
 */

export const API_BASE = '/api';

export type Role = 'user' | 'admin' | 'owner';

export interface User {
  id?: number;
  username: string;
  display_name?: string;
  email?: string;
  role?: Role;
  is_active?: boolean;
  auth_provider?: string;
}

/** An identity-provider identity that leads to an account. */
export interface AccountIdentity {
  issuer: string;
  subject: string;
  last_login_at: string | null;
}

/** Where an account stands; local accounts, admins and the owner need no approval. */
export type Approval = 'approved' | 'waiting' | 'not_needed';

/** An account as the admin page gets it. */
export interface Account extends User {
  id: number;
  role: Role;
  blocked: boolean;
  email_verified: boolean | null;
  /** Whether it has a usable password; otherwise its identity provider signs it in. */
  local: boolean;
  identities: AccountIdentity[];
  created_at: string;
  last_login_at: string | null;
  approval?: Approval;
  approved_at?: string | null;
  /** The username of who approved it. */
  approved_by?: string | null;
}

/** One change in an account's history, newest first. */
export interface AccountChange {
  action: string;
  /** The username of the account that acted, or `offline` or `bootstrap`. */
  actor: string;
  reason: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

/** What a session may do; the keys of `capabilities` in `GET /auth/me`. */
export type CapabilityName =
  | 'public_tools'
  | 'session'
  | 'account_data'
  | 'decompose'
  | 'save_and_review'
  | 'publish'
  | 'retract_own'
  | 'review_applications'
  | 'manage_users'
  | 'view_activity'
  | 'retract_any'
  | 'export_research'
  | 'create_sets'
  | 'manage_admins';

export interface CapabilityDecision {
  allowed: boolean;
  reason: string | null;
  message: string | null;
  /** For `decompose` only, under a daily cap. */
  uses_left_today?: number | null;
  resets_at?: string | null;
}

/** The backend's decisions. The frontend shows them and never decides access itself. */
export type Capabilities = Partial<Record<CapabilityName, CapabilityDecision>>;

/** Whether the backend allows a capability; one it did not mention counts as refused. */
export function allows(capabilities: Capabilities, name: CapabilityName): boolean {
  return capabilities[name]?.allowed === true;
}

/** Why the backend refuses a capability, or null when it does not say that it refuses it. */
export function refusalMessage(capabilities: Capabilities, name: CapabilityName): string | null {
  const decision = capabilities[name];
  return decision && !decision.allowed ? decision.message || 'This account may not do this.' : null;
}

/** What the admin page shows and changes; any of them opens it. */
export const ADMIN_PAGE_CAPABILITIES: CapabilityName[] = ['view_activity', 'manage_users', 'export_research'];

export interface ProviderOptions {
  label: string;
  default_model_name: string;
  model_names: string[];
}

export interface ModelOptions {
  defaultProvider: string;
  providers: Record<string, ProviderOptions>;
}

export interface PreparationOptions {
  conforms_to_uri: string;
  created_with_label: string;
}

/** Device and screen of the browser, kept with each recorded step; the server adds IP and browser. */
export interface ClientInfo {
  screen?: { width?: number; height?: number; pixel_ratio?: number };
  device?: { platform?: string; mobile?: boolean; touch_points?: number };
}

export interface DecomposeRequest {
  definition: string;
  model_provider: string;
  model_name: string;
  disable_thinking: boolean;
  client?: ClientInfo;
}

export interface DecomposeResult {
  raw_llm_output: string;
  parsed_json: Record<string, unknown>;
  schema_valid: boolean;
  validation_errors: string[];
  enriched_json: Record<string, unknown>;
  ttl: string;
  /** The record this run started, whose version 0 is `ttl`; null when nothing is recorded. */
  record_id?: string | null;
  /** The provider and model that answered: OpenRouter's fallback model when PSNC could not. */
  model_provider?: string | null;
  model_name?: string | null;
}

/* ------------------------------ Records ---------------------------- */

/** The kinds of change a recorded step can list (the backend's `RecordOperation`). */
export type RecordOperation =
  | 'add'
  | 'remove'
  | 'relabel'
  | 'relink'
  | 'change_shape'
  | 'add_constraint'
  | 'move_constraint'
  | 'confirm'
  | 'unconfirm'
  | 'other';

/** The I-ADOPT role of the component a change touches; empty when it has none (the backend's `RecordRole`). */
export type RecordRole =
  | ''
  | 'variable'
  | 'hasProperty'
  | 'hasObjectOfInterest'
  | 'hasMatrix'
  | 'hasContextObject'
  | 'hasStatisticalModifier'
  | 'hasConstraint';

/** One component change inside a recorded step. */
export interface RecordChange {
  operation: RecordOperation;
  role?: RecordRole;
  /** The component's IRI, or its label when it has no IRI. */
  component?: string;
  before?: string | null;
  after?: string | null;
}

export type RecordEventType = 'edit' | 'metadata' | 'check' | 'uncheck' | 'mark_best';

/** The body of `POST /api/records/{record_id}/events`; the backend checks that the fields fit the type. */
export interface RecordEventBody {
  type: RecordEventType;
  /** The version the step was taken on. */
  version: number;
  occurred_at?: string;
  /** The Turtle after an edit or metadata step; absent otherwise. */
  turtle?: string;
  changes?: RecordChange[];
  note?: string;
  unchecked_components?: number;
  client?: ClientInfo;
}

export interface RecordStarted {
  record_id: string;
  version: number;
}

export interface RecordEventResult {
  record_id: string;
  /** The step's number in the record. */
  event: number;
  /** The version the record is on after the step. */
  version: number;
  /** Whether the version most recently marked as best still covers that version; false when none is marked. */
  mark_holds: boolean;
}

export interface PublishResult {
  nanopub_url: string;
  published_to: string;
  variable_identifier: string;
  variable_uri: string;
}

export interface RetractResult {
  retraction_url: string;
  published_to: string;
  retracted_nanopub_url: string;
}

/** Raised when the backend answers 401: the visitor has to sign in first. */
export class AuthRequiredError extends Error {
  constructor(message = 'Sign in to continue. Your work is still on this page.') {
    super(message);
    this.name = 'AuthRequiredError';
  }
}

/** Raised for any other unsuccessful response, carrying the backend's `detail` message. */
export class ApiError extends Error {
  readonly status: number;
  /** The word the backend gave for a refusal (`detail.reason` or `reason`), such as `newer_version`. */
  readonly reason: string | null;

  constructor(message: string, status: number, reason: string | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.reason = reason;
  }
}

/**
 * The nanopublication network, not this service, could not do something: it did not answer, took too long,
 * refused a nanopublication or does not know one. The backend marks these answers with
 * `detail.source = "nanopub_network"`, so pages show them apart from the service's own errors.
 */
export class NetworkError extends ApiError {
  /** `query` (which version is current) or `registry` (reading or publishing a nanopublication). */
  readonly service: string;

  constructor(message: string, status: number, service: string, reason: string | null) {
    super(message, status, reason);
    this.name = 'NetworkError';
    this.service = service;
  }
}

/** What a person sees when the page's CSRF token was no longer the session's: nothing happened, and nothing is repeated. */
export const OUTDATED_PAGE = 'Your session changed, so nothing was done. This page is up to date again: please repeat the action.';

/* ------------------------------- CSRF protection -------------------------- */

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The token of the session, where it has one (`csrf_token` of `/auth/me`); only ever in memory. */
let csrfToken: string | null = null;
/** How the page reads its session again, and how it does when a failure to read must change nothing. */
let readSessionAgain: () => Promise<unknown> = () => fetchSession();
let readSessionIfPossible: () => Promise<unknown> = () => fetchSession();

/** Let a page say how it reads its session again after a request was refused as outdated, or for want of an approval. */
export function onOutdatedSession(read: () => Promise<unknown>, readIfPossible: () => Promise<unknown> = read): () => void {
  readSessionAgain = read;
  readSessionIfPossible = readIfPossible;
  return () => {
    readSessionAgain = () => fetchSession();
    readSessionIfPossible = () => fetchSession();
  };
}

/** Every request to the API: an unsafe one carries the CSRF token when the session has one. */
function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  if (!init) return fetch(`${API_BASE}${path}`);
  const unsafe = !SAFE_METHODS.has(init.method ?? 'GET');
  const headers = unsafe && csrfToken ? { ...(init.headers ?? {}), 'X-CSRF-Token': csrfToken } : init.headers;
  return fetch(`${API_BASE}${path}`, headers ? { ...init, headers } : init);
}

/** The error of an unsuccessful answer; after `csrf_failed` or a missing approval the page has read its session again. */
async function errorOf(response: Response, data: unknown, fallback: string): Promise<ApiError> {
  const detail = data && typeof data === 'object' ? (data as { detail?: unknown }).detail : undefined;
  if (detail && typeof detail === 'object' && (detail as { source?: unknown }).source === 'nanopub_network') {
    const problem = detail as { message?: unknown; service?: unknown; reason?: unknown };
    return new NetworkError(
      typeof problem.message === 'string' && problem.message ? problem.message : fallback,
      response.status,
      typeof problem.service === 'string' ? problem.service : '',
      typeof problem.reason === 'string' ? problem.reason : null,
    );
  }
  const reason = response.status === 403 && data && typeof data === 'object' ? (data as { reason?: unknown }).reason : null;
  // An approval may have been withdrawn since the page last asked.
  const readAgain = reason === 'csrf_failed' ? readSessionAgain : reason === 'approval_required' ? readSessionIfPossible : null;
  await readAgain?.().catch((error: unknown) => console.error(error));
  const refusal = detail && typeof detail === 'object' ? (detail as { reason?: unknown }).reason : reason;
  return new ApiError(
    reason === 'csrf_failed' ? OUTDATED_PAGE : detailOf(data, fallback),
    response.status,
    typeof refusal === 'string' ? refusal : null,
  );
}

function detailOf(data: unknown, fallback: string): string {
  if (data && typeof data === 'object' && 'detail' in data) {
    const detail = (data as { detail: unknown }).detail;
    if (typeof detail === 'string' && detail) return detail;
    if (detail && typeof detail === 'object') {
      const message = (detail as { message?: unknown }).message;
      return typeof message === 'string' && message ? message : JSON.stringify(detail);
    }
  }
  return fallback;
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => '');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    // A proxy's own error page is HTML, which tells the person nothing.
    return text.trimStart().startsWith('<') ? {} : { detail: text };
  }
}

/** POST/GET JSON and return the parsed body; 401 becomes AuthRequiredError. */
async function requestJson<T>(path: string, init: RequestInit = {}, fallbackError = 'Request failed.'): Promise<T> {
  const response = await apiFetch(path, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (response.status === 401) throw new AuthRequiredError();
  const data = await readBody(response);
  if (!response.ok) throw await errorOf(response, data, fallbackError);
  return data as T;
}

/* ---------------------------------- Auth ---------------------------------- */

/** How people sign in on this deployment. */
export type SignInMethod = 'password' | 'rohub';

export interface Session {
  user: User | null;
  /** False when the deployment has authentication switched off; null when the answer did not say. */
  authEnabled: boolean | null;
  /** What the session may do; nothing for an anonymous visitor. */
  capabilities: Capabilities;
  /** What a page may offer to sign in with. */
  methods: SignInMethod[];
  /** What started the session; null without one, and for the development user. */
  signIn: SignInMethod | null;
}

/** The sign-in methods an answer names; a backend that names none signs people in with a password. */
export function signInMethods(response: Response): SignInMethod[] {
  const named = (response.headers.get('X-IADOPT-Sign-In') ?? '').split(',').map((name) => name.trim());
  const methods = (['password', 'rohub'] as const).filter((name) => named.includes(name));
  return methods.length ? methods : ['password'];
}

/** Raised when the session could not be read, with the sign-in methods the answer named. */
export class SessionError extends ApiError {
  readonly methods: SignInMethod[];

  constructor(message: string, status: number, methods: SignInMethod[]) {
    super(message, status);
    this.name = 'SessionError';
    this.methods = methods;
  }
}

/** The signed-in user, whether accounts are enforced and what the session may do; an anonymous visitor gets a null user. */
export async function fetchSession(): Promise<Session> {
  const response = await apiFetch('/auth/me');
  const methods = signInMethods(response);
  if (response.status === 401) {
    csrfToken = null;
    return { user: null, authEnabled: true, capabilities: {}, methods, signIn: null };
  }
  const data = (await readBody(response)) as {
    user?: User; auth_enabled?: unknown; capabilities?: Capabilities; sign_in?: unknown; csrf_token?: unknown;
  };
  if (!response.ok) throw new SessionError(detailOf(data, 'Could not check your login.'), response.status, methods);
  csrfToken = typeof data.csrf_token === 'string' && data.csrf_token ? data.csrf_token : null;
  return {
    user: data.user ?? null,
    authEnabled: typeof data.auth_enabled === 'boolean' ? data.auth_enabled : null,
    capabilities: data.capabilities ?? {},
    methods,
    signIn: data.sign_in === 'password' || data.sign_in === 'rohub' ? data.sign_in : null,
  };
}

/**
 * Whether this session's work is recorded: a signed-in account with an id. The
 * development user of a deployment with authentication switched off has id 0 and is never
 * recorded, as the backend decides too.
 */
export function isRecordedAccount(user: User | null, authEnabled: boolean | null): boolean {
  return Boolean(user?.id) && authEnabled !== false;
}

export function signIn(username: string, password: string): Promise<User> {
  return signInThrough('/auth/login', username, password);
}

/** What the owner's sign-in shows when its request did not reach the backend. */
export const SIGN_IN_REQUEST_FAILED = 'The sign-in request failed. Check your connection and try again.';

/**
 * The owner's own password sign-in, which works where only ROHub signs everybody else in.
 * Its session's token comes, as every session's, from `/auth/me`.
 */
export async function signInAsOwner(username: string, password: string): Promise<User> {
  try {
    return await signInThrough('/auth/owner-login', username, password);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.error(error);
    throw new ApiError(SIGN_IN_REQUEST_FAILED, 0);
  }
}

async function signInThrough(path: string, username: string, password: string): Promise<User> {
  const response = await apiFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = (await readBody(response)) as { user?: User };
  if (!response.ok || !data.user) throw new ApiError(detailOf(data, 'Login failed.'), response.status);
  return data.user;
}

/**
 * Change the signed-in account's own password. The backend ends the account's
 * other sessions and starts a new one for this browser, so the page stays signed in.
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await requestJson(
    '/auth/me/password',
    { method: 'POST', body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }) },
    'Could not change the password.',
  );
}

/** End the session; returns the address that signs the person out at ROHub too, or null when there is none. */
export async function signOut(): Promise<string | null> {
  const failed = (status: number) => new ApiError('Could not sign out. Please try again.', status);
  const response = await apiFetch('/auth/logout', { method: 'POST' }).catch((error: unknown) => {
    console.error(error);
    throw failed(0);
  });
  const data = await readBody(response);
  if (!response.ok && response.status !== 401) {
    const error = await errorOf(response, data, '');
    throw error.message === OUTDATED_PAGE ? error : failed(response.status);
  }
  csrfToken = null;
  const address = (data as { end_session_url?: unknown }).end_session_url;
  return typeof address === 'string' && address ? address : null;
}

/** One ORCID iD saved to the signed-in account; `orcid` is the canonical https://orcid.org/ URI. */
export interface SavedOrcid {
  orcid: string;
  name: string | null;
  created_at: string;
  last_used_at: string;
}

/** The account's saved ORCID iDs, most recently used first. */
export async function fetchSavedOrcids(): Promise<SavedOrcid[]> {
  const data = await requestJson<{ orcids?: SavedOrcid[] }>('/auth/me/orcids', {}, 'Could not load your saved ORCID iDs.');
  return data.orcids ?? [];
}

/** Save an ORCID iD to the account, or mark a saved one as just used; returns the new list. */
export async function saveOrcid(orcidUri: string): Promise<SavedOrcid[]> {
  const data = await requestJson<{ orcids?: SavedOrcid[] }>(
    '/auth/me/orcids',
    { method: 'POST', body: JSON.stringify({ orcid: orcidUri }) },
    'Could not save the ORCID iD to your account.',
  );
  return data.orcids ?? [];
}

/** Remove a saved ORCID iD from the account; returns the new list. */
export async function removeSavedOrcid(orcidUri: string): Promise<SavedOrcid[]> {
  const data = await requestJson<{ orcids?: SavedOrcid[] }>(
    `/auth/me/orcids/${encodeURIComponent(bareOrcid(orcidUri))}`,
    { method: 'DELETE' },
    'Could not remove the ORCID iD from your account.',
  );
  return data.orcids ?? [];
}

/* ------------------------------ Configuration ----------------------------- */

const FALLBACK_PROVIDERS: Record<string, ProviderOptions> = {
  psnc: {
    label: 'PSNC',
    default_model_name: 'Qwen3.8-27B',
    model_names: ['Qwen3.8-27B'],
  },
};

/** Normalise `/api/model-options`, with a safe fallback. */
export function normalizeModelOptions(data: unknown): ModelOptions {
  const raw = (data && typeof data === 'object' ? data : {}) as {
    providers?: Record<string, Partial<ProviderOptions>>;
    default_model_provider?: string;
  };
  const rawProviders: Record<string, Partial<ProviderOptions>> =
    raw.providers && typeof raw.providers === 'object' ? raw.providers : {};

  const providers: Record<string, ProviderOptions> = {};
  for (const [id, provider] of Object.entries(rawProviders)) {
    if (!id || !provider || typeof provider !== 'object') continue;
    const fallback = FALLBACK_PROVIDERS[id];
    const names = [...new Set((provider.model_names ?? fallback?.model_names ?? []).filter(Boolean))];
    if (!names.length) continue;
    const preferred = provider.default_model_name ?? fallback?.default_model_name ?? names[0];
    providers[id] = {
      label: provider.label ?? fallback?.label ?? id,
      default_model_name: names.includes(preferred) ? preferred : names[0],
      model_names: names,
    };
  }

  const finalProviders = Object.keys(providers).length ? providers : FALLBACK_PROVIDERS;
  const ids = Object.keys(finalProviders);
  const defaultProvider = raw.default_model_provider && ids.includes(raw.default_model_provider)
    ? raw.default_model_provider
    : ids[0];
  return { defaultProvider, providers: finalProviders };
}

export async function fetchModelOptions(): Promise<ModelOptions> {
  try {
    const response = await apiFetch('/model-options');
    const data = await readBody(response);
    if (!response.ok) throw new Error(detailOf(data, 'Could not load model options.'));
    return normalizeModelOptions(data);
  } catch (error) {
    console.error(error);
    // Keep the composer usable even if the configuration endpoint is unavailable.
    return normalizeModelOptions({});
  }
}

export async function fetchPreparationOptions(): Promise<PreparationOptions> {
  const response = await apiFetch('/nanopub/preparation-options');
  const data = await readBody(response);
  if (!response.ok) throw new Error(detailOf(data, 'Could not load nanopublication preparation settings.'));
  return data as PreparationOptions;
}

/* ------------------------------ Decomposition ----------------------------- */

interface StreamEvent {
  type?: string;
  delta?: string;
  detail?: string;
  data?: DecomposeResult;
}

/**
 * Run `/api/decompose/stream`, calling `onDelta` for every raw output chunk, and resolve with
 * the final payload. A 401 before the stream starts becomes AuthRequiredError. `signal` stops the
 * run: the stream closes, and the backend ends the run at its next step. A step that sends nothing,
 * such as labelling and linking the result, runs to its end first, so a run stopped there finishes
 * and is recorded as done; requests the run has already sent keep going.
 */
export async function streamDecomposition(
  body: DecomposeRequest,
  handlers: { onStart?: () => void; onDelta: (delta: string) => void },
  signal?: AbortSignal,
): Promise<DecomposeResult> {
  const response = await apiFetch('/decompose/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (response.status === 401) throw new AuthRequiredError();
  if (!response.ok) throw await errorOf(response, await readBody(response), 'Backend request failed.');
  if (!response.body) throw new Error('The backend did not return a readable stream.');
  // Only now replace the previous result, so an expired session never wipes existing work.
  handlers.onStart?.();
  const onDelta = handlers.onDelta;

  let finalPayload: DecomposeResult | null = null;
  for await (const value of readNdjson(response.body)) {
    const event = (value ?? {}) as StreamEvent;
    if (event.type === 'raw_delta') onDelta(event.delta ?? '');
    else if (event.type === 'error') throw new Error(event.detail || 'Streaming backend error.');
    else if (event.type === 'final') finalPayload = event.data ?? null;
  }
  if (!finalPayload) throw new Error('The backend stream ended before returning the final decomposition payload.');
  return finalPayload;
}

/* -------------------------------- Catalogue ------------------------------- */

/** A variable of the I-ADOPT catalogue (issue 7). */
export interface CatalogueEntry {
  nanopub_uri: string;
  variable_uri: string;
  label: string | null;
  /** Its `skos:definition`, else its `rdfs:comment`. */
  text: string;
  text_field: string;
}

export interface CatalogueNeighbour extends CatalogueEntry {
  /** The cosine of the two texts' embeddings: it orders the list, it never says two variables are the same. */
  similarity: number;
}

export interface CatalogueLookup {
  /** The variables whose text is the definition, case, spaces and punctuation aside: only these already exist. */
  exact: CatalogueEntry[];
  /**
   * With no such variable, up to three similar ones, the most similar first, for the person to judge; when none is
   * similar, the closest one alone, as an example of a published variable.
   */
  nearest: CatalogueNeighbour[];
  /** Whether `nearest` holds similar variables rather than the closest one as an example. */
  similar: boolean;
  /** Why `nearest` is empty although the catalogue holds variables (no provider gave vectors). */
  nearest_problem: { source: string; reason: string; message: string } | null;
  catalogue: { variables: number; listed_at: string; unread: number; query: string };
  /** The network could not list the catalogue, so an earlier list was used. */
  catalogue_problem: NetworkProblemInfo | null;
}

/** Whether a definition's variable is already in the I-ADOPT catalogue, or which are similar. */
export function lookupCatalogue(definition: string): Promise<CatalogueLookup> {
  return requestJson<CatalogueLookup>(
    '/catalogue/lookup',
    { method: 'POST', body: JSON.stringify({ definition }) },
    'Could not check the catalogue.',
  );
}

/* --------------------------------- Records -------------------------------- */

/** Start a record from Turtle the person opened or pasted; it becomes version 0. */
export function startRecord(body: { turtle: string; occurred_at?: string; client?: ClientInfo }): Promise<RecordStarted> {
  return requestJson<RecordStarted>(
    '/records',
    { method: 'POST', body: JSON.stringify(body) },
    'Could not start the record of this work.',
  );
}

/** Add one step to the signed-in account's own record. */
export function postRecordEvent(recordId: string, body: RecordEventBody): Promise<RecordEventResult> {
  return requestJson<RecordEventResult>(
    `/records/${encodeURIComponent(recordId)}/events`,
    { method: 'POST', body: JSON.stringify(body) },
    'Could not record this step.',
  );
}

/* ------------------------------ Nanopublications -------------------------- */

/**
 * Publish the visible Turtle. Publishing needs the record whose version was marked as best;
 * the backend answers 409 without an account, without `record_id` or when the Turtle
 * is not the marked version.
 */
export function publishNanopub(
  ttl: string,
  creatorOrcidUri: string,
  record: { recordId: string | null; client?: ClientInfo; replaces?: string | null } = { recordId: null },
): Promise<PublishResult> {
  return requestJson<PublishResult>(
    '/nanopub/publish',
    {
      method: 'POST',
      body: JSON.stringify({
        ttl,
        creator_orcid_id: creatorOrcidUri,
        ...(record.recordId ? { record_id: record.recordId } : {}),
        // A new version of a published variable names the version it replaces.
        ...(record.replaces ? { replaces: record.replaces } : {}),
        ...(record.client ? { client: record.client } : {}),
      }),
    },
    'Nanopub publish failed.',
  );
}

/** Retract a nanopublication by a pasted reference: an admin's tool. */
export function retractNanopub(nanopubUri: string, creatorOrcidUri: string): Promise<RetractResult> {
  return requestJson<RetractResult>(
    '/nanopub/retract',
    { method: 'POST', body: JSON.stringify({ nanopub_uri: nanopubUri, creator_orcid_id: creatorOrcidUri }) },
    'Nanopub retract failed.',
  );
}

/* ------------------------------ Variable sets ----------------------------- */

/** A group that variables can belong to, such as the variables of one community; it is a nanopublication of its own. */
export interface VariableSet {
  /** What a variable names as the set it is a member of. */
  uri: string;
  label: string;
  description: string;
  nanopub_url: string;
  /** The community that declares it. */
  declared_by?: string | null;
}

/** A published FAIR Implementation Community, which can declare a variable set. */
export interface Community {
  uri: string;
  label: string;
}

/** The communities that can declare a new set, by name: an admin's list. */
export async function fetchCommunities(): Promise<Community[]> {
  const { communities } = await requestJson<{ communities?: Community[] }>('/variable-sets/communities', {}, 'Could not load the communities.');
  if (!communities) throw new Error('The answer was incomplete. Please try again.');
  return communities;
}

/** The variable sets people can choose from, by name. */
export async function fetchVariableSets(): Promise<VariableSet[]> {
  const { sets } = await requestJson<{ sets?: VariableSet[] }>('/variable-sets', {}, 'Could not load the variable sets.');
  // An answer that broke off on the way reads as an empty one.
  if (!sets) throw new Error('The answer was incomplete. Please try again.');
  return sets;
}

/** What an admin reads when no answer of this service came: the set may be published all the same. */
export const NO_ANSWER_ABOUT_SET =
  'The set may be published all the same. Press Refresh in a minute and look for it in the list before you try again.';

/** Publish a new variable set: an admin's tool. */
export async function createVariableSet(label: string, description: string, declaredBy: string, creatorOrcidUri: string): Promise<VariableSet> {
  const created = await requestJson<VariableSet>(
    '/variable-sets',
    { method: 'POST', body: JSON.stringify({ label, description, declared_by: declaredBy, creator_orcid_id: creatorOrcidUri }) },
    NO_ANSWER_ABOUT_SET,
  );
  if (!created.uri) throw new Error(NO_ANSWER_ABOUT_SET);
  return created;
}

/* ------------------------------ Publications ------------------------------ */

/**
 * What the nanopub network says about a published variable: `current`; `waiting` (published moments ago,
 * not shown by the network yet); `missing` (published a while ago, still not shown); `retracting` (retracted
 * moments ago, the network does not show the retraction yet); `retracted`; `forked` (two current versions);
 * `unknown` (the network could not be asked).
 */
export type NetworkStatusName = 'current' | 'waiting' | 'missing' | 'retracting' | 'retracted' | 'forked' | 'unknown';

export interface NetworkStatus {
  status: NetworkStatusName;
  /** The current version, when there is exactly one. */
  head: string | null;
  heads: string[];
  /** The current version is not one this service published. */
  updated_elsewhere: boolean;
}

export interface PublicationVersion {
  nanopub_uri: string;
  published_at: string;
  orcid: string | null;
  version: number;
}

/** One of the account's published variables: this service's record of it, and the network's status. */
export interface PublishedVariable {
  record_id: string;
  label: string | null;
  variable_uri: string | null;
  /** Oldest first. */
  publications: PublicationVersion[];
  network: NetworkStatus;
}

export interface NetworkProblemInfo {
  service: string;
  reason: string;
  message: string;
}

export interface PublicationsAnswer {
  /** Most recently published first. */
  publications: PublishedVariable[];
  /** Set when the network could not be asked; every status is then `unknown`. */
  network_problem: NetworkProblemInfo | null;
  checked_at: string;
}

/** The signed-in account's published variables, on any device. */
export function fetchPublications(): Promise<PublicationsAnswer> {
  return requestJson<PublicationsAnswer>('/publications', {}, 'Could not load your publications.');
}

/** Whose a linked variable is here: `yours` can get a new version; the others open as a copy. */
export type PublicationRelation = 'yours' | 'another_account' | 'unowned' | 'another_key';

export interface ResolvedPublication {
  nanopub_uri: string;
  status: 'current' | 'waiting' | 'retracted' | 'forked';
  head: string | null;
  relation: PublicationRelation;
  record_id: string | null;
  variable_uri: string | null;
  label: string | null;
  /** The current version's description, for a copy. */
  turtle: string;
}

/** Say what a link to a nanopublication, a variable or a Nanodash page names. */
export function resolvePublication(reference: string): Promise<ResolvedPublication> {
  return requestJson<ResolvedPublication>(
    '/publications/resolve',
    { method: 'POST', body: JSON.stringify({ reference }) },
    'Could not open the link.',
  );
}

/** What the workspace needs to make a new version of one of the account's published variables. */
export interface LatestPublication {
  record_id: string;
  version: number;
  stored_turtle: string;
  /** The current version as the network holds it. */
  turtle: string;
  /** The nanopublication a new version replaces. */
  head: string;
  status: 'current' | 'waiting';
  variable_uri: string | null;
  label: string | null;
  marked_version: number | null;
  mark_holds: boolean;
  /** Whether the record's latest version describes the same variable as the network's. */
  unchanged: boolean;
}

export function fetchLatestPublication(recordId: string): Promise<LatestPublication> {
  return requestJson<LatestPublication>(
    `/publications/${encodeURIComponent(recordId)}/latest`,
    {},
    'Could not open the published variable.',
  );
}

/** Retract one of the account's own published variables: its current version. */
export function retractOwnPublication(recordId: string, creatorOrcidUri: string): Promise<RetractResult> {
  return requestJson<RetractResult>(
    `/publications/${encodeURIComponent(recordId)}/retract`,
    { method: 'POST', body: JSON.stringify({ creator_orcid_id: creatorOrcidUri }) },
    'Retracting failed.',
  );
}

/* --------------------------------- Events --------------------------------- */

/** Tell the activity log what was done. The server takes small events only (16 KiB): name details, never send the Turtle. */
export async function postEvent(action: string, payload: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}): Promise<Response> {
  const response = await apiFetch('/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, payload, metadata }),
  });
  // Nobody asked for an event, so an outdated page only becomes up to date again.
  if (response.status === 403) await errorOf(response, await readBody(response.clone()), '');
  return response;
}

/* ---------------------------------- Admin --------------------------------- */

export interface AuditEvent {
  id: number;
  created_at: string;
  user_id: number | null;
  username: string;
  action: string;
  method: string;
  path: string;
  status_code: number | null;
  latency_ms: number | null;
  ip_address: string;
  user_agent: string;
  request_payload: string | null;
  response_payload: string | null;
  metadata: string | null;
  metadata_json: Record<string, unknown>;
  error: string | null;
}

export type ModelCheckStatus = 'pass' | 'warn' | 'fail';

/** One measurement of the owner's model check: a check object of the IETF health-check draft. */
export interface ModelCheckEntry {
  /** A host and port, or a model's name. */
  componentId: string;
  /** `network`, `chat model` or `embedding model`. */
  componentType: string;
  status: ModelCheckStatus;
  /** How long it took, in `observedUnit` (milliseconds). */
  observedValue: number;
  observedUnit: string;
  time: string;
  /** What happened and what it most likely means; absent when it passed. */
  output?: string;
}

/** The owner's model check, in the shape of the IETF health-check draft (`application/health+json`). */
export interface ModelCheckResult {
  status: ModelCheckStatus;
  time: string;
  /** Keyed `<provider>:<measurement>`, such as `psnc:chat`. */
  checks: Record<string, ModelCheckEntry[]>;
}

/** One check of Gatus, the monitoring system, with its latest result. */
export interface MonitorCheck {
  /** Gatus's key, `<group>_<name>`. */
  key: string;
  group: string;
  name: string;
  /** Whether its latest result passed; null before its first result. */
  up: boolean | null;
  /** When it last turned up or down. */
  since: string | null;
  /** When its latest result came. */
  checked: string | null;
  /** How long Gatus's request took; null for the results runs push. */
  duration_ms: number | null;
  /** What went wrong in the latest result: a failed request, or what a run pushed. */
  errors: string[];
  /** The latest result's conditions that did not hold, such as `[STATUS] (503) == 200`. */
  failed_conditions: string[];
}

/** Gatus's checks, as the backend reads them in the cluster. */
export interface MonitoringState {
  /** Whether `MONITOR_URL` is set. */
  configured: boolean;
  /** Why the checks could not be read. */
  problem: string | null;
  checks: MonitorCheck[];
}

/** The owner's test alert: whether Gatus took it, and otherwise what went wrong. */
export interface AlertTestResult {
  sent: boolean;
  detail?: string;
}

export interface AdminStats {
  auth_enabled: boolean;
  total_users: number;
  active_users: number;
  active_usernames_30d: string[];
  event_count_30d: number;
  failures_30d: number;
  average_latency_ms_30d: number;
  events_by_action_30d: Record<string, number>;
  model_usage_30d: Record<string, number>;
  readiness: { status: string; checks: Record<string, boolean> };
}

export type AccountChangeRoute = 'block' | 'unblock' | 'approve' | 'withdraw-approval' | 'grant-admin' | 'revoke-admin';

export const adminApi = {
  stats: () => requestJson<AdminStats>('/admin/stats'),
  users: () => requestJson<{ users: Account[] }>('/admin/users'),
  audit: (limit = 100) => requestJson<{ events: AuditEvent[] }>(`/admin/audit?limit=${limit}`),
  /** Ask each model service in use for real; the owner only, and each run costs a few tokens. */
  checkModels: () => requestJson<ModelCheckResult>('/admin/model-check', { method: 'POST' }, 'The model check failed.'),
  /** Gatus's checks with their latest results. */
  monitoring: () => requestJson<MonitoringState>('/admin/monitoring'),
  /** Post a test alert to the team's chat through Gatus now; the owner only. */
  testAlert: () => requestJson<AlertTestResult>('/admin/alerts/test', { method: 'POST' }, 'The test alert failed.'),
  /** A new local account, always an ordinary user. */
  createUser: (body: { username: string; password: string; display_name: string; email: string }) =>
    requestJson<{ user: Account }>('/admin/users', { method: 'POST', body: JSON.stringify(body) }),
  /** Edit or reset a local account. Roles and blocks have their own routes. */
  updateUser: (id: number, updates: { username: string; display_name: string; email: string } | { password: string }) =>
    requestJson<{ user: Account }>(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(updates) }),
  /** Change an account's role, block state or approval; only a block needs the reason. */
  changeUser: (id: number, change: AccountChangeRoute, reason: string) =>
    requestJson<{ user: Account }>(`/admin/users/${id}/${change}`, { method: 'POST', body: JSON.stringify(reason ? { reason } : {}) }),
  userHistory: (id: number) => requestJson<{ history: AccountChange[] }>(`/admin/users/${id}/history`),
  /** Every decomposition record as a ZIP with summary.csv, edits.csv and records.jsonld, named as the server names it. */
  exportRecords: async (): Promise<{ blob: Blob; fileName: string }> => {
    const response = await apiFetch('/admin/records/export');
    if (response.status === 401) throw new AuthRequiredError();
    if (!response.ok) throw await errorOf(response, await readBody(response), 'Could not export the records.');
    const fileName = /filename="([^"]+)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ?? 'iadopt-records.zip';
    return { blob: await response.blob(), fileName };
  },
};
