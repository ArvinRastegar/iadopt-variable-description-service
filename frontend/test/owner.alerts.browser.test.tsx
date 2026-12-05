import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

/*
 * Alerts to the team's chat on the owner's Model services card: the card says whether they are on, never the
 * webhook's URL, and "Send test alert" posts one now and says whether it arrived. The admin page mounts itself once
 * per test file. No request reaches a real API.
 */

const allowed = { allowed: true, reason: null, message: null };
const refused = { allowed: false, reason: 'owner_required', message: 'Only the owner can do this.' };
const SESSION = {
  auth_enabled: true,
  user: { id: 1, username: 'olivia', display_name: 'Olivia', email: '', roles: ['admin', 'user'], role: 'owner', is_active: true, auth_provider: 'local' },
  capabilities: { manage_users: allowed, view_activity: refused, export_research: refused, manage_admins: allowed },
  csrf_token: 'csrf-token-1',
};

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('the owner sees that alerts are on and sends a test alert, which says whether it arrived', async () => {
  const tests: RequestInit[] = [];
  const answers = [{ sent: true }, { sent: false, detail: 'The webhook answered HTTP 404.' }];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return json(SESSION);
    if (path === '/api/admin/users') return json({ users: [] });
    if (path === '/api/admin/alerts') return json({ configured: true });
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

  await expect.element(page.getByText('Alerts go to the team’s chat.')).toBeVisible();
  expect(tests).toEqual([]);  // nothing is posted until the owner asks

  await page.getByRole('button', { name: 'Send test alert' }).click();
  await expect.element(page.getByText('Test alert sent')).toBeVisible();
  await expect.element(page.getByText('Look for it in the channel.')).toBeVisible();
  expect(tests).toHaveLength(1);
  expect(tests[0].method).toBe('POST');
  expect(tests[0].headers).toMatchObject({ 'X-CSRF-Token': 'csrf-token-1' });

  await page.getByRole('button', { name: 'Send test alert' }).click();
  await expect.element(page.getByText('Test alert not sent')).toBeVisible();
  await expect.element(page.getByText('The webhook answered HTTP 404.')).toBeVisible();
  expect(page.getByText('Test alert sent').elements()).toHaveLength(0);
  expect(tests).toHaveLength(2);
  root.remove();
});
