import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from 'sonner';

/*
 * password-change (components/password-change.md, D-065), section 6, on the main page: where the account menu
 * shows "Change password", what its dialog sends, and what it shows after a refusal and after a success. The
 * admin page's history label is in admin.accounts.browser.test.tsx. No request reaches a real API.
 */

interface Call { method: string; path: string; body: string }
type Answer = () => Response | Promise<Response>;

const OWN = ['public_tools', 'session', 'account_data', 'decompose', 'save_and_review', 'publish', 'retract_own'];
const ROUTE = '/api/auth/me/password';
const CURRENT = 'password-123';
const NEW = 'a new long passphrase';
const CURRENT_LABEL = 'Current password';
const NEW_LABEL = 'New password, at least 15 characters';
const CONFIRM_LABEL = 'Confirm new password';
const WRONG = 'The current password is wrong.';
const LIMITED = 'Too many requests. Try again in 42 seconds.';
const FAILED = 'The request failed. Check your connection and try again.';
const NOT_ACCEPTED = 'These passwords were not accepted. Check them and try again.';

let calls: Call[] = [];
let unmount: (() => void) | null = null;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

const bob = { id: 4, username: 'bob', display_name: 'Bob Example', roles: ['user'], role: 'user', auth_provider: 'local' };

/**
 * Answer the API as bob's session: `signIn` started it, the header names `methods`, `authEnabled` says whether
 * authentication is on, `change` answers the route and `publications` the list of publications.
 */
function stubApi({
  signIn = 'password', methods = 'password', authEnabled = true, change = () => new Response(null, { status: 204 }),
  publications = () => json({ publications: [], network_problem: null, checked_at: '2026-12-10T10:00:00+00:00' }),
}: {
  signIn?: string | null; methods?: string; authEnabled?: boolean; change?: Answer; publications?: Answer;
} = {}) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(String(url), window.location.href).pathname;
    const method = options.method ?? 'GET';
    calls.push({ method, path, body: typeof options.body === 'string' ? options.body : '' });
    if (method === 'POST' && path === ROUTE) return change();
    if (method === 'POST' && path === '/api/auth/login') return json({ user: bob, auth_enabled: authEnabled });
    if (method === 'POST' && path === '/api/auth/logout') return json({ status: 'ok' });
    if (method === 'GET' && path === '/api/publications') return publications();
    if (path === '/api/auth/me') {
      return json({
        user: bob, auth_enabled: authEnabled, sign_in: signIn, csrf_token: signIn === 'rohub' ? 'token-1' : null,
        capabilities: Object.fromEntries(OWN.map((name) => [name, { allowed: true, reason: null, message: null }])),
      }, 200, { 'X-IADOPT-Sign-In': methods });
    }
    if (path === '/api/auth/me/orcids') return json({ orcids: [] });
    if (path === '/api/events') return json({ status: 'ok' });
    if (path === '/api/model-options') return json({ default_model_provider: 'psnc', providers: { psnc: { label: 'PSNC', default_model_name: 'm', model_names: ['m'] } } });
    if (path === '/api/nanopub/preparation-options') return json({ conforms_to_uri: 'https://w3id.org/iadopt/ont/Variable', created_with_label: 'x' });
    throw new Error(`Unexpected API request: ${method} ${path}`);
  }));
}

beforeEach(() => {
  calls = [];
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  toast.dismiss();
  unmount?.();
  unmount = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', window.location.pathname);
});

async function mountApp(hash = '#/') {
  window.location.hash = hash;
  // The layout engine measures text with this element, as on the real page.
  const helper = document.createElement('div');
  helper.id = 'helper';
  helper.innerHTML = '<svg><text></text></svg>';
  const container = document.createElement('div');
  document.body.append(helper, container);
  const { mountApp: mount } = await import('../src/app/main');
  const root = mount(container);
  unmount = () => {
    root.unmount();
    container.remove();
    helper.remove();
  };
}

