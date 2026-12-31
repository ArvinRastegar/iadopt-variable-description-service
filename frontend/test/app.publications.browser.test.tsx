import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from 'sonner';

import { applyPreNanopubSettingsToTurtle } from '../src/lib/applyPreNanopubSettingsToTurtle.js';

/*
 * The account's publications, through the real interface against a fake backend. The list is the
 * service's; each status is the nanopublication network's, and the network's problems are shown apart from the
 * service's own errors. A published variable opens from the list as a new version: the workspace carries on with
 * its record and the version the network holds, and publishing names the version it replaces. While a decomposition
 * runs, whose result would take the opened variable's place, nothing opens until it ends or is stopped. No request
 * reaches a real API or the network.
 */

const RECORD = 'bbbbbbbbbbbbbbbb';
const HEAD = `https://w3id.org/np/RA${'h'.repeat(43)}`;
const EARLIER = `https://w3id.org/np/RA${'e'.repeat(43)}`;
const NEWER = `https://w3id.org/np/RA${'n'.repeat(43)}`;
const IRI = `https://w3id.org/iadopt/variable/RA${'e'.repeat(43)}`;
const PREPARATION = { conforms_to_uri: 'https://w3id.org/iadopt/ont/Variable', created_with_label: 'I-ADOPT Variable Description Service' };

const DESCRIPTION = (subject: string) => `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<${subject}> a iop:Variable ;
    rdfs:label "dissolved oxygen in water" ;
    iop:hasProperty <http://qudt.org/vocab/quantitykind/MassConcentration> ;
    iop:hasObjectOfInterest <https://www.wikidata.org/entity/Q629> ;
    iop:hasMatrix <https://www.wikidata.org/entity/Q283> .
<http://qudt.org/vocab/quantitykind/MassConcentration> a iop:Property ; rdfs:label "mass concentration" .
<https://www.wikidata.org/entity/Q629> a iop:Entity ; rdfs:label "oxygen" .
<https://www.wikidata.org/entity/Q283> a iop:Entity ; rdfs:label "water" .
`;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function entry(status: string, extra: Record<string, unknown> = {}) {
  return {
    record_id: RECORD,
    label: 'dissolved oxygen in water',
    variable_uri: IRI,
    publications: [
      { nanopub_uri: EARLIER, published_at: '2026-11-20T10:00:00+00:00', orcid: 'https://orcid.org/0000-0002-1825-0097', version: 0 },
      { nanopub_uri: HEAD, published_at: '2026-11-28T10:00:00+00:00', orcid: 'https://orcid.org/0000-0002-1825-0097', version: 2 },
    ],
    network: { status, head: status === 'current' ? HEAD : null, heads: [], updated_elsewhere: false },
    ...extra,
  };
}

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

function fakeBackend(answers: {
  publications: () => Response;
  latest?: () => Response | Promise<Response>;
  resolve?: (body: Record<string, unknown>) => Response | Promise<Response>;
  publish?: () => Response;
  decompose?: (signal?: AbortSignal | null) => Response;
}) {
  const calls: Call[] = [];
  let version = 2;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(String(url), window.location.href).pathname;
    const method = options.method || 'GET';
    const body = typeof options.body === 'string' ? JSON.parse(options.body) as Record<string, unknown> : {};
    calls.push({ method, path, body });
    if (path === '/api/auth/me') return json({ user: { id: 7, username: 'barbara', display_name: 'Barbara', roles: ['user'] }, auth_enabled: true });
    if (path === '/api/auth/me/orcids') return json({ orcids: [] });
    if (path === '/api/model-options') return json({ default_model_provider: 'psnc', providers: { psnc: { label: 'PSNC', default_model_name: 'm', model_names: ['m'] } } });
    if (path === '/api/nanopub/preparation-options') return json(PREPARATION);
    if (path === '/api/events') return json({ status: 'ok' });
    if (path === '/api/publications' && method === 'GET') return answers.publications();
    if (path === `/api/publications/${RECORD}/latest` && answers.latest) return answers.latest();
    if (path === '/api/publications/resolve' && method === 'POST' && answers.resolve) return answers.resolve(body);
    if (path === '/api/decompose/stream' && method === 'POST' && answers.decompose) return answers.decompose(options.signal);
    // The check beside every decomposition; what it finds does not matter here.
    if (path === '/api/catalogue/lookup' && method === 'POST') return json({ detail: 'The catalogue is not checked here.' }, 503);
    if (path === '/api/records' && method === 'POST') return json({ record_id: 'ffffffffffffffff', version: 0 }, 201);
    if (path === `/api/records/${RECORD}/events` && method === 'POST') {
      if (typeof body.turtle === 'string') version += 1;
      // The backend compares the new version with the marked one; here an edit always changes the description and a
      // metadata step never does, and without a mark the answer is not read.
      return json({ record_id: RECORD, event: 9, version, mark_holds: body.type !== 'edit' }, 201);
    }
    if (path === '/api/nanopub/publish' && method === 'POST') {
      if (answers.publish) return answers.publish();
      return json({ nanopub_url: NEWER, published_to: 'test', variable_identifier: IRI, variable_uri: IRI });
    }
    throw new Error(`Unexpected API request: ${method} ${path}`);
  }));
  return { calls };
}

