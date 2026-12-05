import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

/*
 * The owner's model check on the admin page: "Check now" posts to /api/admin/model-check and lists each measurement,
 * with what went wrong where one did not pass. The admin page mounts itself once per test file, so an admin who is
 * not the owner (no card, no request) is the same page after a refresh that answers as that admin. No request
 * reaches a real API.
 */

const allowed = { allowed: true, reason: null, message: null };
const refused = { allowed: false, reason: 'owner_required', message: 'Only the owner can do this.' };

function session(role: 'owner' | 'admin') {
  return {
    auth_enabled: true,
    user: { id: 1, username: 'olivia', display_name: 'Olivia', email: '', roles: ['admin', 'user'], role, is_active: true, auth_provider: 'local' },
    capabilities: { manage_users: allowed, view_activity: refused, export_research: refused, manage_admins: role === 'owner' ? allowed : refused },
    csrf_token: 'csrf-token-1',
  };
}

const RESULT = {
  status: 'fail',
  time: '2026-12-05T09:00:00+00:00',
  checks: {
    'psnc:connection': [{
      componentId: 'llm.hpc.psnc.pl:443', componentType: 'network', status: 'fail', observedValue: 5004, observedUnit: 'ms',
      time: '2026-12-05T09:00:00+00:00',
      output: 'TCP connection to llm.hpc.psnc.pl:443 opened in 12 ms, but the TLS handshake did not finish within 5 s.',
    }],
    'psnc:chat': [{
      componentId: 'Qwen3.8-27B', componentType: 'chat model', status: 'pass', observedValue: 412, observedUnit: 'ms',
      time: '2026-12-05T09:00:00+00:00',
    }],
  },
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('the owner checks the model services and sees each measurement; an admin who is not the owner has no such card', async () => {
  let role: 'owner' | 'admin' = 'owner';
  const checks: RequestInit[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return json(session(role));
    if (path === '/api/admin/users') return json({ users: [] });
    if (path === '/api/admin/alerts') return json({ configured: false });
    if (path === '/api/admin/model-check') {
      checks.push(init ?? {});
      return json(RESULT);
    }
    throw new Error(`Unexpected API request: ${path}`);
  }));
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  await import('../src/admin/main');

  // Nothing is asked until the owner presses the button: each run costs tokens.
  await expect.element(page.getByRole('heading', { name: 'Model services' })).toBeVisible();
  expect(checks).toEqual([]);
  // Alerts are off here, so there is no test alert to send (owner.alerts.browser.test.tsx).
  await expect.element(page.getByText('Alerts are off: ALERT_WEBHOOK_URL is not set.')).toBeVisible();
  expect(page.getByRole('button', { name: 'Send test alert' }).elements()).toHaveLength(0);

  await page.getByRole('button', { name: 'Check now' }).click();
  await expect.element(page.getByText('Failing')).toBeVisible();
  expect(checks).toHaveLength(1);
  expect(checks[0].method).toBe('POST');
  expect(checks[0].headers).toMatchObject({ 'X-CSRF-Token': 'csrf-token-1' });

  await expect.element(page.getByText('PSNC · Connection')).toBeVisible();
  await expect.element(page.getByText('llm.hpc.psnc.pl:443', { exact: true })).toBeVisible();
  await expect.element(page.getByText('5.0 s')).toBeVisible();
  await expect.element(page.getByText(RESULT.checks['psnc:connection'][0].output)).toBeVisible();
  await expect.element(page.getByText('PSNC · Chat model')).toBeVisible();
  await expect.element(page.getByText('412 ms')).toBeVisible();
  expect(document.querySelectorAll('[aria-label="Failing"]')).toHaveLength(1);
  expect(document.querySelectorAll('[aria-label="Passing"]')).toHaveLength(1);

  // The same page, answered as an admin who is not the owner: the card goes and nothing more is asked.
  role = 'admin';
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.poll(() => document.body.textContent?.includes('Model services')).toBe(false);
  expect(checks).toHaveLength(1);
  root.remove();
});