const accountMenu = () => page.getByRole('button', { name: /^Account menu for Bob Example/ });
const menuItem = () => page.getByRole('menuitem', { name: 'Change password', exact: true });
const dialog = () => page.getByRole('dialog', { name: 'Change password' });
const field = (label: string) => page.getByLabelText(label, { exact: true }).element() as HTMLInputElement;
const changeCalls = () => calls.filter((call) => call.method === 'POST' && call.path === ROUTE);

async function openMenu() {
  await accountMenu().click();
  await expect.element(page.getByRole('menuitem', { name: 'Sign out', exact: true })).toBeVisible();
}

async function openDialog() {
  await openMenu();
  await menuItem().click();
  await expect.element(dialog()).toBeVisible();
}

/** Fill the three fields and send the form with its own button. */
async function send(current: string, next: string, confirmation: string) {
  await userEvent.fill(page.getByLabelText(CURRENT_LABEL, { exact: true }), current);
  await userEvent.fill(page.getByLabelText(NEW_LABEL, { exact: true }), next);
  await userEvent.fill(page.getByLabelText(CONFIRM_LABEL, { exact: true }), confirmation);
  await dialog().getByRole('button', { name: 'Change password', exact: true }).click();
}

const WHERE: Array<[string, string, boolean]> = [
  ['password', 'password', true],
  ['password', 'password, rohub', true],
  ['password', 'rohub', false], // the owner, where only ROHub signs people in
  ['rohub', 'password, rohub', false],
];

test.each(WHERE)('with a session a %s sign-in started, where the header names %j, the menu shows "Change password": %s', async (signIn, methods, shown) => {
  stubApi({ signIn, methods });
  await mountApp();
  await openMenu();
  expect(menuItem().query() !== null).toBe(shown);
});

test('the dialog sends both passwords to the route, closes and says that the other browsers were signed out', async () => {
  stubApi();
  await mountApp();
  await openDialog();

  // What a password manager reads: whose password it is, which field holds the current one and which the new one.
  const form = field(CURRENT_LABEL).closest('form');
  expect((form?.querySelector('input[autocomplete="username"]') as HTMLInputElement | null)?.value).toBe('bob');
  expect([CURRENT_LABEL, NEW_LABEL, CONFIRM_LABEL].map((label) => field(label).autocomplete)).toEqual(['current-password', 'new-password', 'new-password']);
  expect(dialog().getByRole('button', { name: 'Show password' }).elements()).toHaveLength(3);

  await send(CURRENT, NEW, NEW);
  await expect.poll(() => changeCalls().length).toBe(1);
  expect(JSON.parse(changeCalls()[0].body)).toEqual({ current_password: CURRENT, new_password: NEW });
  await expect.element(dialog()).not.toBeInTheDocument();
  await expect.element(page.getByText('Password changed')).toBeVisible();
  await expect.element(page.getByText(/other browsers were signed out/)).toBeVisible();
  // The page stays signed in.
  await expect.element(accountMenu()).toBeVisible();
  expect(page.getByRole('dialog', { name: 'Sign in' }).query()).toBeNull();
});

test('the form sends nothing for a new password under 15 characters or a confirmation that differs', async () => {
  stubApi();
  await mountApp();
  await openDialog();

  // 14 characters that are 15 UTF-16 units: the browser's own check lets them through, and the route would not.
  const short = `${'a'.repeat(13)}😀`;
  await send(CURRENT, short, short);
  await expect.element(page.getByText('The new password needs at least 15 characters.')).toBeVisible();
  expect(changeCalls()).toHaveLength(0);

  await send(CURRENT, NEW, `${NEW}.`);
  await expect.element(page.getByText('The passwords do not match.')).toBeVisible();
  expect(changeCalls()).toHaveLength(0);

  // The same button sends once both are right.
  await send(CURRENT, NEW, NEW);
  await expect.poll(() => changeCalls().length).toBe(1);
});

