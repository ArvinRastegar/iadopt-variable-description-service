import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from 'sonner';

/*
 * The workspace says whether the variable is already in the I-ADOPT catalogue (issue 7), next to the definition:
 * the same definition says it exists; otherwise the closest is shown for the person to judge, the next two on
 * request, with no score.
 * The check runs beside every decomposition and never holds it up. No request reaches a real API.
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

let unmount: (() => void) | null = null;
/** The definitions the page looked up, in order. */
let lookups: string[] = [];
/** The answers to the next lookups, in order; one may wait until the test lets it go. */
let answers: Array<() => Response | Promise<Response>> = [];
let decompositions = 0;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  lookups = [];
  answers = [];
  decompositions = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return json({ user, auth_enabled: true });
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
  await expect.element(page.getByRole('button', { name: /^Account menu for/ })).toBeVisible();
}

/** Decompose a definition from the start page; the decomposition fails, the catalogue check answers. */
async function decompose(definition: string) {
  await mountApp('#/');
  await userEvent.fill(page.getByLabelText('Variable definition'), definition);
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(page.getByText('Decomposition failed')).toBeVisible();
}

const panel = () => page.getByRole('region', { name: 'In the I-ADOPT catalogue' });

test('the same definition says the variable is already in the catalogue, with a link to it', async () => {
  answers.push(() => json({ exact: [entry(1, 'Sea water potential temperature')], nearest: [], nearest_problem: null, catalogue: CATALOGUE, catalogue_problem: null }));
  await decompose('Sea water potential temperature');
  await expect.element(panel().getByText('Already in the catalogue')).toBeVisible();
  const link = panel().getByRole('link', { name: 'Sea water potential temperature' });
  await expect.element(link).toHaveAttribute('href', entry(1, '').nanopub_uri);
  await expect.element(link).toHaveAttribute('target', '_blank');
  expect(lookups).toEqual(['Sea water potential temperature']);
  expect(decompositions).toBe(1);
});

