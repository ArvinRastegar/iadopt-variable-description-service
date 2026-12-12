import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from 'sonner';

/*
 * The Similar variables tab (issue 7): the same definition says the variable is already in the I-ADOPT catalogue;
 * otherwise up to three similar ones are listed for the person to judge, or the closest as an example when none is
 * similar, never with a score. The check runs beside every decomposition and never holds it up; the workspace says
 * only that the definition is already published. No request reaches a real API.
 */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const user = { id: 1, username: 'reader', display_name: 'Local reader', roles: ['user'] };
const CATALOGUE = { variables: 15, listed_at: '2026-12-01T12:00:00+00:00', unread: 0, query: 'https://w3id.org/np/RAquery' };

function entry(n: number, label: string, similarity = 0.9) {
  return {
    nanopub_uri: `https://w3id.org/np/RA${String(n).padStart(43, 'x')}`,
    variable_uri: `https://w3id.org/iadopt/variable/${n}`,
    label,
    text: `${label}, as it was defined`,
    text_field: 'skos:definition',
    similarity,
  };
}

/** A lookup's answer: no such variable and nothing near, unless the fields say otherwise. */
const found = (fields: Record<string, unknown>) => () => json({
  exact: [], nearest: [], similar: false, nearest_problem: null, catalogue: CATALOGUE, catalogue_problem: null, ...fields,
});

let unmount: (() => void) | null = null;
let signedIn = true;
/** The definitions the page looked up, in order. */
let lookups: string[] = [];
/** The answers to the next lookups, in order; one may wait until the test lets it go. */
let answers: Array<() => Response | Promise<Response>> = [];
let decompositions = 0;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  signedIn = true;
  lookups = [];
  answers = [];
  decompositions = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return signedIn ? json({ user, auth_enabled: true }) : json({ detail: 'Authentication required.' }, 401);
    if (path === '/api/auth/me/orcids') return json({ orcids: [] });
    if (path === '/api/events') return json({ status: 'ok' });
    if (path === '/api/model-options') return json({ default_model_provider: 'psnc', providers: { psnc: { label: 'PSNC', default_model_name: 'm', model_names: ['m'] } } });
    if (path === '/api/nanopub/preparation-options') return json({ conforms_to_uri: 'https://w3id.org/iadopt/ont/Variable', created_with_label: 'x' });
    if (path === '/api/decompose/stream') {
      decompositions += 1;
      return json({ detail: 'The model is not available.' }, 502);
    }
    if (path === '/api/catalogue/lookup') {
      lookups.push(JSON.parse(String(options.body)).definition);
      const next = answers.shift();
      if (!next) throw new Error('No answer was prepared for this catalogue lookup.');
      return next();
    }
    throw new Error(`Unexpected API request: ${options.method ?? 'GET'} ${path}`);
  }));
});

afterEach(() => {
  toast.dismiss();
  unmount?.();
  unmount = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountApp(hash: string) {
  window.location.hash = hash;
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
  const account = signedIn ? page.getByRole('button', { name: /^Account menu for/ }) : page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true });
  await expect.element(account).toBeVisible();
}

/** Decompose a definition from the start page; the decomposition fails, the catalogue check answers. */
async function decompose(definition: string) {
  await mountApp('#/');
  await userEvent.fill(page.getByLabelText('Variable definition'), definition);
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(page.getByText('Decomposition failed')).toBeVisible();
}

/** Open the tab from the main menu, whose entry reads `name` (it carries what the check found). */
async function openSimilar(name: string | RegExp = /^Similar variables/) {
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name, exact: typeof name === 'string' }).click();
  await expect.element(page.getByRole('heading', { level: 1, name: 'Similar variables' })).toBeVisible();
}

const tab = () => page.getByRole('main');
const listed = (list: string) => tab().getByRole('list', { name: list }).getByRole('link').all().map((link) => link.element().textContent?.trim());
const copyLine = () => page.getByText('Already in the I-ADOPT catalogue: see', { exact: false });

test('the same definition says the variable is already published, in the workspace and on the tab', async () => {
  answers.push(found({ exact: [entry(1, 'Sea water potential temperature')] }));
  await decompose('Sea water potential temperature');
  await expect.element(copyLine()).toBeVisible();
  await expect.element(page.getByRole('complementary').getByRole('link', { name: 'Similar variables' })).toHaveAttribute('href', '#/similar');
  await openSimilar('Similar variables (1 found)');
  await expect.element(tab().getByText('Already in the catalogue', { exact: true })).toBeVisible();
  const link = tab().getByRole('link', { name: 'Sea water potential temperature' });
  await expect.element(link).toHaveAttribute('href', entry(1, '').nanopub_uri);
  await expect.element(link).toHaveAttribute('target', '_blank');
  expect(lookups).toEqual(['Sea water potential temperature']);
  expect(decompositions).toBe(1);
});

test('similar variables are listed, all three, with the definition and no score; the workspace says nothing', async () => {
  const nearest = ['Salinity of sea surface water', 'Sea water temperature', 'Air temperature at 2 m']
    .map((label, index) => entry(index + 2, label, 0.95 - index / 10));
  answers.push(found({ nearest, similar: true }), found({ nearest, similar: true }));
  await decompose('Temperature of the sea surface layer');
  await expect.element(page.getByText('Decomposition failed')).toBeVisible();
  expect(copyLine().query()).toBeNull();
  await openSimilar('Similar variables (3 found)');
  await expect.element(tab().getByText('No variable has this definition. These are similar', { exact: false })).toBeVisible();
  await expect.poll(() => listed('Similar in the catalogue')).toEqual(nearest.map((item) => item.label));
  await expect.element(tab().getByText('Temperature of the sea surface layer', { exact: true })).toBeVisible();
  await expect.element(tab().getByText('Sea water temperature, as it was defined')).toBeVisible();
  expect(tab().element().textContent).not.toMatch(/0\.9|95 ?%/);
  await tab().getByRole('button', { name: 'Check again' }).click();
  await expect.poll(() => lookups).toEqual(['Temperature of the sea surface layer', 'Temperature of the sea surface layer']);
});

