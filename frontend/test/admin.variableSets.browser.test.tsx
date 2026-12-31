import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

/*
 * The Variable sets card on the admin page: the sets there are, and the form that publishes a new one. A set is public
 * and stays as it is, so the form asks for a confirmation; what the network could not do is shown as the network's
 * problem, with what was typed still there, also when the session has ended, and an answer that got lost is not called
 * a failure. "Retract by link" takes a set out of the list. No request reaches a real API or the nanopublication registry.
 */

const allowed = { allowed: true, reason: null, message: null };
const refused = { allowed: false, reason: 'owner_required', message: 'Only the owner can do this.' };
const SESSION = {
  auth_enabled: true,
  user: { id: 2, username: 'carol', display_name: 'Carol', email: '', roles: ['admin', 'user'], role: 'admin', is_active: true, auth_provider: 'local' },
  capabilities: { manage_users: refused, view_activity: refused, export_research: allowed, create_sets: allowed, retract_any: allowed, manage_admins: refused },
  csrf_token: 'csrf-token-1',
};
const MARINE = { uri: 'https://example.org/communities#marine', label: 'Marine data community' };
const GROUND = { uri: 'https://example.org/communities#ground', label: 'Soil data community' };
const SOIL = {
  uri: 'https://w3id.org/iadopt/variable/RAsoil',
  label: 'Soil variables',
  description: 'Variables measured in or on the soil.',
  nanopub_url: 'https://w3id.org/np/RAsoil',
  declared_by: GROUND.uri,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
/** An answer whose connection breaks before its text has arrived. */
const cutOff = () => new Response(new ReadableStream({ start: (stream) => stream.error(new TypeError('network error')) }), { status: 200 });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('an admin publishes a variable set, which stands in the list until it is retracted', async () => {
  const sets: Array<typeof SOIL> = [];
  const posted: unknown[] = [];
  let communities = () => json({ communities: [MARINE, GROUND] });
  let publish: () => Response | Promise<Response> = () => json({ detail: { message: 'The registry refused it.', source: 'nanopub_network', service: 'registry', reason: 'rejected' } }, 502);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return json(SESSION);
    if (path === '/api/variable-sets' && init?.method !== 'POST') return json({ sets });
    if (path === '/api/variable-sets/communities') return communities();
    if (path === '/api/variable-sets') {
      posted.push(JSON.parse(String(init?.body)));
      return publish();
    }
    if (path === '/api/nanopub/retract') {
      sets.length = 0;
      return json({ retraction_url: 'https://w3id.org/np/RAgone', published_to: 'test', retracted_nanopub_url: SOIL.nanopub_url });
    }
    throw new Error(`Unexpected API request: ${path}`);
  }));
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  await import('../src/admin/main');
  await expect.element(page.getByText('There are no variable sets yet.')).toBeVisible();

  // Each result comes in a status region that stood there before it, so a screen reader hears it.
  const region = page.getByRole('status').element();
  // Nothing is sent without the confirmation, or for an ORCID iD with a typing mistake.
  const button = page.getByRole('button', { name: 'Publish variable set' });
  const orcid = page.getByLabelText('Your ORCID iD, as the person who creates it');
  await userEvent.fill(page.getByLabelText('Name', { exact: true }), SOIL.label);
  await userEvent.fill(page.getByLabelText(/^Description/), SOIL.description);
  await userEvent.fill(orcid, '0000-0002-1825-0098');
  await expect.element(button).toBeDisabled();
  await page.getByRole('checkbox', { name: /can be changed later/ }).click();
  await expect.element(button).toBeDisabled();
  // A community is found by words of its name in any order, the chosen one stays in sight, and Return sends nothing.
  const search = page.getByRole('searchbox', { name: 'Search the communities' });
  const [marine, ground] = [MARINE, GROUND].map(({ label }) => page.getByRole('radio', { name: label }));
  await userEvent.fill(search, 'data soil');
  await expect.poll(() => marine.query()).toBeNull();
  await ground.click();
  await userEvent.fill(search, 'marine');
  await expect.element(marine).toBeVisible();
  await expect.element(ground).toBeChecked();
  await userEvent.type(search, '{Enter}');
  expect(region.textContent).toBe('');
  await button.click();
  const result = page.getByRole('status');
  await expect.element(result.getByText('The ORCID check digit is invalid.')).toBeVisible();
  expect(posted).toEqual([]);

  // The network refuses it: nothing was published, and what was typed is still there to be sent again.
  await userEvent.fill(orcid, '0000-0002-1825-0097');
  await button.click();
  await expect.poll(() => region.textContent).toContain('The nanopublication network refused it');
  expect(region.textContent).toContain('Nothing was published');

  // Without a whole answer of the service nobody knows; the service's own refusal is final.
  publish = () => Promise.reject(new TypeError('Failed to fetch'));
  await button.click();
  await expect.element(result.getByText('No answer came back')).toBeVisible();
  publish = () => json({ detail: { message: 'A variable set is still being sent.', reason: 'in_progress' } }, 409);
  await button.click();
  await expect.element(result.getByText('Still being sent', { exact: true })).toBeVisible();
  publish = cutOff;
  await button.click();
  await expect.element(result.getByText('No answer came back')).toBeVisible();
  publish = () => new Response('<html><body>504 Gateway Time-out</body></html>', { status: 504 });
  await button.click();
  await expect.element(result.getByText(/The set may be published all the same/)).toBeVisible();
  const listed = page.getByRole('listitem').getByRole('link', { name: SOIL.label });
  publish = () => {
    sets.push(SOIL);
    return json({ detail: 'There is already a variable set with this name.' }, 409);
  };
  await button.click();
  await expect.element(result.getByText('Already there')).toBeVisible();
  await expect.element(listed).toBeVisible();
  sets.length = 0;
  publish = () => json({ detail: 'Authentication required.' }, 401);
  await button.click();
  await expect.element(result.getByText('The set was not created')).toBeVisible();
  await expect.element(result.getByRole('link', { name: 'Sign in in a new tab' })).toBeVisible();
  publish = () => json({ detail: { message: 'Nobody knows.', source: 'nanopub_network', service: 'registry', reason: 'unconfirmed' } }, 502);
  await button.click();
  await expect.element(result.getByText(/Press Refresh after a few minutes/)).toBeVisible();

  // What is typed while a set is being sent would be gone with its answer, so the fields wait.
  let arrive = () => {};
  publish = () => new Promise((resolve) => { arrive = () => { sets.push(SOIL); resolve(json(SOIL)); }; });
  await button.click();
  await expect.element(page.getByLabelText('Name', { exact: true })).toBeDisabled();
  await expect.element(page.getByLabelText(/^Description/)).toBeDisabled();
  await expect.element(marine).toBeDisabled();
  arrive();
  await expect.element(result.getByText(/“Soil variables” is published/)).toBeVisible();
  expect(region.textContent).not.toMatch(/Press Refresh|was not created/); // nothing older stays beside it
  const sent = { label: SOIL.label, description: SOIL.description, declared_by: GROUND.uri, creator_orcid_id: 'https://orcid.org/0000-0002-1825-0097' };
  expect(posted).toEqual(Array(9).fill(sent));

  await expect.element(listed).toHaveAttribute('href', SOIL.nanopub_url);
  await expect.element(page.getByRole('listitem').getByRole('link', { name: GROUND.label })).toHaveAttribute('href', GROUND.uri);
  await expect.element(page.getByLabelText('Name', { exact: true })).toHaveValue('');
  await expect.element(button).toBeDisabled();

  await userEvent.fill(page.getByLabelText('Nanopublication', { exact: true }), SOIL.nanopub_url);
  await userEvent.fill(page.getByLabelText('Your ORCID iD, as the person who retracts it'), '0000-0002-1825-0097');
  await page.getByRole('checkbox', { name: /cannot be undone/ }).click();
  await page.getByRole('button', { name: 'Publish retraction' }).click();
  await expect.element(page.getByText('There are no variable sets yet.')).toBeVisible();

  // The sets are listed also when the communities cannot be read.
  sets.push(SOIL);
  communities = () => json({ detail: { message: 'It took too long.', source: 'nanopub_network', service: 'query', reason: 'timeout' } }, 504);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect.element(page.getByText('It took too long.')).toBeVisible();
  await expect.element(listed).toBeVisible();
});