test('the three fields take no more than the 1,024 characters the route takes', async () => {
  stubApi();
  await mountApp();
  await openDialog();
  const labels = [CURRENT_LABEL, NEW_LABEL, CONFIRM_LABEL];
  for (const label of labels) await userEvent.fill(page.getByLabelText(label, { exact: true }), 'a'.repeat(1100));
  expect(labels.map((label) => field(label).value.length)).toEqual([1024, 1024, 1024]);
});

const REFUSED: Array<[string, Answer, string]> = [
  ['a wrong current password', () => json({ detail: WRONG, reason: 'wrong_password' }, 403), WRONG],
  ['the limit', () => json({ detail: LIMITED, reason: 'rate_limited' }, 429, { 'Retry-After': '42' }), LIMITED],
  ['a failure of the network', () => Promise.reject(new TypeError('Failed to fetch')), FAILED],
  // A 422 repeats what was sent, so the dialog shows words of its own.
  ['a body the route does not take', () => json({ detail: [{ type: 'string_too_long', loc: ['body', 'current_password'], input: CURRENT }] }, 422), NOT_ACCEPTED],
];

test.each(REFUSED)('after %s the dialog shows the message, empties the current password and stays open', async (_, change, message) => {
  // The page logs a request that failed; the log is not what this test is about.
  if (message === FAILED) vi.spyOn(console, 'error').mockImplementation(() => {});
  stubApi({ change });
  await mountApp();
  await openDialog();
  await send(CURRENT, NEW, NEW);
  await expect.element(page.getByText(message)).toBeVisible();
  expect(changeCalls()).toHaveLength(1);
  expect(field(CURRENT_LABEL).value).toBe('');
  expect(field(NEW_LABEL).value).toBe(NEW);
  await expect.element(dialog()).toBeVisible();
  expect(dialog().element().textContent).not.toContain(CURRENT);
  expect(page.getByText('Password changed').query()).toBeNull();
});

test('after a 401 the page asks to sign in again, and the dialog does not come back by itself', async () => {
  // A password sign-in in another browser ended this one's session (section 8).
  stubApi({ change: () => json({ detail: 'Authentication required.' }, 401, { 'X-IADOPT-Sign-In': 'password' }) });
  await mountApp();
  await openDialog();
  await send(CURRENT, NEW, NEW);
  const signIn = page.getByRole('dialog', { name: 'Sign in' });
  await expect.element(signIn).toBeVisible();
  await expect.element(page.getByText(/Sign in to change your password/)).toBeVisible();
  expect(dialog().query()).toBeNull();

  await userEvent.fill(page.getByLabelText('Username', { exact: true }), 'bob');
  await userEvent.fill(page.getByLabelText('Password', { exact: true }), NEW);
  await signIn.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.element(accountMenu()).toBeVisible();
  await expect.element(signIn).not.toBeInTheDocument();
  expect(dialog().query()).toBeNull();
});

/** Sign in with the header's button and the sign-in dialog. */
async function signInAgain(password: string) {
  await page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true }).click();
  const signIn = page.getByRole('dialog', { name: 'Sign in' });
  await userEvent.fill(page.getByLabelText('Username', { exact: true }), 'bob');
  await userEvent.fill(page.getByLabelText('Password', { exact: true }), password);
  await signIn.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.element(signIn).not.toBeInTheDocument();
}

const STALE = () => json({ detail: 'Authentication required.' }, 401);

