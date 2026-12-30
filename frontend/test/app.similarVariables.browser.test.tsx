import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from 'sonner';
import extract from '../src/lib/extract.js';

vi.mock('../src/lib/extract.js', { spy: true });

/*
 * The Similar variables tab (issue 7): the same definition says the variable is already in the I-ADOPT catalogue;
 * otherwise up to three similar ones are listed for the person to judge, or the closest as an example when none is
 * similar, never with a score. The check runs beside every decomposition and never holds it up; the workspace says
 * only that the definition is already published. No request reaches a real API.
 */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const KEPT = 'iadopt-workspace-kept-drafts';
const DRAFT = 'iadopt-workspace-draft';
/** The names of the drafts kept on this device, newest first. */
const kept = () => (JSON.parse(localStorage.getItem(KEPT) ?? '[]') as Array<{ name: string }>).map((draft) => draft.name);
/** The record the saved draft carries on with. */
const savedRecord = () => (JSON.parse(localStorage.getItem(DRAFT) ?? 'null') as { record?: { id?: string } | null } | null)?.record?.id ?? null;

/** A published variable as the network holds it, for a listed entry's diagram and for opening it. */
const description = (n: number, label: string) => `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<https://w3id.org/iadopt/variable/${n}> a iop:Variable ;
    rdfs:label "${label}" ;
    iop:hasProperty <http://qudt.org/vocab/quantitykind/Temperature> ;
    iop:hasObjectOfInterest <https://www.wikidata.org/entity/Q184004> .
<http://qudt.org/vocab/quantitykind/Temperature> a iop:Property ; rdfs:label "temperature" .
<https://www.wikidata.org/entity/Q184004> a iop:Entity ; rdfs:label "sea water" .
`;
const user = { id: 1, username: 'reader', display_name: 'Local reader', roles: ['user'] };
const CATALOGUE = { variables: 15, listed_at: '2026-12-01T12:00:00+00:00', unread: 0, query: 'https://w3id.org/np/RAquery' };

/** The label of each listed variable, by its nanopublication, as the network gives it. */
const published = new Map<string, { n: number; label: string }>();

