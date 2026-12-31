import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

import { navigation } from '../src/lib/leaving';

/*
 * A link to one section of the admin page, as the workspace has one to the variable sets: the page goes there once the
 * parts above the section have arrived, and only then, so that "Refresh" does not move it. Signing in comes back to the
 * section. No request reaches a real API.
 */

const allowed = { allowed: true, reason: null, message: null };
const account = (id: number, role: string) => ({
  id, username: `person${id}`, role, display_name: `Person ${id}`, email: '', roles: role === 'user' ? ['user'] : ['admin', 'user'],
  is_active: true, blocked: false, auth_provider: 'local', external_subject: `person${id}`, email_verified: null, local: true,
  identities: [], created_at: '2026-10-01T09:00:00+00:00', last_login_at: null,
});
const USERS = [account(1, 'admin'), ...Array.from({ length: 40 }, (_, index) => account(index + 2, 'user'))];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('a link to the variable sets leads there, below a list of accounts that arrives later', async () => {
  let arrive = () => {};
  const accounts = new Promise<void>((resolve) => { arrive = resolve; });
  let signedIn = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (!signedIn) return json({ detail: 'Authentication required.' }, 401);
    if (path === '/api/auth/me') {
      return json({ user: USERS[0], auth_enabled: true, capabilities: { manage_users: allowed, create_sets: allowed, retract_any: allowed } });
    }
    if (path === '/api/variable-sets') return json({ sets: [] });
    if (path === '/api/variable-sets/communities') return json({ communities: [] });
    if (path === '/api/admin/users') {
      await accounts;
      return json({ users: USERS });
    }
    throw new Error(`Unexpected API request: ${path}`);
  }));
  window.location.hash = '#variable-sets';
  // As in a browser that does not keep its place when something arrives above it.
  document.documentElement.style.overflowAnchor = 'none';
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  await import('../src/admin/main');
  const heading = page.getByRole('heading', { name: 'Variable sets' });
  await expect.element(heading).toBeVisible();
  arrive();

  // Just below the header, which covers the top 56 pixels.
  const top = () => heading.element().getBoundingClientRect().top;
  await expect.poll(() => window.scrollY).toBeGreaterThan(1000);
  expect(top()).toBeGreaterThan(56);
  expect(top()).toBeLessThan(150);

  window.scrollTo(0, 0);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.element(page.getByText('Loading…')).not.toBeInTheDocument();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(window.scrollY).toBe(0);

  const leave = vi.spyOn(navigation, 'leave').mockImplementation(() => {});
  signedIn = false;
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.poll(() => leave.mock.calls).toEqual([[`./login.html?redirect=${encodeURIComponent(`${window.location.pathname}#variable-sets`)}`]]);
});