test('otherwise the closest is shown as a candidate, the next two on request, without a score', async () => {
  const nearest = ['Salinity of sea surface water', 'Sea water temperature', 'Air temperature at 2 m']
    .map((label, index) => entry(index + 2, label, 0.95 - index / 10));
  answers.push(() => json({ exact: [], nearest, nearest_problem: null, catalogue: CATALOGUE, catalogue_problem: null }));
  answers.push(() => json({ exact: [], nearest, nearest_problem: null, catalogue: CATALOGUE, catalogue_problem: null }));
  await decompose('Temperature of the sea surface layer');
  await expect.element(panel().getByText('No variable has this definition.', { exact: true })).toBeVisible();
  await expect.element(panel().getByText('Closest in the catalogue: is it the same variable?')).toBeVisible();
  expect(panel().getByText('Already in the catalogue').query()).toBeNull();
  const shown = () => panel().getByRole('list', { name: 'Closest in the catalogue' }).getByRole('link').all()
    .map((link) => link.element().textContent?.trim());
  await expect.poll(shown).toEqual(['Salinity of sea surface water']);
  const more = panel().getByRole('button', { name: 'Show more' });
  await expect.element(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  await expect.poll(shown).toEqual(nearest.map((item) => item.label));
  await expect.element(panel().getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
  expect(panel().element().textContent).not.toMatch(/0\.9|95 ?%/);
  // A new check starts with the closest alone again.
  await panel().getByRole('button', { name: 'Check again' }).click();
  await expect.element(panel().getByRole('button', { name: 'Show more' })).toBeVisible();
  expect(shown()).toEqual(['Salinity of sea surface water']);
  expect(lookups).toEqual(['Temperature of the sea surface layer', 'Temperature of the sea surface layer']);
});

test('without similar variables it still says that none has this definition, and why the list is missing', async () => {
  answers.push(() => json({
    exact: [], nearest: [], catalogue: CATALOGUE, catalogue_problem: null,
    nearest_problem: { source: 'psnc', reason: 'timeout', message: "The similar variables couldn't be listed. PSNC's embedding model didn't answer in time." },
  }));
  await decompose('Nitrate in river water');
  await expect.element(panel().getByText('No variable has this definition.', { exact: true })).toBeVisible();
  await expect.element(panel().getByText("PSNC's embedding model didn't answer in time.", { exact: false })).toBeVisible();
});

test("a network that can't list the catalogue is said, and the check can be run again", async () => {
  answers.push(() => json({ detail: { message: "The nanopublication network isn't answering, so this service couldn't list the I-ADOPT catalogue.", source: 'nanopub_network', service: 'query', reason: 'unreachable' } }, 502));
  answers.push(() => json({ exact: [entry(1, 'Nitrate in river water')], nearest: [], nearest_problem: null, catalogue: CATALOGUE, catalogue_problem: null }));
  await decompose('Nitrate in river water');
  await expect.element(panel().getByText("The nanopublication network isn't answering", { exact: false })).toBeVisible();
  await panel().getByRole('button', { name: 'Check again' }).click();
  await expect.element(panel().getByText('Already in the catalogue')).toBeVisible();
  expect(lookups).toEqual(['Nitrate in river water', 'Nitrate in river water']);
});

test('an answer from an earlier list says so, and a changed definition is pointed out', async () => {
  answers.push(() => json({
    exact: [], nearest: [entry(2, 'Sea water temperature')], nearest_problem: null, catalogue: CATALOGUE,
    catalogue_problem: { service: 'query', reason: 'timeout', message: 'The nanopublication network took too long to list the I-ADOPT catalogue.' },
  }));
  await decompose('Temperature of sea water');
  await expect.element(panel().getByText('took too long to list the I-ADOPT catalogue. This is the list from', { exact: false })).toBeVisible();
  // With one variable near, there is nothing more to show.
  await expect.element(panel().getByRole('link', { name: 'Sea water temperature' })).toBeVisible();
  expect(panel().getByRole('button', { name: 'Show more' }).query()).toBeNull();
  await page.getByRole('region', { name: 'Definition', exact: true }).getByRole('button', { name: 'Edit', exact: true }).click();
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Temperature of fresh water');
  await expect.element(panel().getByText('The definition changed since this check.')).toBeVisible();
  expect(lookups).toEqual(['Temperature of sea water']);
});

test('a check refused for want of a session says so and leaves the sign-in to the decomposition', async () => {
  answers.push(() => json({ detail: 'Authentication required.' }, 401));
  await decompose('Nitrate in river water');
  await expect.element(panel().getByText('Sign in to check the catalogue.')).toBeVisible();
  // The decomposition beside it decides about the session; the check alone signs nobody out.
  await expect.element(page.getByRole('button', { name: /^Account menu for/ })).toBeVisible();
});

test('the decomposition never waits for the check', async () => {
  let answer = () => {};
  answers.push(() => new Promise<Response>((resolve) => {
    answer = () => resolve(json({ exact: [entry(1, 'Sea water potential temperature')], nearest: [], nearest_problem: null, catalogue: CATALOGUE, catalogue_problem: null }));
  }));
  // The decomposition ends (here with its failure) while the check still waits for its answer.
  await decompose('Sea water potential temperature');
  await expect.element(panel().getByText('Checking the catalogue…')).toBeVisible();
  answer();
  await expect.element(panel().getByText('Already in the catalogue')).toBeVisible();
});

test('only the latest check shows its answer', async () => {
  let earlier = () => {};
  answers.push(() => new Promise<Response>((resolve) => {
    earlier = () => resolve(json({ exact: [entry(1, 'The earlier answer')], nearest: [], nearest_problem: null, catalogue: CATALOGUE, catalogue_problem: null }));
  }));
  answers.push(() => json({ exact: [], nearest: [entry(2, 'The later answer')], nearest_problem: null, catalogue: CATALOGUE, catalogue_problem: null }));
  await decompose('Nitrate in river water');
  await page.getByRole('region', { name: 'Definition', exact: true }).getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(panel().getByRole('link', { name: 'The later answer' })).toBeVisible();
  earlier();
  // The earlier answer comes last; give it time to arrive, then it must not be the one shown.
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(panel().getByText('Already in the catalogue').query()).toBeNull();
  await expect.element(panel().getByRole('link', { name: 'The later answer' })).toBeVisible();
  expect(lookups).toEqual(['Nitrate in river water', 'Nitrate in river water']);
  expect(decompositions).toBe(2);
});