function entry(n: number, label: string, similarity = 0.9) {
  const uri = `https://w3id.org/np/RA${String(n).padStart(43, 'x')}`;
  published.set(uri, { n, label });
  return {
    nanopub_uri: uri,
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
/** The nanopublications the page read, in order. */
let resolved: string[] = [];
/** The listed variables that cannot be read, each with the answer to reading it. */
let unread = new Map<string, () => Response>();
/** The listed variable that is the account's own, and the answer for its latest version. */
let yours: string | null = null;
let latest: (() => Promise<Response>) | null = null;
/** The answer to a decomposition, when it is not to fail at once. */
let decomposition: (() => Promise<Response>) | null = null;
/** Turtle whose drawing waits until the test lets it go, and whether a drawing of it waits now. */
let heldTurtle: string | null = null;
let heldDrawing: Promise<void> = Promise.resolve();
let drawingHeld = false;
/** The types of the record steps sent, in order. */
let recordSteps: string[] = [];

beforeEach(async () => {
  heldTurtle = null;
  drawingHeld = false;
  recordSteps = [];
  const { default: draw } = await vi.importActual<typeof import('../src/lib/extract.js')>('../src/lib/extract.js');
  vi.mocked(extract).mockImplementation(async (content: string) => {
    if (content === heldTurtle) {
      drawingHeld = true;
      await heldDrawing;
    }
    return draw(content);
  });
  localStorage.clear();
  sessionStorage.clear();
  signedIn = true;
  lookups = [];
  answers = [];
  decompositions = 0;
  resolved = [];
  unread = new Map();
  yours = null;
  latest = null;
  decomposition = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return signedIn ? json({ user, auth_enabled: true }) : json({ detail: 'Authentication required.' }, 401);
    if (path === '/api/auth/me/orcids') return json({ orcids: [] });
    if (path === '/api/events') return json({ status: 'ok' });
    if (path === '/api/model-options') return json({ default_model_provider: 'psnc', providers: { psnc: { label: 'PSNC', default_model_name: 'm', model_names: ['m'] } } });
    if (path === '/api/nanopub/preparation-options') return json({ conforms_to_uri: 'https://w3id.org/iadopt/ont/Variable', created_with_label: 'x' });
    if (path === '/api/decompose/stream') {
      decompositions += 1;
      if (decomposition) return decomposition();
      return json({ detail: 'The model is not available.' }, 502);
    }
    if (path === '/api/catalogue/lookup') {
      lookups.push(JSON.parse(String(options.body)).definition);
      const next = answers.shift();
      if (!next) throw new Error('No answer was prepared for this catalogue lookup.');
      return next();
    }
    if (path === '/api/publications') return json({ publications: [], network_problem: null, checked_at: '2026-12-12T10:00:00+00:00' });
    if (path === '/api/publications/resolve') {
      const reference = JSON.parse(String(options.body)).reference as string;
      resolved.push(reference);
      const failure = unread.get(reference);
      if (failure) return failure();
      const { n, label } = published.get(reference) ?? { n: 0, label: 'unknown' };
      return json({
        nanopub_uri: reference, status: 'current', head: reference,
        relation: reference === yours ? 'yours' : 'another_account', record_id: reference === yours ? 'bbbbbbbbbbbbbbbb' : null,
        variable_uri: `https://w3id.org/iadopt/variable/${n}`, label, turtle: description(n, label),
      });
    }
    if (path === '/api/publications/bbbbbbbbbbbbbbbb/latest' && latest) return latest();
    if (path === '/api/auth/logout') {
      signedIn = false;
      return json({ status: 'ok', end_session_url: null });
    }
    if (path === '/api/records' && options.method === 'POST') return json({ record_id: 'aaaaaaaaaaaaaaaa', version: 0 }, 201);
    if (path.startsWith('/api/records/')) {
      if (options.method === 'POST') recordSteps.push(JSON.parse(String(options.body)).type);
      return json({ version: 1 });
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

test('each listed variable has its diagram, folded until it is opened, as the network holds it now', async () => {
  const listedNow = [entry(1, 'Sea water temperature'), entry(2, 'Sea surface temperature')];
  answers.push(found({ nearest: listedNow, similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  const first = tab().getByRole('listitem').first();
  await expect.element(first.getByRole('button', { name: 'Open in workspace' })).toBeEnabled();
  const diagram = first.getByRole('img', { name: 'I-ADOPT diagram of Sea water temperature' });
  expect(diagram.query()).toBeNull();
  await first.getByText('Diagram', { exact: true }).click();
  await expect.element(diagram).toBeVisible();
  // A preview, so its labels lead nowhere.
  expect(diagram.element().querySelectorAll('a')).toHaveLength(0);
  // Read once each (strict mode reads them twice in development).
  expect([...new Set(resolved)]).toEqual(listedNow.map((listed) => listed.nanopub_uri));
});

test('a listed variable that cannot be read says why it does not open', async () => {
  const listedNow = ['Sea water temperature', 'Sea surface temperature', 'Deep sea temperature', 'Sea ice temperature'].map((label, index) => entry(index + 1, label));
  unread.set(listedNow[0].nanopub_uri, () => json({ detail: 'The network does not have this variable.' }, 502));
  // The page a proxy answers with while the service restarts, and a dropped connection.
  unread.set(listedNow[1].nanopub_uri, () => new Response('<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n</html>', { status: 502 }));
  unread.set(listedNow[2].nanopub_uri, () => { throw new TypeError('Failed to fetch'); });
  answers.push(found({ nearest: listedNow, similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  const row = (index: number) => tab().getByRole('listitem').nth(index);
  await expect.element(row(3).getByRole('button', { name: 'Open in workspace' })).toBeEnabled();
  // Beside the button, not only in the folded diagram.
  const reasons = ['The network does not have this variable.', 'Could not open the link.', 'Could not reach the service. Check the connection and try again.'];
  for (const [index, reason] of reasons.entries()) {
    await expect.element(row(index).getByText(reason).last()).toBeVisible();
    await expect.element(row(index).getByRole('button', { name: 'Open in workspace' })).toBeDisabled();
    expect(row(3).getByText(reason).query()).toBeNull();
  }
});

/** The drafts kept on this device, as Publications lists them. */
const keptList = () => page.getByRole('list', { name: 'Kept drafts' });
/** The workspace's definition, as it shows once a draft is opened there. */
const definitionShown = (text: string) => page.getByRole('region', { name: 'Text for the next decomposition', exact: true }).getByText(text, { exact: true });

async function openPublications() {
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Publications', exact: true }).click();
  await expect.element(page.getByRole('heading', { level: 1, name: 'Publications' })).toBeVisible();
}

/** Open the `index`th listed variable in the workspace and wait until it is drawn there. */
async function openListed(index: number, name: string) {
  // The notice of an earlier opening sits at the foot of the narrow page, over the lowest button.
  toast.dismiss();
  await tab().getByRole('listitem').nth(index).getByRole('button', { name: 'Open in workspace' }).click();
  await page.getByRole('dialog', { name: `Open “${name}” in the workspace?` }).getByRole('button', { name: 'Open in workspace' }).click();
  await expect.element(page.getByRole('group', { name: `I-ADOPT diagram of ${name}` })).toBeVisible();
}

/** Ask to open the `index`th listed variable while drawing it waits; resolves once the drawing waits. */
async function openListedHeld(index: number) {
  toast.dismiss();
  const listedEntry = tab().getByRole('listitem').nth(index);
  const button = listedEntry.getByRole('button', { name: 'Open in workspace' });
  // Its own diagram on the tab is drawn first.
  await expect.element(button).toBeEnabled();
  const name = listedEntry.getByRole('link').element().textContent?.trim() ?? '';
  const { n } = [...published.values()].find((variable) => variable.label === name) ?? { n: 0 };
  let release = () => {};
  heldDrawing = new Promise<void>((resolve) => { release = resolve; });
  heldTurtle = description(n, name);
  await button.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Open in workspace' }).click();
  await expect.poll(() => drawingHeld).toBe(true);
  return () => {
    heldTurtle = null;
    release();
  };
}

/**
 * The service's answer for the latest version of the account's own listed variable, sent once the test lets it go;
 * `stored` is the version this service stored, when the network's differs from it.
 */
function holdLatest(mine: ReturnType<typeof entry>, stored?: string) {
  let asked = false;
  let send = () => {};
  const n = published.get(mine.nanopub_uri)?.n ?? 0;
  latest = () => new Promise<Response>((resolve) => {
    asked = true;
    send = () => resolve(json({
      record_id: 'bbbbbbbbbbbbbbbb', version: 1, stored_turtle: stored ?? description(n, mine.label), turtle: description(n, mine.label),
      head: mine.nanopub_uri, status: 'current', variable_uri: mine.variable_uri, label: mine.label, marked_version: 1, mark_holds: true,
    }));
  });
  return { asked: () => asked, release: () => send() };
}

/** Open a published variable from its link, as the start page offers. */
async function openLink(reference: string) {
  await page.getByRole('button', { name: 'Open a published variable' }).click();
  const dialog = page.getByRole('dialog', { name: 'Open a published variable' });
  await userEvent.fill(dialog.getByLabelText('Link'), reference);
  await dialog.getByRole('button', { name: 'Open', exact: true }).click();
}

async function signOutAndClear() {
  await page.getByRole('button', { name: /^Account menu for/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out and clear this browser' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Sign out and clear' }).click();
  await expect.element(page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
}

test('a listed variable opens in the workspace after asking, as a copy, and the draft it replaces is kept under Publications', async () => {
  answers.push(found({ nearest: [entry(1, 'Sea water temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await tab().getByRole('button', { name: 'Open in workspace' }).click();
  const dialog = page.getByRole('dialog', { name: 'Open “Sea water temperature” in the workspace?' });
  await expect.element(dialog.getByText(/opens as a copy: publishing it makes a new variable. It takes the place of your work, which is kept on this device, under Publications\./)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(localStorage.getItem(KEPT)).toBeNull();
  await expect.element(tab()).toBeVisible();

  await openListed(0, 'Sea water temperature');
  await expect.element(page.getByText('Opened as a copy')).toBeVisible();
  await expect.element(page.getByText(/Your draft is kept under Publications\.$/)).toBeVisible();
  expect(kept()).toEqual(['Temperature of the sea']);

  await openPublications();
  await keptList().getByRole('button', { name: 'Open “Temperature of the sea” in the workspace' }).click();
  await expect.element(definitionShown('Temperature of the sea')).toBeVisible();
  // The variable it replaced was left as it opened: it is still on the tab, and nothing of it is kept.
  expect(kept()).toEqual([]);
});

test('each piece of work an opening replaces is kept, newest first, and a variable opened and left unchanged is not', async () => {
  const listedNow = [entry(1, 'Sea water temperature'), entry(2, 'Sea surface temperature'), entry(3, 'Sea ice temperature')];
  answers.push(found({ nearest: listedNow, similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await openListed(0, 'Sea water temperature');
  // The tab still lists what the draft's definition found.
  await openSimilar();
  expect(tab().getByText('The definition changed since this check.').query()).toBeNull();
  await tab().getByRole('listitem').nth(1).getByRole('button', { name: 'Open in workspace' }).click();
  expect(page.getByRole('dialog').getByText(/kept on this device/).query()).toBeNull();
  await page.getByRole('dialog').getByRole('button', { name: 'Open in workspace' }).click();
  await expect.element(page.getByRole('group', { name: 'I-ADOPT diagram of Sea surface temperature' })).toBeVisible();
  expect(kept()).toEqual(['Temperature of the sea']);

  // Starting changes from the opened variable makes it the person's work.
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Temperature of the sea surface');
  await openSimilar();
  await openListed(2, 'Sea ice temperature');
  expect(kept()).toEqual(['Temperature of the sea surface', 'Temperature of the sea']);
  await openPublications();
  await expect.element(keptList().getByText('“Temperature of the sea surface”')).toBeVisible();
  expect(keptList().getByRole('listitem').all().map((item) => item.getByText(/^“/).element().textContent)).toEqual(['“Temperature of the sea surface”', '“Temperature of the sea”']);
});

test('opening a kept draft keeps the work shown in its place, and a discarded draft can be taken back', async () => {
  answers.push(found({ nearest: [entry(1, 'Sea water temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await openListed(0, 'Sea water temperature');
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Temperature of the sea surface');

  await openPublications();
  await keptList().getByRole('button', { name: 'Open “Temperature of the sea” in the workspace' }).click();
  await expect.element(definitionShown('Temperature of the sea')).toBeVisible();
  await expect.element(page.getByText('The work it replaced is kept under Publications.')).toBeVisible();
  expect(kept()).toEqual(['Temperature of the sea surface']);

  toast.dismiss();
  await openPublications();
  await keptList().getByRole('button', { name: 'Discard “Temperature of the sea surface”' }).click();
  await expect.element(keptList()).not.toBeInTheDocument();
  // An empty list stays stored: the other tabs take only its removal for a clear.
  expect(localStorage.getItem(KEPT)).toBe('[]');
  // Its notice keeps the Undo until it is closed, past the few seconds other notices stay.
  await userEvent.hover(page.getByRole('banner'));
  await new Promise((resolve) => setTimeout(resolve, 4500));
  await page.getByRole('button', { name: 'Undo' }).click();
  expect(kept()).toEqual(['Temperature of the sea surface']);
  await expect.element(keptList().getByText('“Temperature of the sea surface”')).toBeVisible();
});

test('the kept drafts are one list in the browser: a tab follows what other tabs keep, and their clear, which no Undo here takes back', async () => {
  answers.push(found({ nearest: [entry(1, 'Sea water temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await openListed(0, 'Sea water temperature');
  await openPublications();
  /** Another tab changed the stored list, or removed it with a clear: the browser tells this tab. */
  const elsewhere = (value: string | null) => {
    if (value === null) localStorage.removeItem(KEPT);
    else localStorage.setItem(KEPT, value);
    window.dispatchEvent(new StorageEvent('storage', { key: KEPT, newValue: value, storageArea: localStorage }));
  };
  const other = { id: 'other-tab', name: 'Work of another tab', draft: { definition: 'Work of another tab' } };
  elsewhere(JSON.stringify([other, ...JSON.parse(localStorage.getItem(KEPT) ?? '[]')]));
  await expect.element(keptList().getByText('“Work of another tab”')).toBeVisible();

  // A draft discarded here comes back with Undo, though another tab let the last one go meanwhile.
  toast.dismiss();
  await keptList().getByRole('button', { name: 'Discard “Work of another tab”' }).click();
  elsewhere('[]');
  await expect.element(keptList()).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.element(keptList().getByText('“Work of another tab”')).toBeVisible();

  // Not after another tab cleared the browser: the list stays empty, and the work shown stays.
  toast.dismiss();
  await expect.element(page.getByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  await keptList().getByRole('button', { name: 'Discard “Work of another tab”' }).click();
  elsewhere(null);
  await page.getByRole('button', { name: 'Undo' }).click();
  expect(localStorage.getItem(KEPT)).toBeNull();
  await expect.element(keptList()).not.toBeInTheDocument();
  window.location.hash = '#/workspace';
  await expect.element(page.getByRole('group', { name: 'I-ADOPT diagram of Sea water temperature' })).toBeVisible();
});

test('the draft an opening replaces is kept the moment it is replaced, before the variable is drawn', async () => {
  answers.push(found({ nearest: [entry(1, 'Sea water temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  const release = await openListedHeld(0);
  // A reload while the diagram is drawn finds it among the kept drafts.
  expect(kept()).toEqual(['Temperature of the sea']);
  release();
  await expect.element(page.getByRole('group', { name: 'I-ADOPT diagram of Sea water temperature' })).toBeVisible();
  expect(kept()).toEqual(['Temperature of the sea']);
});

test('a draft restored while an opened variable is drawn carries on with its record, and is not kept again', async () => {
  answers.push(found({ nearest: [entry(1, 'Sea water temperature'), entry(2, 'Sea surface temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await openListed(0, 'Sea water temperature');
  // Changed, the opened variable is the person's work, recorded since it was drawn.
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Temperature of the sea surface');
  await expect.poll(savedRecord).toBe('aaaaaaaaaaaaaaaa');
  await openSimilar();
  const release = await openListedHeld(1);
  await openPublications();
  await keptList().getByRole('button', { name: 'Open “Temperature of the sea surface” in the workspace' }).click();
  await expect.element(definitionShown('Temperature of the sea surface')).toBeVisible();
  release();
  // Longer than the draft's save waits.
  await new Promise((resolve) => setTimeout(resolve, 900));
  expect(savedRecord()).toBe('aaaaaaaaaaaaaaaa');
  // The variable it was opened over was left as it opened, so nothing of it is kept, and its opening says nothing.
  expect(kept()).toEqual(['Temperature of the sea']);
  expect(page.getByText('Opened as a copy').query()).toBeNull();
});

test('a draft opened while the account\'s own variable is drawn carries on with its record, and that opening records nothing', async () => {
  const mine = entry(2, 'Sea surface temperature');
  yours = mine.nanopub_uri;
  answers.push(found({ nearest: [entry(1, 'Sea water temperature'), mine], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await openListed(0, 'Sea water temperature');
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Temperature of the sea surface');
  await expect.poll(savedRecord).toBe('aaaaaaaaaaaaaaaa');
  // The network's version differs from the one this service stored: an opening would record it as a step.
  const read = holdLatest(mine, description(2, 'Sea surface temperature, as stored'));
  await openSimilar();
  toast.dismiss();
  await tab().getByRole('listitem').nth(1).getByRole('button', { name: 'Open in workspace' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Open in workspace' }).click();
  await expect.poll(read.asked).toBe(true);
  let draw = () => {};
  heldDrawing = new Promise<void>((resolve) => { draw = resolve; });
  heldTurtle = description(2, 'Sea surface temperature');
  read.release();
  await expect.poll(() => drawingHeld).toBe(true);
  await openPublications();
  await keptList().getByRole('button', { name: 'Open “Temperature of the sea surface” in the workspace' }).click();
  await expect.element(definitionShown('Temperature of the sea surface')).toBeVisible();
  heldTurtle = null;
  draw();
  // Longer than the draft's save waits.
  await new Promise((resolve) => setTimeout(resolve, 900));
  expect(savedRecord()).toBe('aaaaaaaaaaaaaaaa');
  expect(recordSteps).not.toContain('metadata');
  expect(page.getByText('Opened Sea surface temperature').query()).toBeNull();
});

test('a clear while an opened variable is drawn leaves nothing of the draft it replaced', async () => {
  answers.push(found({ nearest: [entry(1, 'Sea water temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  const release = await openListedHeld(0);
  await signOutAndClear();
  release();
  await new Promise((resolve) => setTimeout(resolve, 900));
  expect(localStorage.getItem(KEPT)).toBeNull();
  expect(localStorage.getItem(DRAFT)).toBeNull();
  await expect.element(page.getByText('Your workspace is empty')).toBeVisible();
});

test('the dialog waits while the account\'s own variable is read, then it opens as a new version, keeping the draft', async () => {
  const mine = entry(1, 'Sea water temperature');
  yours = mine.nanopub_uri;
  const read = holdLatest(mine);
  answers.push(found({ nearest: [mine], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await tab().getByRole('button', { name: 'Open in workspace' }).click();
  const dialog = page.getByRole('dialog', { name: 'Open “Sea water temperature” in the workspace?' });
  await expect.element(dialog.getByText(/opens as a new version of your variable/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Open in workspace' }).click();
  await expect.poll(read.asked).toBe(true);
  // Nothing else starts meanwhile, another opening included.
  await expect.element(dialog.getByRole('button', { name: 'Open in workspace' })).toBeDisabled();
  await expect.element(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  // Once read, the variable takes the draft's place, which is kept before the variable is drawn.
  let draw = () => {};
  heldDrawing = new Promise<void>((resolve) => { draw = resolve; });
  heldTurtle = description(1, 'Sea water temperature');
  read.release();
  await expect.poll(() => drawingHeld).toBe(true);
  expect(kept()).toEqual(['Temperature of the sea']);
  heldTurtle = null;
  draw();
  await expect.element(page.getByRole('group', { name: 'I-ADOPT diagram of Sea water temperature' })).toBeVisible();
  await expect.element(page.getByText('Opened Sea water temperature')).toBeVisible();
  await expect.element(page.getByText(/Your draft is kept under Publications\.$/)).toBeVisible();
  expect(kept()).toEqual(['Temperature of the sea']);
});

test('the account\'s own variable still being read when the browser is cleared is not opened, and nothing is saved', async () => {
  const mine = entry(1, 'Sea water temperature');
  yours = mine.nanopub_uri;
  const read = holdLatest(mine);
  await mountApp('#/');
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Temperature of the sea');
  await openLink(mine.nanopub_uri);
  await expect.poll(read.asked).toBe(true);
  await signOutAndClear();
  read.release();
  await expect.element(page.getByText('The published variable wasn’t opened')).toBeVisible();
  // Longer than the draft's save waits: nothing opened after the clear, so nothing is saved either.
  await new Promise((resolve) => setTimeout(resolve, 900));
  expect(localStorage.getItem(DRAFT)).toBeNull();
});

test('a decomposition begun while the account\'s own variable is read keeps the workspace for its result', async () => {
  const mine = entry(1, 'Sea water temperature');
  yours = mine.nanopub_uri;
  const read = holdLatest(mine);
  answers.push(found({}));
  await mountApp('#/');
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Temperature of the sea');
  await openLink(mine.nanopub_uri);
  await expect.poll(read.asked).toBe(true);
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(page.getByText('Decomposition failed')).toBeVisible();
  read.release();
  await expect.element(page.getByText('The published variable wasn’t opened')).toBeVisible();
  expect(page.getByRole('group', { name: 'I-ADOPT diagram of Sea water temperature' }).query()).toBeNull();
});

test('a "Looks right" makes an opened variable the person\'s work, which the next opening keeps', async () => {
  answers.push(found({ nearest: [entry(1, 'Sea water temperature'), entry(2, 'Sea surface temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await openListed(0, 'Sea water temperature');
  // The opening's notice sits at the foot of the narrow page, over the inspector's buttons.
  toast.dismiss();
  await page.getByRole('button', { name: 'Property: temperature' }).click();
  await page.getByRole('button', { name: 'Looks right' }).click();
  await openSimilar();
  await openListed(1, 'Sea surface temperature');
  expect(kept()).toEqual(['Sea water temperature', 'Temperature of the sea']);
});

test('a "Mark as best" makes an opened variable the person\'s work, which the next opening keeps', async () => {
  answers.push(found({ nearest: [entry(1, 'Sea water temperature'), entry(2, 'Sea surface temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await openListed(0, 'Sea water temperature');
  toast.dismiss();
  await page.getByRole('button', { name: 'Mark as best' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Mark as best' }).click();
  await expect.element(page.getByText(/^Version \d+ is marked as best$/)).toBeVisible();
  await openSimilar();
  await openListed(1, 'Sea surface temperature');
  expect(kept()).toEqual(['Sea water temperature', 'Temperature of the sea']);
});

test('signed out, Publications lists no kept drafts, which stay on the device', async () => {
  localStorage.setItem(KEPT, JSON.stringify([{ id: 'a', name: 'Kept work', draft: { definition: 'Kept work' } }]));
  signedIn = false;
  await mountApp('#/publications');
  await expect.element(page.getByText('Sign in to see your publications')).toBeVisible();
  expect(keptList().query()).toBeNull();
  expect(kept()).toEqual(['Kept work']);
});

test('drafts the browser refuses to store stay kept in the tab', async () => {
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key === KEPT) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  answers.push(found({ nearest: [entry(1, 'Sea water temperature'), entry(2, 'Sea surface temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await openListed(0, 'Sea water temperature');
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Temperature of the sea surface');
  await openSimilar();
  await openListed(1, 'Sea surface temperature');
  await openPublications();
  await expect.element(keptList().getByText('“Temperature of the sea surface”')).toBeVisible();
  await expect.element(keptList().getByText('“Temperature of the sea”')).toBeVisible();
  expect(localStorage.getItem(KEPT)).toBeNull();
});

test('a stored entry that is no kept draft is left out, and the workspace still opens', async () => {
  localStorage.setItem(DRAFT, JSON.stringify({ definition: 'Temperature of the sea', savedAt: '2026-12-12T10:00:00.000Z' }));
  localStorage.setItem(KEPT, JSON.stringify([null, 'text', { id: 'b', name: 'No draft' }, { id: 'a', name: 'Kept work', draft: { definition: 'Kept work' } }]));
  await mountApp('#/workspace');
  await expect.element(definitionShown('Temperature of the sea')).toBeVisible();
  await openPublications();
  await expect.element(keptList().getByText('“Kept work”')).toBeVisible();
  expect(keptList().getByRole('listitem').all()).toHaveLength(1);
});

test('an opening that fails keeps nothing', async () => {
  const mine = entry(1, 'Sea water temperature');
  yours = mine.nanopub_uri;
  latest = async () => json({ detail: 'The network did not answer.' }, 502);
  answers.push(found({ nearest: [mine], similar: true }));
  await decompose('Temperature of the sea');
  await openSimilar();
  await tab().getByRole('button', { name: 'Open in workspace' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Open in workspace' }).click();
  await expect.element(page.getByText('The network did not answer.')).toBeVisible();
  expect(localStorage.getItem(KEPT)).toBeNull();
});

test('opening from an empty workspace keeps nothing', async () => {
  answers.push(found({ nearest: [entry(1, 'Sea water temperature')], similar: true }));
  await decompose('Temperature of the sea');
  await page.getByRole('region', { name: 'Text for the next decomposition', exact: true }).getByRole('button', { name: 'Edit' }).click();
  await userEvent.clear(page.getByRole('textbox', { name: 'Text for the next decomposition' }));
  await openSimilar();
  await openListed(0, 'Sea water temperature');
  expect(localStorage.getItem(KEPT)).toBeNull();
  // Nor does its notice say that a draft is kept.
  await expect.element(page.getByText('Opened as a copy')).toBeVisible();
  expect(page.getByText(/Your draft is kept/).query()).toBeNull();
});

test('a variable or a kept draft opens only once the decomposition has ended, whose result would take its place', async () => {
  let finish = () => {};
  decomposition = () => new Promise<Response>((resolve) => {
    finish = () => resolve(json({ detail: 'The model is not available.' }, 502));
  });
  answers.push(found({ nearest: [entry(1, 'Sea water temperature')], similar: true }));
  localStorage.setItem(KEPT, JSON.stringify([{ id: 'a', name: 'Kept work', draft: { definition: 'Kept work' } }]));
  await mountApp('#/');
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Temperature of the sea');
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await openSimilar();
  await expect.element(tab().getByRole('link', { name: 'Sea water temperature' })).toBeVisible();
  const open = tab().getByRole('button', { name: 'Open in workspace' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await expect.element(open).toBeDisabled();
  await expect.element(tab().getByText('Opening waits until the decomposition ends.')).toBeVisible();
  await openPublications();
  const openKept = keptList().getByRole('button', { name: 'Open “Kept work” in the workspace' });
  await expect.element(openKept).toBeDisabled();
  finish();
  await expect.element(openKept).toBeEnabled();
  await openSimilar();
  await expect.element(open).toBeEnabled();
});

test('a draft a shared link replaced is restored only once the decomposition has ended, and its notice stays meanwhile', async () => {
  let finish = () => {};
  decomposition = () => new Promise<Response>((resolve) => {
    finish = () => resolve(json({ detail: 'The model is not available.' }, 502));
  });
  answers.push(found({}));
  localStorage.setItem('iadopt-workspace-draft', JSON.stringify({ definition: 'Earlier work in this browser', rawOutput: '', validationErrors: null, schemaValid: null, turtle: '', checks: {}, run: null, savedAt: '' }));
  const url = new URL(window.location.href);
  url.searchParams.set('ttl', description(1, 'Sea water temperature'));
  window.history.replaceState(window.history.state, '', url.href);
  await mountApp('#/');
  const restore = page.getByRole('button', { name: 'Restore draft' });
  await expect.element(restore).toBeVisible();
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Temperature of the sea');
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(page.getByText('Decomposing your definition')).toBeVisible();
  await restore.click();
  await expect.element(page.getByText('Restoring waits until the decomposition ends')).toBeVisible();
  await expect.element(restore).toBeVisible();
  expect(page.getByText('Earlier work in this browser').query()).toBeNull();
  finish();
  await expect.element(page.getByText('Decomposition failed')).toBeVisible();
  await restore.click();
  await expect.element(page.getByText('Earlier work in this browser').first()).toBeVisible();
});

test('Stop goes once the decomposition\'s result has come, while its diagram is still drawn', async () => {
  const ttl = description(3, 'Dissolved oxygen');
  const result = { ttl, raw_llm_output: '{}', validation_errors: [], schema_valid: true, record_id: 'aaaaaaaaaaaaaaaa' };
  decomposition = async () => new Response(`${JSON.stringify({ type: 'final', data: result })}\n`, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
  let draw = () => {};
  heldDrawing = new Promise<void>((resolve) => { draw = resolve; });
  heldTurtle = ttl;
  answers.push(found({}));
  await mountApp('#/');
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Dissolved oxygen in water');
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.poll(() => drawingHeld).toBe(true);
  await expect.element(page.getByRole('button', { name: /^Decomposing/ }).first()).toBeVisible();
  expect(page.getByRole('button', { name: 'Stop the decomposition' }).query()).toBeNull();
  heldTurtle = null;
  draw();
  await expect.element(page.getByRole('group', { name: 'I-ADOPT diagram of Dissolved oxygen' })).toBeVisible();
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
  await page.getByRole('region', { name: 'Text for the next decomposition', exact: true }).getByRole('button', { name: 'Edit', exact: true }).click();
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Temperature of fresh water');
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
  await page.getByRole('region', { name: 'Text for the next decomposition', exact: true }).getByRole('button', { name: /^Decompose/ }).click();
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

/** A saved draft holding only a definition, as another tab of this browser leaves it. */
const draftOf = (definition: string, tab: string, record?: string) => JSON.stringify({
  definition, rawOutput: '', validationErrors: null, schemaValid: null, turtle: '', checks: {}, run: null, savedAt: new Date().toISOString(), tab,
  // Another account's, so that nothing is recorded for it here.
  record: record ? { id: record, ownerId: 999, version: 0, turtle: '', markedVersion: null, markHolds: false } : null,
});
const savedDefinition = () => (JSON.parse(localStorage.getItem(DRAFT) ?? 'null') as { definition?: string } | null)?.definition ?? null;
/** Past the delay after which a change is saved. */
const saveDelay = () => new Promise((resolve) => setTimeout(resolve, 900));

test('a tab left open never puts its old work, or its empty workspace, over another tab’s draft', async () => {
  localStorage.setItem(DRAFT, draftOf('Old work', 'b'));
  await mountApp('#/workspace');
  await expect.element(definitionShown('Old work')).toBeVisible();
  await saveDelay();
  localStorage.setItem(DRAFT, draftOf('Newer work of another tab', 'a'));
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  await saveDelay();
  expect(savedDefinition()).toBe('Newer work of another tab');
  expect(kept()).toEqual([]);

  unmount?.();
  localStorage.removeItem(DRAFT);
  await mountApp('#/');
  localStorage.setItem(DRAFT, draftOf('Newer work of another tab', 'a'));
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  await saveDelay();
  expect(savedDefinition()).toBe('Newer work of another tab');
});

test('what a tab changes is saved; another tab’s draft in its place is kept and offered back', async () => {
  localStorage.setItem(DRAFT, draftOf('Old work', 'b'));
  await mountApp('#/workspace');
  await expect.element(definitionShown('Old work')).toBeVisible();
  await saveDelay();
  localStorage.setItem(DRAFT, draftOf('Newer work of another tab', 'a', 'r1'));
  await page.getByRole('button', { name: 'Edit' }).click();
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Work of this tab');
  await expect.poll(savedDefinition).toBe('Work of this tab');
  expect(kept()).toEqual(['Newer work of another tab']);

  // Switching between the two tabs adds no rows: a newer draft of the same record takes the earlier one's place.
  localStorage.setItem(DRAFT, draftOf('Newer work of another tab', 'a', 'r1'));
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Work of this tab, more');
  await expect.poll(savedDefinition).toBe('Work of this tab, more');
  expect(kept()).toEqual(['Newer work of another tab']);

  await page.getByRole('button', { name: 'Restore draft' }).click();
  await expect.element(definitionShown('Newer work of another tab')).toBeVisible();
  await expect.poll(savedDefinition).toBe('Newer work of another tab');
  expect(kept()).toEqual(['Work of this tab, more']);
});

test('a draft the browser refuses to save says so', async () => {
  await mountApp('#/');
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key === DRAFT) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Temperature of the sea');
  await expect.element(page.getByText('Your draft could not be saved in this browser')).toBeVisible();
});

test('another tab’s draft stays in place when the browser refuses to keep a copy of it', async () => {
  localStorage.setItem(DRAFT, draftOf('Old work', 'b'));
  await mountApp('#/workspace');
  await expect.element(definitionShown('Old work')).toBeVisible();
  await saveDelay();
  localStorage.setItem(DRAFT, draftOf('Newer work of another tab', 'a'));
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (key === KEPT) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    setItem.call(this, key, value);
  });
  await page.getByRole('button', { name: 'Edit' }).click();
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Work of this tab');
  await expect.element(page.getByText('Your draft could not be saved in this browser')).toBeVisible();
  expect(savedDefinition()).toBe('Newer work of another tab');
});

test('another tab’s unrelated draft of the same name is kept beside the earlier one', async () => {
  localStorage.setItem(DRAFT, draftOf('Old work', 'b'));
  await mountApp('#/workspace');
  await page.getByRole('button', { name: 'Edit' }).click();
  for (const record of ['r1', 'r2']) {
    await saveDelay();
    localStorage.setItem(DRAFT, draftOf('Water temperature', 'a', record));
    await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), `Work of this tab after ${record}`);
    await expect.poll(savedDefinition).toBe(`Work of this tab after ${record}`);
  }
  expect(kept()).toEqual(['Water temperature', 'Water temperature']);
});

test('a shared link keeps the draft it takes the place of, and offers it back', async () => {
  localStorage.setItem(DRAFT, draftOf('Work of a closed tab', 'a'));
  const url = new URL(window.location.href);
  url.searchParams.set('ttl', '<https://example.org/v> a <https://w3id.org/iadopt/ont/Variable> .');
  window.history.replaceState(window.history.state, '', url.href);
  await mountApp('#/workspace');
  await expect.element(page.getByText('The shared Turtle replaced the draft you had in this browser.')).toBeVisible();
  expect(kept()).toEqual(['Work of a closed tab']);
  await page.getByRole('button', { name: 'Restore draft' }).click();
  await expect.element(definitionShown('Work of a closed tab')).toBeVisible();
});
