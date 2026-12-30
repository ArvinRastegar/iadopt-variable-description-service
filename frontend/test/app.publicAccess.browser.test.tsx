import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { Parser } from 'n3';

/*
 * Replaces the previous publicAccess.browser.test.js, which drove the old page's element ids.
 * It checks the same promises on the new interface: public tools work without an account and
 * send nothing, protected actions ask for a sign-in in place and keep the work, a sign-in never
 * repeats a protected action, and the ORCID rules are unchanged. Publishing needs the
 * version marked as best, so the publish payload also names the record and the browser's device
 * and screen (app.record.browser.test.tsx covers the record). The account's list comes
 * from the service, nothing of it is kept in the browser, and the owner retracts by record.
 * No request reaches a real API.
 */

const publishedStorageKey = 'iadopt-published-nanopubs';
let container: HTMLElement | null = null;
let unmount: (() => void) | null = null;

afterEach(() => {
  unmount?.();
  container?.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

type Quad = { predicate: { value: string }; object: { value: string } };
const creatorQuads = (turtle: string): Quad[] => new Parser().parse(turtle).filter((quad: Quad) => [
  'http://purl.org/dc/terms/creator', 'http://www.w3.org/ns/prov#wasAttributedTo',
].includes(quad.predicate.value));

const editorText = () => (document.querySelector('.cm-content') as HTMLElement | null)?.innerText ?? '';

test('public tools keep local work while sign-in gates protected actions', async () => {
  localStorage.clear();
  window.location.hash = '#/';

  // The backend always sends the account id; a session without one is never recorded.
  const user = { id: 7, username: 'reader', display_name: 'Local reader', roles: ['user'] };
  const recordId = '0123456789abcdef';
  let recordVersion = 0;
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  const unexpected: string[] = [];
  let sessionActive = false;
  let rejectLogin = false;
  let rejectDecomposition = false;
  let expireTelemetry = false;
  const publishedUrl = `https://w3id.org/np/RA${'b'.repeat(43)}`;
  const retractionUrl = `https://w3id.org/np/RA${'c'.repeat(43)}`;
  // What the service lists for the account: nothing until the publication, retracted after the retraction.
  let published: 'no' | 'current' | 'retracted' = 'no';

  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(String(url), window.location.href).pathname;
    const method = options.method || 'GET';
    calls.push({ path, method, body: typeof options.body === 'string' ? options.body : undefined });
    if (path === '/api/auth/me') return sessionActive ? json({ user, auth_enabled: true }) : json({ detail: 'Authentication required.' }, 401);
    // No saved ORCID iDs, so the publish and retract dialogs show the single typed field.
    if (path === '/api/auth/me/orcids' && method === 'GET') return json({ orcids: [] });
    if (path === '/api/model-options') {
      return json({ default_model_provider: 'psnc', providers: { psnc: { label: 'PSNC', default_model_name: 'public-model', model_names: ['public-model'] } } });
    }
    if (path === '/api/nanopub/preparation-options') {
      return json({ conforms_to_uri: 'https://w3id.org/iadopt/ont/Variable', created_with_label: 'I-ADOPT Variable Description Service' });
    }
    if (path === '/api/auth/login' && method === 'POST') {
      if (rejectLogin) return json({ detail: 'Invalid credentials.' }, 401);
      sessionActive = true;
      return json({ user });
    }
    if (path === '/api/auth/logout') {
      sessionActive = false;
      return json({ status: 'ok' });
    }
    if (path === '/api/events') {
      if (expireTelemetry) {
        sessionActive = false;
        return json({ detail: 'Session expired.' }, 401);
      }
      return json({ status: 'ok' });
    }
    if (path === '/api/decompose/stream' && rejectDecomposition) {
      sessionActive = false;
      return json({ detail: 'Session expired.' }, 401);
    }
    if (path === '/api/records' && method === 'POST') {
      if (!sessionActive) return json({ detail: 'Authentication required.' }, 401);
      recordVersion = 0;
      return json({ record_id: recordId, version: 0 }, 201);
    }
    if (path === `/api/records/${recordId}/events` && method === 'POST') {
      if (!sessionActive) return json({ detail: 'Authentication required.' }, 401);
      const step = JSON.parse(String(options.body));
      if (typeof step.turtle === 'string') recordVersion += 1;
      // The backend compares the new version with the marked one; here an edit always changes the description and a
      // metadata step never does, and without a mark the answer is not read.
      return json({ record_id: recordId, event: 1, version: recordVersion, mark_holds: step.type !== 'edit' }, 201);
    }
    if (path === '/api/nanopub/publish') {
      published = 'current';
      return json({ nanopub_url: publishedUrl, published_to: 'test', variable_identifier: 'guest-edited-variable', variable_uri: 'https://w3id.org/iadopt/variable/guest' });
    }
    if (path === '/api/publications' && method === 'GET') {
      if (!sessionActive) return json({ detail: 'Authentication required.' }, 401);
      const entries = published === 'no' ? [] : [{
        record_id: recordId,
        label: 'Guest edited variable',
        variable_uri: 'https://w3id.org/iadopt/variable/guest',
        publications: [{ nanopub_uri: publishedUrl, published_at: '2026-11-29T10:00:00+00:00', orcid: 'https://orcid.org/0000-0002-1825-0097', version: 1 }],
        network: { status: published, head: published === 'current' ? publishedUrl : null, heads: [], updated_elsewhere: false },
      }];
      return json({ publications: entries, network_problem: null, checked_at: '2026-11-29T10:00:01+00:00' });
    }
    if (path === `/api/publications/${recordId}/retract` && method === 'POST') {
      published = 'retracted';
      return json({ retraction_url: retractionUrl, published_to: 'test', retracted_nanopub_url: publishedUrl });
    }
    // Issue 7: every decomposition also asks whether the variable is already in the I-ADOPT catalogue.
    if (path === '/api/catalogue/lookup' && method === 'POST') {
      if (!sessionActive) return json({ detail: 'Authentication required.' }, 401);
      return json({
        exact: [], nearest: [], nearest_problem: null, catalogue_problem: null,
        catalogue: { variables: 0, listed_at: '2026-12-01T12:00:00+00:00', unread: 0, query: `https://w3id.org/np/RA${'q'.repeat(43)}` },
      });
    }
    unexpected.push(`${method} ${path}`);
    throw new Error(`Unexpected API request: ${method} ${path}`);
  }));

  const popup = vi.spyOn(window, 'open').mockReturnValue(null);
  const objectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:public-export-test');
  const anchorClick = HTMLAnchorElement.prototype.click;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    if (!this.download) anchorClick.call(this);
  });
  const events = () => calls.filter((call) => call.path === '/api/events');
  const recordCalls = () => calls.filter((call) => call.path.startsWith('/api/records'));
  const protectedCalls = () => calls.filter((call) => ['/api/decompose/stream', '/api/nanopub/publish', `/api/publications/${recordId}/retract`].includes(call.path));
  const retractCalls = () => calls.filter((call) => call.path === `/api/publications/${recordId}/retract`);
  const lookedUp = () => calls.filter((call) => call.path === '/api/catalogue/lookup').map((call) => JSON.parse(call.body ?? '{}').definition);

  // The layout engine measures text with this element, as on the real page.
  const helper = document.createElement('div');
  helper.id = 'helper';
  helper.innerHTML = '<svg><text></text></svg>';
  document.body.append(helper);
  container = document.createElement('div');
  document.body.append(container);
  const { mountApp } = await import('../src/app/main');
  const root = mountApp(container);
  unmount = () => {
    root.unmount();
    helper.remove();
  };

  // Anonymous visitors see the tools, a sign-in button and no account features.
  await expect.element(page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect.poll(() => calls.some((call) => call.path === '/api/auth/me')).toBe(true);
  expect(events()).toEqual([]);

  // They can open a variable, edit it in the inspector, prepare and export it.
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  await page.getByRole('button', { name: 'Variable: some example variable' }).click();
  await userEvent.fill(page.getByLabelText('Label', { exact: true }), 'Guest edited variable');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await page.getByRole('tab', { name: /Turtle/ }).click();
  await expect.poll(editorText).toContain('Guest edited variable');
  await page.getByRole('button', { name: 'Add nanopub metadata' }).click();
  await expect.poll(editorText).toContain('conformsTo');
  const preparedTurtle = editorText();
  expect(preparedTurtle).not.toContain('orcid');
  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name: /Turtle/ }).click();
  await expect.poll(() => objectURL.mock.calls.length).toBe(1);
  expect(await (objectURL.mock.calls[0][0] as Blob).text()).toContain('Guest edited variable');
  expect(events()).toEqual([]);
  expect(recordCalls()).toEqual([]);

  // Protected actions ask for a sign-in in place, send nothing and keep the work.
  // The example has no definition yet, so the definition field is already open.
  await userEvent.fill(page.getByRole('textbox', { name: 'Text for the next decomposition' }), 'Keep this variable definition');
  const signInDialog = page.getByRole('dialog', { name: 'Sign in' });
  const cancelSignIn = async () => {
    await signInDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect.element(signInDialog).not.toBeInTheDocument();
  };
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(signInDialog).toBeVisible();
  await cancelSignIn();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect.element(signInDialog).toBeVisible();
  await cancelSignIn();
  expect(protectedCalls()).toEqual([]);
  expect(lookedUp()).toEqual([]);
  expect(recordCalls()).toEqual([]);
  expect(popup).not.toHaveBeenCalled();
  expect((page.getByRole('textbox', { name: 'Text for the next decomposition' }).element() as HTMLTextAreaElement).value).toBe('Keep this variable definition');

  // A failed sign-in keeps the dialog open and clears the password.
  rejectLogin = true;
  await page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true }).click();
  await userEvent.fill(signInDialog.getByLabelText('Username'), 'reader');
  await userEvent.fill(signInDialog.getByLabelText('Password'), 'wrong-password');
  await signInDialog.getByRole('button', { name: 'Sign in' }).click();
  await expect.element(signInDialog.getByText('Invalid credentials.')).toBeVisible();
  expect((signInDialog.getByLabelText('Password').element() as HTMLInputElement).value).toBe('');

  // A successful sign-in sends exactly the credentials and repeats no protected action.
  rejectLogin = false;
  await userEvent.fill(signInDialog.getByLabelText('Password'), 'local-test-password');
  await signInDialog.getByRole('button', { name: 'Sign in' }).click();
  await expect.element(page.getByRole('button', { name: /Account menu for Local reader/ })).toBeVisible();
  const loginCall = calls.filter((call) => call.path === '/api/auth/login').at(-1);
  expect(JSON.parse(loginCall?.body ?? '{}')).toEqual({ username: 'reader', password: 'local-test-password' });
  expect(protectedCalls()).toEqual([]);

  // A 401 from the stream after the preflight asks for a sign-in again and re-enables the button.
  rejectDecomposition = true;
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await expect.element(signInDialog).toBeVisible();
  expect(protectedCalls().map((call) => call.path)).toEqual(['/api/decompose/stream']);
  expect(lookedUp()).toEqual(['Keep this variable definition']);
  await cancelSignIn();
  // The modal dialog hides the page from assistive technology, so check the button after it closed.
  await expect.element(page.getByRole('button', { name: /^Decompose/ })).toBeEnabled();
  rejectDecomposition = false;

  // Sign in again; expired telemetry then signs out quietly, without a dialog.
  await page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true }).click();
  await userEvent.fill(signInDialog.getByLabelText('Username'), 'reader');
  await userEvent.fill(signInDialog.getByLabelText('Password'), 'local-test-password');
  await signInDialog.getByRole('button', { name: 'Sign in' }).click();
  await expect.element(page.getByRole('button', { name: /Account menu/ })).toBeVisible();
  expireTelemetry = true;
  await page.getByRole('tab', { name: /Turtle/ }).click();
  await page.getByRole('button', { name: 'Add nanopub metadata' }).click();
  await expect.element(page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expireTelemetry = false;

  // Publishing: sign in, the ORCID is checked in place, and the payload is the visible Turtle.
  await page.getByRole('banner').getByRole('button', { name: 'Sign in', exact: true }).click();
  await userEvent.fill(signInDialog.getByLabelText('Username'), 'reader');
  await userEvent.fill(signInDialog.getByLabelText('Password'), 'local-test-password');
  await signInDialog.getByRole('button', { name: 'Sign in' }).click();
  await expect.element(page.getByRole('button', { name: /Account menu/ })).toBeVisible();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  const publishDialog = page.getByRole('dialog', { name: 'Publish as a nanopublication' });
  await expect.element(publishDialog.getByText('Nanopublication metadata is in place')).toBeVisible();
  // Publishing needs the version marked as best; the check offers the mark in place.
  await expect.element(publishDialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await publishDialog.getByRole('button', { name: 'Mark as best' }).click();
  await page.getByRole('dialog', { name: 'Mark this as the best decomposition?' }).getByRole('button', { name: 'Mark as best' }).click();
  await expect.element(publishDialog.getByText(/You marked this version as best/)).toBeVisible();
  await publishDialog.getByRole('button', { name: 'Continue' }).click();
  await publishDialog.getByRole('button', { name: 'Continue' }).click();
  await expect.element(publishDialog.getByText('Please put in your ORCID for nanopublication.')).toBeVisible();
  await userEvent.fill(publishDialog.getByLabelText('Your ORCID iD'), '0000-0002-1825-0098');
  await expect.element(publishDialog.getByText('The ORCID check digit is invalid.')).toBeVisible();
  await userEvent.fill(publishDialog.getByLabelText('Your ORCID iD'), '0000-0002-1825-0097');
  await publishDialog.getByRole('button', { name: 'Continue' }).click();
  await expect.element(publishDialog.getByRole('button', { name: 'Publish nanopublication' })).toBeDisabled();
  await publishDialog.getByRole('checkbox', { name: /I checked the components and links/ }).click();
  await publishDialog.getByRole('button', { name: 'Publish nanopublication' }).click();
  const doneDialog = page.getByRole('dialog', { name: 'Published' });
  await expect.element(doneDialog.getByRole('link', { name: publishedUrl })).toBeVisible();
  const resultLink = doneDialog.getByRole('link', { name: publishedUrl }).element() as HTMLAnchorElement;
  expect(resultLink.target).toBe('_blank');
  expect(resultLink.rel).toContain('noopener');

  const publishCalls = calls.filter((call) => call.path === '/api/nanopub/publish');
  expect(publishCalls).toHaveLength(1);
  const publishBody = JSON.parse(publishCalls[0].body ?? '{}');
  expect(Object.keys(publishBody).sort()).toEqual(['client', 'creator_orcid_id', 'record_id', 'ttl']);
  expect(publishBody.record_id).toBe(recordId);
  expect(publishBody.creator_orcid_id).toBe('https://orcid.org/0000-0002-1825-0097');
  expect(creatorQuads(publishBody.ttl).map((quad: Quad) => quad.object.value)).toEqual([
    'https://orcid.org/0000-0002-1825-0097', 'https://orcid.org/0000-0002-1825-0097',
  ]);
  const draft = JSON.parse(localStorage.getItem('iadopt-workspace-draft') ?? '{}');
  // The kept draft is what was published, under the published variable's IRI.
  await expect.poll(() => JSON.parse(localStorage.getItem('iadopt-workspace-draft') ?? '{}').turtle?.trim())
    .toBe(publishBody.ttl.replaceAll('https://w3id.org/iadopt/variable/~~~ARTIFACTCODE~~~', 'https://w3id.org/iadopt/variable/guest'));
  expect(draft).toBeTruthy();
  // Activity events say what was done, never with the Turtle.
  expect(events().length).toBeGreaterThan(0);
  expect(events().filter((call) => call.body?.includes('Guest edited variable'))).toEqual([]);
  // The list is the account's, from the service: nothing of it is kept in this browser.
  expect(localStorage.getItem(publishedStorageKey)).toBeNull();
  expect(popup).not.toHaveBeenCalled();

  // Retraction has no server default either; it is refused in place without an ORCID.
  await doneDialog.getByRole('button', { name: 'View publications' }).click();
  await page.getByRole('button', { name: 'Retract', exact: true }).click();
  const sheet = page.getByRole('dialog', { name: 'Retract this variable?' });
  await userEvent.fill(sheet.getByLabelText('Your ORCID iD'), '');
  await sheet.getByRole('button', { name: 'Publish retraction' }).click();
  await expect.element(sheet.getByText('Please put in your ORCID for the retraction.')).toBeVisible();
  await userEvent.fill(sheet.getByLabelText('Your ORCID iD'), '0000-0002-1825-0098');
  await expect.element(sheet.getByText('The ORCID check digit is invalid.')).toBeVisible();
  expect(retractCalls()).toHaveLength(0);
  await userEvent.fill(sheet.getByLabelText('Your ORCID iD'), '0000-0002-1825-0097');
  await sheet.getByRole('button', { name: 'Publish retraction' }).click();
  await expect.poll(() => retractCalls().length).toBe(1);
  expect(JSON.parse(retractCalls()[0]?.body ?? '{}')).toEqual({ creator_orcid_id: 'https://orcid.org/0000-0002-1825-0097' });
  // The list is asked again and shows what the network says now.
  await expect.element(page.getByText('Retracted', { exact: true })).toBeVisible();
  expect(localStorage.getItem(publishedStorageKey)).toBeNull();
  expect(protectedCalls()).toHaveLength(3);
  expect(popup).not.toHaveBeenCalled();
  expect(unexpected).toEqual([]);
}, 60_000);