let unmount: (() => void) | null = null;

afterEach(() => {
  toast.dismiss();
  unmount?.();
  unmount = null;
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(hash: string) {
  localStorage.clear();
  window.location.hash = hash;
  const helper = document.createElement('div');
  helper.id = 'helper';
  helper.innerHTML = '<svg><text></text></svg>';
  document.body.append(helper);
  const container = document.createElement('div');
  document.body.append(container);
  const { mountApp } = await import('../src/app/main');
  const root = mountApp(container);
  unmount = () => {
    root.unmount();
    container.remove();
    helper.remove();
  };
}

test("each status is the network's, and the network's problems are shown apart from the service's", async () => {
  let answer: 'statuses' | 'network down' | 'service down' = 'statuses';
  fakeBackend({
    publications: () => {
      if (answer === 'service down') return json({ detail: 'Could not read the records.' }, 500);
      if (answer === 'network down') {
        return json({
          publications: [entry('unknown')],
          network_problem: { service: 'query', reason: 'unreachable', message: 'The nanopublication network isn’t answering, so this service couldn’t check the current versions.' },
          checked_at: '2026-11-29T10:00:00+00:00',
        });
      }
      return json({
        publications: [
          entry('current'),
          entry('waiting', { record_id: 'cccccccccccccccc', label: 'just published', publications: [{ nanopub_uri: NEWER, published_at: new Date().toISOString(), orcid: null, version: 0 }] }),
          entry('retracted', { record_id: 'dddddddddddddddd', label: 'withdrawn one' }),
        ],
        network_problem: null,
        checked_at: '2026-11-29T10:00:00+00:00',
      });
    },
  });
  await mount('#/publications');

  const rows = () => page.getByRole('row');
  await expect.element(page.getByText('Published', { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText('Waiting for the network')).toBeVisible();
  await expect.element(rows().filter({ hasText: 'withdrawn one' }).getByText('Retracted', { exact: true })).toBeVisible();
  await expect.element(page.getByText('1 earlier version').first()).toBeVisible();
  // A variable that is current, or on its way, gets a new version or a retraction; a retracted one only a copy.
  expect(page.getByRole('button', { name: 'New version' }).all()).toHaveLength(2);
  expect(page.getByRole('button', { name: 'Retract', exact: true }).all()).toHaveLength(2);
  await expect.element(rows().filter({ hasText: 'withdrawn one' }).getByRole('button', { name: 'Copy as new' })).toBeVisible();

  answer = 'network down';
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect.element(page.getByText('From the nanopublication network, not from this service')).toBeVisible();
  await expect.element(page.getByText(/couldn’t check the current versions/)).toBeVisible();
  await expect.element(page.getByText('Status unknown')).toBeVisible();
  expect(page.getByRole('button', { name: 'New version' }).all()).toHaveLength(0);

  answer = 'service down';
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect.element(page.getByText('This service couldn’t load your publications')).toBeVisible();
  await expect.element(page.getByText('Could not read the records.')).toBeVisible();
  // The network's banner is gone: this service could say nothing about the network.
  expect(page.getByText('From the nanopublication network, not from this service').all()).toHaveLength(0);
});

test('a published variable opens from the list as a new version and is published with the version it replaces', async () => {
  const networkTurtle = await applyPreNanopubSettingsToTurtle(DESCRIPTION(IRI), {
    conformsToUri: PREPARATION.conforms_to_uri,
    createdWithLabel: PREPARATION.created_with_label,
    createdAt: new Date('2026-11-28T10:00:00Z'),
    keepVariableUri: IRI,
  });
  const stored = DESCRIPTION('https://w3id.org/iadopt/variable/20261128T100000-07');
  const api = fakeBackend({
    publications: () => json({ publications: [entry('current')], network_problem: null, checked_at: '2026-11-29T10:00:00+00:00' }),
    latest: () => json({
      record_id: RECORD,
      version: 2,
      // Once the workspace has recorded the network's version, that is what the service has stored.
      stored_turtle: api.calls.some((call) => call.path === `/api/records/${RECORD}/events`) ? networkTurtle : stored,
      unchanged: true,
      turtle: networkTurtle,
      head: HEAD,
      status: 'current',
      variable_uri: IRI,
      label: 'dissolved oxygen in water',
      marked_version: 2,
      mark_holds: true,
    }),
  });
  await mount('#/publications');
  await page.getByRole('button', { name: 'New version' }).click();

  // The workspace carries on with the record: the network's version becomes its next version, as metadata.
  await expect.element(page.getByText(/Opened dissolved oxygen in water/)).toBeVisible();
  await expect.poll(() => api.calls.filter((call) => call.path === `/api/records/${RECORD}/events`).map((call) => call.body.type)).toEqual(['metadata']);
  const step = api.calls.find((call) => call.path === `/api/records/${RECORD}/events`);
  expect(step?.body).toMatchObject({ version: 2, turtle: networkTurtle });

  await expect.element(page.getByText('New version of “dissolved oxygen in water”')).toBeVisible();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish a new version' });
  await expect.element(dialog.getByText(/kept: this publishes a new version that replaces/)).toBeVisible();
  // The definition that will be published, and that nothing differs from the version it replaces.
  await expect.element(dialog.getByText('This variable has no definition.')).toBeVisible();
  await expect.element(dialog.getByText('Nothing has changed since the published version')).toBeVisible();
  await expect.element(dialog.getByText('Nanopublication metadata is in place')).toBeVisible();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await userEvent.fill(dialog.getByLabelText('Your ORCID iD'), '0000-0002-1825-0097');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect.element(dialog.getByText(HEAD)).toBeVisible();
  await dialog.getByRole('checkbox', { name: /I checked the components and links/ }).click();
  await dialog.getByRole('button', { name: 'Publish nanopublication' }).click();

  await expect.element(page.getByText('The new version is a public nanopublication')).toBeVisible();
  const [published] = api.calls.filter((call) => call.path === '/api/nanopub/publish');
  expect(published.body).toMatchObject({ record_id: RECORD, replaces: HEAD });
  expect(String(published.body.ttl)).toContain(`<${IRI}>`);
});

async function paste(text: string) {
  await page.getByRole('button', { name: 'Paste Turtle' }).click();
  const dialog = page.getByRole('dialog', { name: 'Paste Turtle' });
  await userEvent.fill(dialog.getByLabelText('Turtle'), text);
  await dialog.getByRole('button', { name: 'Visualize' }).click();
}

const YOURS = {
  nanopub_uri: HEAD,
  status: 'current',
  head: HEAD,
  relation: 'yours',
  record_id: RECORD,
  variable_uri: IRI,
  label: 'dissolved oxygen in water',
  turtle: DESCRIPTION(IRI),
};

test('a publication refused as sent says what to change, not to try again later', async () => {
  const clash = "Two resources in the Turtle would both be published as the variable's #hasMatrix: <a> and <b>. Give one of them another name in the Turtle.";
  const networkTurtle = await applyPreNanopubSettingsToTurtle(DESCRIPTION(IRI), {
    conformsToUri: PREPARATION.conforms_to_uri,
    createdWithLabel: PREPARATION.created_with_label,
    createdAt: new Date('2026-11-28T10:00:00Z'),
    keepVariableUri: IRI,
  });
  fakeBackend({
    publications: () => json({ publications: [entry('current')], network_problem: null, checked_at: '2026-11-29T10:00:00+00:00' }),
    latest: () => json({
      record_id: RECORD,
      version: 2,
      stored_turtle: networkTurtle,
      turtle: networkTurtle,
      head: HEAD,
      status: 'current',
      variable_uri: IRI,
      label: 'dissolved oxygen in water',
      marked_version: 2,
      mark_holds: true,
    }),
    publish: () => json({ detail: clash }, 400),
  });
  await mount('#/publications');
  await page.getByRole('button', { name: 'New version' }).click();
  await expect.element(page.getByText(/Opened dissolved oxygen in water/)).toBeVisible();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish a new version' });
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await userEvent.fill(dialog.getByLabelText('Your ORCID iD'), '0000-0002-1825-0097');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await dialog.getByRole('checkbox', { name: /I checked the components and links/ }).click();
  await dialog.getByRole('button', { name: 'Publish nanopublication' }).click();

  await expect.element(dialog.getByText(clash)).toBeVisible();
  await expect.element(dialog.getByText('Nothing was published. Fix what the message says, then publish again.')).toBeVisible();
  expect(dialog.getByText(/Try again in a moment/).all()).toHaveLength(0);
});

test('Turtle naming one of your published variables becomes its new version as you opened it', async () => {
  const opened = DESCRIPTION(IRI).replace('rdfs:label "water"', 'rdfs:label "sea water"');
  const api = fakeBackend({
    publications: () => json({ publications: [entry('current')], network_problem: null, checked_at: '2026-11-29T10:00:00+00:00' }),
    resolve: () => json(YOURS),
    latest: () => json({
      record_id: RECORD,
      version: 2,
      stored_turtle: DESCRIPTION(IRI),
      turtle: DESCRIPTION(IRI),
      head: HEAD,
      status: 'current',
      variable_uri: IRI,
      label: 'dissolved oxygen in water',
      marked_version: 2,
      mark_holds: true,
    }),
  });
  await mount('#/');
  await paste(opened);

  const ask = page.getByRole('dialog', { name: 'This is one of your published variables' });
  await expect.element(ask.getByText(/starts from the Turtle you opened/)).toBeVisible();
  await ask.getByRole('button', { name: 'Make a new version' }).click();

  // The record carries on, and its next version is the Turtle that was opened, not the one the network holds.
  await expect.element(page.getByText('Your Turtle is the new version. Check it, mark it as best, then publish it.')).toBeVisible();
  await expect.element(page.getByRole('complementary', { name: 'Definition and review' }).getByRole('button', { name: /^sea water/ })).toBeVisible();
  await expect.poll(() => api.calls.filter((call) => call.path === `/api/records/${RECORD}/events`).length).toBe(1);
  expect(api.calls.find((call) => call.path === `/api/records/${RECORD}/events`)?.body).toMatchObject({ version: 2, turtle: opened });
  // No second variable was started.
  expect(api.calls.some((call) => call.path === '/api/records')).toBe(false);
});

test('a copy whose parts are still named after a published variable opens without asking whose it is', async () => {
  const copy = DESCRIPTION('https://w3id.org/iadopt/variable/~~~ARTIFACTCODE~~~')
    .replaceAll('https://www.wikidata.org/entity/Q283', `${IRI}#hasMatrix`);
  const api = fakeBackend({
    publications: () => json({ publications: [entry('current')], network_problem: null, checked_at: '2026-11-29T10:00:00+00:00' }),
    resolve: () => json(YOURS),
  });
  await mount('#/');
  await paste(copy);

  await expect.element(page.getByRole('complementary', { name: 'Definition and review' }).getByRole('button', { name: /^water/ })).toBeVisible();
  expect(api.calls.some((call) => call.path === '/api/publications/resolve')).toBe(false);
});

test('Turtle that writes one of your published variables with a prefix asks too', async () => {
  const base = 'https://w3id.org/iadopt/variable/';
  const prefixed = `@prefix var: <${base}> .\n${DESCRIPTION(IRI)}`
    .replace(`<${IRI}>`, `var:${IRI.slice(base.length)}`)
    .replaceAll('https://www.wikidata.org/entity/Q283', `${IRI}#hasMatrix`);
  const api = fakeBackend({
    publications: () => json({ publications: [entry('current')], network_problem: null, checked_at: '2026-11-29T10:00:00+00:00' }),
    resolve: () => json(YOURS),
  });
  await mount('#/');
  await paste(prefixed);

  await expect.element(page.getByRole('dialog', { name: 'This is one of your published variables' })).toBeVisible();
  expect(api.calls.find((call) => call.path === '/api/publications/resolve')?.body).toEqual({ reference: IRI });
});

test('Turtle naming a variable with a date and time asks when it is yours and opens as before when it is a draft', async () => {
  const published = 'https://w3id.org/iadopt/variable/20260618T141103-50';
  const draft = 'https://w3id.org/iadopt/variable/20261101T090000-01';
  const api = fakeBackend({
    publications: () => json({ publications: [entry('current')], network_problem: null, checked_at: '2026-11-29T10:00:00+00:00' }),
    resolve: (body) => body.reference === published
      ? json({ ...YOURS, variable_uri: published, turtle: DESCRIPTION(published) })
      : json({ detail: { message: 'The nanopublication network doesn’t know this nanopublication.', source: 'nanopub_network', service: 'query', reason: 'not_found' } }, 404),
  });
  await mount('#/');
  // A draft made before variables took their nanopublication's code: the network knows no such variable.
  await paste(DESCRIPTION(draft).replace('rdfs:label "water"', 'rdfs:label "river water"'));
  await expect.element(page.getByRole('complementary', { name: 'Definition and review' }).getByRole('button', { name: /^river water/ })).toBeVisible();
  expect(api.calls.filter((call) => call.path === '/api/records')).toHaveLength(1);

  window.location.hash = '#/';
  await paste(DESCRIPTION(published));
  await expect.element(page.getByRole('dialog', { name: 'This is one of your published variables' })).toBeVisible();
  expect(api.calls.filter((call) => call.path === '/api/publications/resolve').map((call) => call.body)).toEqual([
    { reference: draft },
    { reference: published },
  ]);
});

test('Turtle opened earlier with prefixes of its own does not stop the check', async () => {
  fakeBackend({
    publications: () => json({ publications: [entry('current')], network_problem: null, checked_at: '2026-11-29T10:00:00+00:00' }),
    resolve: () => json(YOURS),
  });
  await mount('#/');
  // The workspace takes on the prefixes of what it opens; this Turtle binds rdf: without its '#'.
  await paste(`@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns> .\n${DESCRIPTION('https://example.org/variables/1')}`);
  await expect.element(page.getByRole('complementary', { name: 'Definition and review' }).getByRole('button', { name: /^water/ })).toBeVisible();
  window.location.hash = '#/';
  await paste(DESCRIPTION(IRI));

  await expect.element(page.getByRole('dialog', { name: 'This is one of your published variables' })).toBeVisible();
});

test('a slow check of a published IRI does not replace what was opened meanwhile', async () => {
  let answer: (response: Response) => void = () => {};
  const api = fakeBackend({
    publications: () => json({ publications: [], network_problem: null, checked_at: '2026-11-29T10:00:00+00:00' }),
    resolve: () => new Promise<Response>((resolve) => { answer = resolve; }),
  });
  await mount('#/');
  await paste(DESCRIPTION(IRI));
  await expect.element(page.getByText('Checking whether this is one of your published variables…')).toBeVisible();

  // Meanwhile other Turtle is opened; it opens at once.
  const other = DESCRIPTION('https://example.org/variables/1').replace('rdfs:label "water"', 'rdfs:label "river water"');
  await paste(other);
  const review = page.getByRole('complementary', { name: 'Definition and review' });
  await expect.element(review.getByRole('button', { name: /^river water/ })).toBeVisible();

  // The first check answers late, as another account's variable, which would open as Turtle of its own: what was
  // opened meanwhile stays, and no record starts for the first Turtle.
  answer(json({ ...YOURS, relation: 'another_account', record_id: null }));
  await expect.poll(() => page.getByText('Checking whether this is one of your published variables…').all().length).toBe(0);
  await new Promise((settled) => setTimeout(settled, 500));
  await expect.element(review.getByRole('button', { name: /^river water/ })).toBeVisible();
  expect(api.calls.filter((call) => call.path === '/api/records').map((call) => call.body.turtle)).toEqual([other]);
});

/**
 * A decomposition that streams `words`, if any, then waits until the test ends it (with a failure) or the page stops
 * it, which closes the stream as a stopped fetch does.
 */
function heldDecomposition(words: string | null = '{"variable"') {
  let end = () => {};
  let signal: AbortSignal | null | undefined;
  const decompose = (given?: AbortSignal | null) => {
    signal = given;
    const line = (event: Record<string, unknown>) => new TextEncoder().encode(`${JSON.stringify(event)}\n`);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (words) controller.enqueue(line({ type: 'raw_delta', delta: words }));
        end = () => {
          controller.enqueue(line({ type: 'error', detail: 'The model is not available.' }));
          controller.close();
        };
        given?.addEventListener('abort', () => controller.error(new DOMException('The decomposition was stopped.', 'AbortError')));
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
  };
  return { decompose, end: () => end(), stopped: () => Boolean(signal?.aborted) };
}

const WAITS = 'Opening waits until the decomposition ends.';

async function startDecomposition() {
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Dissolved oxygen in sea water');
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(page.getByText('Decomposing your definition')).toBeVisible();
}

async function openPublications() {
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Publications', exact: true }).click();
  await expect.element(page.getByRole('heading', { level: 1, name: 'Publications' })).toBeVisible();
}

async function openStartPage() {
  await page.getByRole('link', { name: 'I-ADOPT Variable Description Service, start page' }).click();
  await expect.element(page.getByLabelText('Variable definition')).toBeVisible();
}

const listed = () => json({
  publications: [entry('current'), entry('retracted', { record_id: 'dddddddddddddddd', label: 'withdrawn one' })],
  network_problem: null,
  checked_at: '2026-11-29T10:00:00+00:00',
});

test('New version and Copy as new wait while a decomposition runs, and the page says so', async () => {
  const run = heldDecomposition();
  fakeBackend({ publications: listed, decompose: run.decompose });
  await mount('#/');
  await startDecomposition();
  await openPublications();

  const newVersion = page.getByRole('button', { name: 'New version' });
  const copy = page.getByRole('button', { name: 'Copy as new' });
  await expect.element(newVersion).toBeDisabled();
  await expect.element(copy).toBeDisabled();
  await expect.element(page.getByText(WAITS)).toBeVisible();

  run.end();
  await expect.element(newVersion).toBeEnabled();
  await expect.element(copy).toBeEnabled();
  expect(page.getByText(WAITS).query()).toBeNull();
});

test('Open a published variable waits while a decomposition runs', async () => {
  const run = heldDecomposition();
  fakeBackend({ publications: listed, decompose: run.decompose });
  await mount('#/');
  await startDecomposition();
  await openStartPage();

  const openLink = page.getByRole('button', { name: 'Open a published variable' });
  await expect.element(openLink).toBeDisabled();
  await expect.element(page.getByText(WAITS)).toBeVisible();

  run.end();
  await expect.element(openLink).toBeEnabled();
});

test('Open file, Paste Turtle and the example wait while a decomposition runs', async () => {
  // No words yet, so that emptying the definition shows the example.
  const run = heldDecomposition(null);
  fakeBackend({ publications: listed, decompose: run.decompose });
  await mount('#/');
  await startDecomposition();
  await openStartPage();

  await expect.element(page.getByRole('button', { name: 'Open file' })).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Paste Turtle' })).toBeDisabled();
  await userEvent.clear(page.getByLabelText('Variable definition'));
  const example = page.getByRole('button', { name: 'Open', exact: true });
  await expect.element(example).toBeDisabled();

  run.end();
  await expect.element(page.getByRole('button', { name: 'Paste Turtle' })).toBeEnabled();
  await expect.element(example).toBeEnabled();
});

test('a copy still being read when a decomposition begins is not opened', async () => {
  let answer: (response: Response) => void = () => {};
  const run = heldDecomposition();
  const api = fakeBackend({
    publications: listed,
    resolve: () => new Promise<Response>((resolve) => { answer = resolve; }),
    decompose: run.decompose,
  });
  await mount('#/');
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Dissolved oxygen in sea water');
  await openPublications();
  await page.getByRole('button', { name: 'Copy as new' }).click();
  await expect.poll(() => api.calls.some((call) => call.path === '/api/publications/resolve')).toBe(true);
  // The definition was written before: only the decomposition begins while the copy is read.
  await openStartPage();
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(page.getByText('Decomposing your definition')).toBeVisible();

  answer(json({ ...YOURS, status: 'retracted', head: null }));
  await expect.element(page.getByText('The published variable wasn’t opened')).toBeVisible();
  // The decomposition keeps the workspace and its definition, which an opening copy would have emptied, and no record
  // starts for the copy.
  await new Promise((settled) => setTimeout(settled, 500));
  await expect.element(page.getByText('Decomposing your definition')).toBeVisible();
  await expect.element(page.getByRole('complementary', { name: 'Definition and review' }).getByText('Dissolved oxygen in sea water', { exact: true })).toBeVisible();
  expect(page.getByText('Opened as a copy').query()).toBeNull();
  expect(api.calls.some((call) => call.path === '/api/records')).toBe(false);
});

test('a link still being read in "Open a published variable" when a decomposition begins is not opened', async () => {
  let answer: (response: Response) => void = () => {};
  const run = heldDecomposition();
  const api = fakeBackend({
    publications: listed,
    resolve: () => new Promise<Response>((resolve) => { answer = resolve; }),
    decompose: run.decompose,
  });
  await mount('#/');
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Dissolved oxygen in sea water');
  await page.getByRole('button', { name: 'Open a published variable' }).click();
  const dialog = page.getByRole('dialog', { name: 'Open a published variable' });
  await userEvent.fill(dialog.getByLabelText('Link'), IRI);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => api.calls.some((call) => call.path === '/api/publications/resolve')).toBe(true);
  // The person leaves the waiting dialog, as the browser's Back does, and starts a decomposition in the workspace.
  window.location.hash = '#/workspace';
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(page.getByText('Decomposing your definition')).toBeVisible();

  answer(json({ ...YOURS, status: 'retracted', head: null }));
  await expect.element(page.getByText('The published variable wasn’t opened')).toBeVisible();
  await new Promise((settled) => setTimeout(settled, 500));
  await expect.element(page.getByRole('complementary', { name: 'Definition and review' }).getByText('Dissolved oxygen in sea water', { exact: true })).toBeVisible();
  expect(page.getByText('Opened as a copy').query()).toBeNull();
  expect(api.calls.some((call) => call.path === '/api/records')).toBe(false);
});

test('a published variable still being read when something is typed in the inspector is not opened', async () => {
  let answer: (response: Response) => void = () => {};
  const api = fakeBackend({ publications: listed, latest: () => new Promise<Response>((resolve) => { answer = resolve; }) });
  await mount('#/');
  await paste(DESCRIPTION('https://example.org/variable/1'));
  const review = page.getByRole('complementary', { name: 'Definition and review' });
  await expect.element(review.getByRole('button', { name: /^water/ })).toBeVisible();
  await openPublications();
  await page.getByRole('button', { name: 'New version' }).click();
  await expect.poll(() => api.calls.some((call) => call.path === `/api/publications/${RECORD}/latest`)).toBe(true);
  window.location.hash = '#/workspace';
  await review.getByRole('button', { name: /^water/ }).click();
  const label = page.getByRole('complementary', { name: 'Inspector' }).getByLabelText('Label', { exact: true });
  await userEvent.fill(label, 'lake water');

  answer(json({
    record_id: RECORD, version: 2, stored_turtle: DESCRIPTION(IRI), turtle: DESCRIPTION(IRI), head: HEAD, status: 'current', unchanged: true,
    variable_uri: IRI, label: 'dissolved oxygen in water', marked_version: 2, mark_holds: true,
  }));
  await expect.element(page.getByText('The published variable wasn’t opened')).toBeVisible();
  await expect.element(label).toHaveValue('lake water');
});

test('the start page offers Stop beside "Decomposing…", which ends the run', async () => {
  const run = heldDecomposition();
  fakeBackend({ publications: listed, decompose: run.decompose });
  await mount('#/');
  await startDecomposition();
  await openStartPage();
  // The definition's own Stop, apart from the one in the Turtle card's waiting line.
  const form = page.elementLocator(page.getByLabelText('Variable definition').element().closest('form')!);
  await expect.element(form.getByRole('button', { name: /^Decomposing/ })).toBeDisabled();
  await form.getByRole('button', { name: 'Stop the decomposition' }).click();
  await expect.element(page.getByText('Decomposition stopped')).toBeVisible();
  expect(run.stopped()).toBe(true);
  await expect.element(form.getByRole('button', { name: /^Decompose/ })).toBeEnabled();
});

test('a decomposition stopped from Publications ends in the page at once, without a failure, and the variable then opens', async () => {
  const run = heldDecomposition();
  fakeBackend({
    publications: listed,
    decompose: run.decompose,
    latest: () => json({
      record_id: RECORD,
      version: 2,
      stored_turtle: DESCRIPTION(IRI),
      turtle: DESCRIPTION(IRI),
      head: HEAD,
      status: 'current',
      variable_uri: IRI,
      label: 'dissolved oxygen in water',
      marked_version: 2,
      mark_holds: true,
    }),
  });
  await mount('#/');
  await startDecomposition();
  // The workspace offers Stop beside "Decomposing…".
  const review = page.getByRole('complementary', { name: 'Definition and review' });
  await expect.element(review.getByRole('button', { name: 'Stop the decomposition' })).toBeVisible();
  await openPublications();
  await expect.element(page.getByRole('button', { name: 'New version' })).toBeDisabled();

  await page.getByRole('button', { name: 'Stop the decomposition' }).click();
  await expect.element(page.getByText('Decomposition stopped')).toBeVisible();
  expect(run.stopped()).toBe(true);
  await expect.poll(() => page.getByText(WAITS).query()).toBeNull();
  // Nothing failed: the workspace keeps the definition and shows no failure.
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Workspace', exact: true }).click();
  await expect.element(review.getByText('Dissolved oxygen in sea water', { exact: true })).toBeVisible();
  expect(page.getByText('Decomposition failed').query()).toBeNull();
  await openPublications();

  await page.getByRole('button', { name: 'New version' }).click();
  await expect.element(page.getByText(/Opened dissolved oxygen in water/)).toBeVisible();
  // Nothing of the stopped run comes later to take the variable's place.
  await new Promise((settled) => setTimeout(settled, 500));
  await expect.element(page.getByRole('group', { name: 'I-ADOPT diagram of dissolved oxygen in water' })).toBeVisible();
});

/** The account's one variable, current, opened as a new version from the list, its metadata in place. */
async function newVersionBackend(answers: Partial<Parameters<typeof fakeBackend>[0]> = {}) {
  const published = await applyPreNanopubSettingsToTurtle(DESCRIPTION(IRI), {
    conformsToUri: PREPARATION.conforms_to_uri, createdWithLabel: PREPARATION.created_with_label, keepVariableUri: IRI,
  });
  return fakeBackend({
    publications: () => json({ publications: [entry('current')], network_problem: null, checked_at: '2026-11-29T10:00:00+00:00' }),
    latest: () => json({
      record_id: RECORD, version: 2, stored_turtle: published, turtle: published, head: HEAD, status: 'current', unchanged: true,
      variable_uri: IRI, label: 'dissolved oxygen in water', marked_version: 2, mark_holds: true,
    }),
    ...answers,
  });
}

test('decomposing inside a new version asks first, and keeping it changes nothing', async () => {
  const run = heldDecomposition();
  const api = await newVersionBackend({ decompose: run.decompose });
  await mount('#/publications');
  await page.getByRole('button', { name: 'New version' }).click();
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Dissolved oxygen in sea water');
  await page.getByRole('button', { name: /^Decompose/ }).click();
  const ask = page.getByRole('dialog', { name: 'Decompose as a new variable?' });
  await ask.getByRole('button', { name: 'Keep the new version' }).click();
  await expect.element(page.getByText('New version of “dissolved oxygen in water”')).toBeVisible();
  expect(api.calls.some((call) => call.path === '/api/decompose/stream')).toBe(false);

  await page.getByRole('button', { name: /^Decompose/ }).click();
  await ask.getByRole('button', { name: 'Decompose anyway' }).click();
  await expect.element(page.getByText('Decomposing your definition')).toBeVisible();
});

test('the question about decomposing goes with the new version it was about', async () => {
  await newVersionBackend();
  await mount('#/publications');
  await page.getByRole('button', { name: 'New version' }).click();
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Dissolved oxygen in sea water');
  await page.getByRole('button', { name: /^Decompose/ }).click();
  const ask = page.getByRole('dialog', { name: 'Decompose as a new variable?' });
  await expect.element(ask).toBeVisible();
  // The browser's Back with the question open, then other work opened: it is not asked again.
  window.location.hash = '#/';
  await paste(DESCRIPTION('https://example.org/other'));
  await expect.element(page.getByRole('complementary', { name: 'Definition and review' }).getByRole('button', { name: /^water/ })).toBeVisible();
  expect(ask.query()).toBeNull();
});

test('when the app cannot check whose Turtle it is, it says so and asks', async () => {
  await newVersionBackend({
    // Known to the network, not given by the registry: that is not "nobody's variable".
    resolve: () => json({ detail: { message: 'The registry does not have it yet.', source: 'nanopub_network', service: 'registry', reason: 'not_found' } }, 502),
  });
  await mount('#/');
  await paste(DESCRIPTION(IRI));
  const ask = page.getByRole('dialog', { name: 'Couldn’t check whether this variable is yours' });
  await expect.element(ask.getByText('The registry does not have it yet.')).toBeVisible();
  await ask.getByRole('button', { name: 'Open it as it is' }).click();
  await expect.element(page.getByRole('complementary', { name: 'Definition and review' }).getByRole('button', { name: /^water/ })).toBeVisible();
});

test('publishing your own published variable as a new one offers a new version instead', async () => {
  await newVersionBackend({ resolve: () => json(YOURS) });
  await mount('#/');
  await paste(DESCRIPTION(IRI));
  await page.getByRole('dialog', { name: 'This is one of your published variables' }).getByRole('button', { name: 'Start a new variable' }).click();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish as a nanopublication' });
  await expect.element(dialog.getByText('This is your published variable “dissolved oxygen in water”')).toBeVisible();
  await dialog.getByRole('button', { name: 'Make a new version' }).click();
  await expect.element(page.getByText('New version of “dissolved oxygen in water”')).toBeVisible();
});

test('a press while one is still sending, and an unconfirmed send, are said as they are', async () => {
  const link = `https://w3id.org/np/RA${'u'.repeat(43)}`;
  const answers = [
    () => json({ detail: { message: 'This is still being sent from an earlier try.', reason: 'in_progress' } }, 409),
    () => json({ detail: { message: `Nobody knows whether it arrived. Open ${link} in a few minutes.`, source: 'nanopub_network', service: 'registry', reason: 'unconfirmed' } }, 502),
  ];
  await newVersionBackend({ publish: () => answers.shift()!() });
  await mount('#/publications');
  await page.getByRole('button', { name: 'New version' }).click();
  await expect.element(page.getByText(/Opened dissolved oxygen in water/)).toBeVisible();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Publish a new version' });
  const send = async (orcid?: string) => {
    await dialog.getByRole('button', { name: 'Continue' }).click();
    if (orcid) await userEvent.fill(dialog.getByLabelText('Your ORCID iD'), orcid);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('checkbox', { name: /I checked the components and links/ }).click();
    await dialog.getByRole('button', { name: 'Publish nanopublication' }).click();
  };

  await send('0000-0002-1825-0097');
  await expect.element(dialog.getByText('Still being sent')).toBeVisible();
  await send();
  await expect.element(dialog.getByRole('link', { name: link })).toHaveAttribute('href', link);
  await expect.element(dialog.getByText(/If the link opens, the variable is published/)).toBeVisible();
});
