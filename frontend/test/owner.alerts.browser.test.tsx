import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

/*
 * The owner's test alert on the Monitoring card: "Send test alert" has the backend fail Gatus's test check and pass it
 * again, which posts to the team's chat, and says whether Gatus took it. Where the monitor is not set up there is
 * nothing to send it through. The admin page mounts itself once per test file, so the second case is the same page
 * after a refresh. No request reaches a real API.
 */

const allowed = { allowed: true, reason: null, message: null };
const refused = { allowed: false, reason: 'owner_required', message: 'Only the owner can do this.' };
const SESSION = {
  auth_enabled: true,
  user: { id: 1, username: 'olivia', display_name: 'Olivia', email: '', roles: ['admin', 'user'], role: 'owner', is_active: true, auth_provider: 'local' },
  capabilities: { manage_users: refused, view_activity: allowed, export_research: refused, manage_admins: allowed },
  csrf_token: 'csrf-token-1',
};
const STATS = {
  auth_enabled: true, total_users: 3, active_users: 3, active_usernames_30d: [], event_count_30d: 0, failures_30d: 0,
  average_latency_ms_30d: 0, events_by_action_30d: {}, model_usage_30d: {}, readiness: { status: 'ready', checks: {} },
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('the owner sends a test alert through Gatus and sees whether Gatus took it; without a monitor there is none to send', async () => {
  let configured = false;
  const tests: RequestInit[] = [];
  const answers = [{ sent: true }, { sent: false, detail: 'Gatus refused the token: MONITOR_TOKEN is not the token Gatus has.' }];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return json(SESSION);
    if (path === '/api/admin/stats') return json(STATS);
    if (path === '/api/admin/audit') return json({ events: [] });
    if (path === '/api/admin/monitoring') return json({ configured, problem: null, checks: [] });
    if (path === '/api/admin/alerts/test') {
      tests.push(init ?? {});
      return json(answers.shift());
    }
    throw new Error(`Unexpected API request: ${path}`);
  }));
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  await import('../src/admin/main');

  // No monitor: the owner can still check the models, but has no test alert to send.
  await expect.element(page.getByText('The monitor is not set up: MONITOR_URL is not set.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Check models' })).toBeVisible();
  expect(page.getByRole('button', { name: 'Send test alert' }).elements()).toHaveLength(0);

  configured = true;
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.element(page.getByRole('button', { name: 'Send test alert' })).toBeVisible();
  expect(tests).toEqual([]);  // nothing is posted until the owner asks

  await page.getByRole('button', { name: 'Send test alert' }).click();
  await expect.element(page.getByText('Test alert sent')).toBeVisible();
  await expect.element(page.getByText('Look for two posts in the channel: the alert, then that it is resolved.')).toBeVisible();
  expect(tests).toHaveLength(1);
  expect(tests[0].method).toBe('POST');
  expect(tests[0].headers).toMatchObject({ 'X-CSRF-Token': 'csrf-token-1' });

  await page.getByRole('button', { name: 'Send test alert' }).click();
  await expect.element(page.getByText('Test alert not sent')).toBeVisible();
  await expect.element(page.getByText('Gatus refused the token: MONITOR_TOKEN is not the token Gatus has.')).toBeVisible();
  expect(page.getByText('Test alert sent').elements()).toHaveLength(0);
  expect(tests).toHaveLength(2);
  root.remove();
});
