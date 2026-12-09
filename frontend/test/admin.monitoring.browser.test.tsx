import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

/*
 * The Monitoring card on the admin page: an admin sees Gatus's checks as the backend reads them, by group, each with
 * its state and, where it failed, what went wrong, without the owner's model check and test alert. Where the backend
 * is slow or cannot answer, the monitor is not set up or Gatus cannot be read, the card says so, and the rest of the
 * page loads without waiting for it.
 * The admin page mounts itself once per test file, so each case after the first is the same page after a refresh. No
 * request reaches a real API.
 */

const allowed = { allowed: true, reason: null, message: null };
const refused = { allowed: false, reason: 'owner_required', message: 'Only the owner can do this.' };
const SESSION = {
  auth_enabled: true,
  user: { id: 2, username: 'carol', display_name: 'Carol', email: '', roles: ['admin', 'user'], role: 'admin', is_active: true, auth_provider: 'local' },
  capabilities: { manage_users: refused, view_activity: allowed, export_research: refused, manage_admins: refused },
  csrf_token: 'csrf-token-1',
};
const STATS = {
  auth_enabled: true, total_users: 3, active_users: 3, active_usernames_30d: [], event_count_30d: 0, failures_30d: 0,
  average_latency_ms_30d: 0, events_by_action_30d: {}, model_usage_30d: {}, readiness: { status: 'ready', checks: {} },
};

const NO_RESULT = { up: null, since: null, checked: null, duration_ms: null, errors: [], failed_conditions: [] };
const CHECKS = {
  configured: true,
  problem: null,
  checks: [
    {
      key: 'i-adopt-service_site', group: 'I-ADOPT service', name: 'Site', up: true, since: '2026-12-06T15:36:00+00:00',
      checked: '2026-12-08T13:25:00+00:00', duration_ms: 120, errors: [], failed_conditions: [],
    },
    {
      key: 'outside-services_psnc-model-api', group: 'Outside services', name: 'PSNC model API', up: false,
      since: '2026-12-06T15:40:00+00:00', checked: '2026-12-08T13:24:00+00:00', duration_ms: 5003,
      errors: ['tls: handshake timeout'], failed_conditions: ['[CONNECTED] (false) == true'],
    },
    { key: 'runs_psnc-answers-runs', group: 'Runs', name: 'PSNC answers runs', ...NO_RESULT },
    {
      key: 'runs_runs-finish', group: 'Runs', name: 'Runs finish', up: false, since: '2026-12-08T13:20:00+00:00',
      checked: '2026-12-08T13:20:00+00:00', duration_ms: null, failed_conditions: [],
      errors: ['A run failed on gpt-oss-120b on OpenRouter, the fallback, so its user got an error.'],
    },
  ],
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('an admin sees Gatus’s checks, and the card says when they cannot be read while the rest of the page loads', async () => {
  let answer: (response: Response) => void = () => undefined;
  let monitoring: () => Response | Promise<Response> = () => new Promise((resolve) => { answer = resolve; });
  const reads: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return json(SESSION);
    if (path === '/api/admin/stats') return json(STATS);
    if (path === '/api/admin/audit') return json({ events: [] });
    if (path === '/api/admin/monitoring') {
      reads.push(init?.method ?? 'GET');
      return monitoring();
    }
    throw new Error(`Unexpected API request: ${path}`);
  }));
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  await import('../src/admin/main');

  // The backend is slow, then cannot answer: the rest of the page loads meanwhile, and the card says so.
  await expect.element(page.getByText('Active users')).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Recent audit events' })).toBeVisible();
  await expect.element(page.getByText('Reading Gatus’s checks…')).toBeVisible();
  answer(json({ detail: 'Internal Server Error' }, 500));
  await expect.element(page.getByText('Internal Server Error')).toBeVisible();
  await expect.element(page.getByText('Could not read the checks')).toBeVisible();
  expect(page.getByText('Reading Gatus’s checks…').elements()).toHaveLength(0);

  // Gatus's checks, by group, each with its state; what went wrong where one failed. No owner's tools.
  monitoring = () => json(CHECKS);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.element(page.getByRole('heading', { name: 'Outside services' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'I-ADOPT service' })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  await expect.element(page.getByText('2 down')).toBeVisible();
  await expect.element(page.getByText('Site', { exact: true })).toBeVisible();
  await expect.element(page.getByText(/^Up since .+ · last result .+$/)).toBeVisible();
  await expect.element(page.getByText('120 ms')).toBeVisible();
  await expect.element(page.getByText('PSNC model API')).toBeVisible();
  await expect.element(page.getByText('5.0 s')).toBeVisible();
  await expect.element(page.getByText('tls: handshake timeout')).toBeVisible();
  await expect.element(page.getByText('[CONNECTED] (false) == true')).toBeVisible();
  await expect.element(page.getByText('No result yet')).toBeVisible();
  await expect.element(page.getByText(CHECKS.checks[3].errors[0])).toBeVisible();
  expect(page.getByText(/^Down since /).elements()).toHaveLength(2);
  expect(page.getByText('Could not read the checks').elements()).toHaveLength(0);
  expect(page.getByRole('button', { name: 'Check models' }).elements()).toHaveLength(0);
  expect(page.getByRole('button', { name: 'Send test alert' }).elements()).toHaveLength(0);

  // The monitor is not set up.
  monitoring = () => json({ configured: false, problem: null, checks: [] });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.element(page.getByText('The monitor is not set up: MONITOR_URL is not set.')).toBeVisible();
  expect(page.getByText('2 down').elements()).toHaveLength(0);
  expect(page.getByText('PSNC model API').elements()).toHaveLength(0);

  // Gatus cannot be read.
  monitoring = () => json({ configured: true, problem: 'Gatus could not be read (ConnectionError).', checks: [] });
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.element(page.getByText('Gatus could not be read (ConnectionError).')).toBeVisible();
  await expect.element(page.getByText('Could not read the checks')).toBeVisible();

  expect(reads).toEqual(['GET', 'GET', 'GET', 'GET']);
  root.remove();
});