test.each<[string, boolean]>([['while the change runs', true], ['after the change answered', false]])(
  'a 401 to a request sent with the session a change replaced, answered %s, keeps the page signed in',
  async (_, during) => {
    // The list of publications logs the failed request; the log is not what this test is about.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    let answerList: (response: Response) => void = () => {};
    let answerChange: (response: Response) => void = () => {};
    stubApi({
      publications: () => new Promise((resolve) => { answerList = resolve; }),
      change: () => new Promise((resolve) => { answerChange = resolve; }),
    });
    await mountApp('#/publications');
    await expect.poll(() => calls.some((call) => call.path === '/api/publications')).toBe(true);
    await openDialog();
    await send(CURRENT, NEW, NEW);
    await expect.poll(() => changeCalls().length).toBe(1);

    // The change ended the session the list was asked with; the list's answer has arrived once it is logged.
    if (during) {
      answerList(STALE());
      await expect.poll(() => logged.mock.calls.length).toBeGreaterThan(0);
    }
    answerChange(new Response(null, { status: 204 }));
    await expect.element(page.getByText('Password changed')).toBeVisible();
    if (!during) {
      answerList(STALE());
      await expect.poll(() => logged.mock.calls.length).toBeGreaterThan(0);
    }

    await openMenu();
    expect(page.getByRole('dialog', { name: 'Sign in' }).query()).toBeNull();
  },
);

test('a list of publications that a 401 for the replaced session answers stays shown and is asked again', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const listed = (label: string) => () => json({
    publications: [{
      record_id: 'aaaaaaaaaaaaaaaa', label, variable_uri: 'https://w3id.org/np/RAexample/variable',
      publications: [{ nanopub_uri: 'https://w3id.org/np/RAexample', published_at: '2026-12-01T10:00:00+00:00', orcid: null, version: 0 }],
      network: { status: 'current', head: 'https://w3id.org/np/RAexample', heads: [], updated_elsewhere: false },
    }],
    network_problem: null, checked_at: '2026-12-10T10:00:00+00:00',
  });
  let answerList: (response: Response) => void = () => {};
  const answers: Answer[] = [listed('first answer'), () => new Promise((resolve) => { answerList = resolve; })];
  stubApi({ publications: () => (answers.shift() ?? listed('asked again'))() });
  await mountApp('#/publications');
  await expect.element(page.getByText('first answer')).toBeVisible();

  // "Check again" asks with the session the change then replaces.
  const checkAgain = page.getByRole('button', { name: /Check again/ });
  await checkAgain.click();
  await expect.poll(() => calls.filter((call) => call.path === '/api/publications').length).toBe(2);
  await openDialog();
  await send(CURRENT, NEW, NEW);
  await expect.element(page.getByText('Password changed')).toBeVisible();
  const before = logged.mock.calls.length;
  answerList(STALE());
  await expect.poll(() => logged.mock.calls.length).toBeGreaterThan(before);
  await expect.element(checkAgain).toBeEnabled();

  expect(page.getByText('first answer').query()).not.toBeNull();
  expect(page.getByText('Loading your publications…').query()).toBeNull();
  await expect.element(page.getByText('asked again'), { timeout: 5_000 }).toBeVisible();
});

test('a dialog open when a background request finds the session ended stays closed after the next sign-in', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let answerList: (response: Response) => void = () => {};
  stubApi({ publications: () => new Promise((resolve) => { answerList = resolve; }) });
  await mountApp('#/publications');
  await expect.poll(() => calls.some((call) => call.path === '/api/publications')).toBe(true);
  await openDialog();

  // A password sign-in in another browser ended this one's session (section 8).
  answerList(STALE());
  await expect.element(dialog()).not.toBeInTheDocument();
  await signInAgain(CURRENT);
  await expect.element(accountMenu()).toBeVisible();
  expect(dialog().query()).toBeNull();
});

test('where authentication is switched off, a sign-in in the dialog does not offer "Change password"', async () => {
  // Every sign-in answers with the development user, whose session no password started.
  stubApi({ authEnabled: false, signIn: null });
  await mountApp();
  await openMenu();
  expect(menuItem().query()).toBeNull();
  await page.getByRole('menuitem', { name: 'Sign out', exact: true }).click();
  await signInAgain(CURRENT);

  await openMenu();
  await expect.element(menuItem()).not.toBeInTheDocument();
});