test('with none similar the closest is shown as an example, and the tab counts nothing', async () => {
  answers.push(found({ nearest: [entry(5, 'Wind speed at 10 m', 0.41)], similar: false }));
  await decompose('Nitrate in river water');
  await openSimilar(/^Similar variables$/);
  await expect.element(tab().getByText("No similar variables found. Here's the closest published one, as an example of how a variable is described.")).toBeVisible();
  await expect.poll(() => listed('Closest in the catalogue')).toEqual(['Wind speed at 10 m']);
});

test('without similar variables it still says that none has this definition, and why the list is missing', async () => {
  answers.push(found({ nearest_problem: { source: 'psnc', reason: 'timeout', message: "The similar variables couldn't be listed. PSNC's embedding model didn't answer in time." } }));
  await decompose('Nitrate in river water');
  await openSimilar();
  await expect.element(tab().getByText('No variable has this definition.', { exact: true })).toBeVisible();
  await expect.element(tab().getByText("PSNC's embedding model didn't answer in time.", { exact: false })).toBeVisible();
});

test("a network that can't list the catalogue is said, and the check can be run again", async () => {
  answers.push(() => json({ detail: { message: "The nanopublication network isn't answering, so this service couldn't list the I-ADOPT catalogue.", source: 'nanopub_network', service: 'query', reason: 'unreachable' } }, 502));
  answers.push(found({ exact: [entry(1, 'Nitrate in river water')] }));
  await decompose('Nitrate in river water');
  await openSimilar();
  await expect.element(tab().getByText("The nanopublication network isn't answering", { exact: false })).toBeVisible();
  await tab().getByRole('button', { name: 'Check again' }).click();
  await expect.element(tab().getByText('Already in the catalogue', { exact: true })).toBeVisible();
  expect(lookups).toEqual(['Nitrate in river water', 'Nitrate in river water']);
});

test('an answer from an earlier list says so, and a changed definition is pointed out', async () => {
  answers.push(found({
    nearest: [entry(2, 'Sea water temperature')], similar: true,
    catalogue_problem: { service: 'query', reason: 'timeout', message: 'The nanopublication network took too long to list the I-ADOPT catalogue.' },
  }));
  await decompose('Temperature of sea water');
  await page.getByRole('region', { name: 'Definition', exact: true }).getByRole('button', { name: 'Edit', exact: true }).click();
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Temperature of fresh water');
  await openSimilar();
  await expect.element(tab().getByText('took too long to list the I-ADOPT catalogue. This is the list from', { exact: false })).toBeVisible();
  await expect.element(tab().getByText('The definition changed since this check.')).toBeVisible();
  await expect.element(tab().getByText('Temperature of sea water', { exact: true })).toBeVisible();
  expect(lookups).toEqual(['Temperature of sea water']);
});

test('a check refused for want of a session says so and leaves the sign-in to the decomposition', async () => {
  answers.push(() => json({ detail: 'Authentication required.' }, 401));
  await decompose('Nitrate in river water');
  await openSimilar();
  await expect.element(tab().getByText('Sign in to check the catalogue.')).toBeVisible();
  // The decomposition beside it decides about the session; the check alone signs nobody out.
  await expect.element(page.getByRole('button', { name: /^Account menu for/ })).toBeVisible();
});

test('the decomposition never waits for the check', async () => {
  let answer = () => {};
  answers.push(() => new Promise<Response>((resolve) => {
    answer = () => resolve(found({ exact: [entry(1, 'Sea water potential temperature')] })());
  }));
  // The decomposition ends (here with its failure) while the check still waits for its answer.
  await decompose('Sea water potential temperature');
  await openSimilar();
  await expect.element(tab().getByText('Checking the catalogue…')).toBeVisible();
  answer();
  await expect.element(tab().getByText('Already in the catalogue', { exact: true })).toBeVisible();
});

test('only the latest check shows its answer', async () => {
  let earlier = () => {};
  answers.push(() => new Promise<Response>((resolve) => {
    earlier = () => resolve(found({ exact: [entry(1, 'The earlier answer')] })());
  }));
  answers.push(found({ nearest: [entry(2, 'The later answer')], similar: true }));
  await decompose('Nitrate in river water');
  await page.getByRole('region', { name: 'Definition', exact: true }).getByRole('button', { name: /^Decompose/ }).click();
  await expect.poll(() => decompositions).toBe(2);
  await openSimilar();
  await expect.element(tab().getByRole('link', { name: 'The later answer' })).toBeVisible();
  earlier();
  // The earlier answer comes last; give it time to arrive, then it must not be the one shown.
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(tab().getByText('Already in the catalogue', { exact: true }).query()).toBeNull();
  await expect.element(tab().getByRole('link', { name: 'The later answer' })).toBeVisible();
  expect(lookups).toEqual(['Nitrate in river water', 'Nitrate in river water']);
});

test('signed out, the tab asks for a sign-in and checks nothing', async () => {
  signedIn = false;
  await mountApp('#/similar');
  await expect.element(tab().getByText('Sign in to look for similar variables')).toBeVisible();
  await expect.element(tab().getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  expect(lookups).toEqual([]);
});
