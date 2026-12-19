import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from 'sonner';

/*
 * While another definition is decomposed, the workspace does not show the previous result as the
 * one being made: the header names the new definition, the previous identifier goes, and the Run
 * and Review panels wait for the new result. A run that fails, or is stopped, brings the previous
 * result back.
 * No request reaches a real API.
 */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const user = { id: 1, username: 'reader', display_name: 'Local reader', roles: ['user'] };

const FIRST = `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<https://example.org/variable/first-run> a iop:Variable ;
    rdfs:label "dissolved oxygen in water" ;
    iop:hasProperty <http://qudt.org/vocab/quantitykind/MassConcentration> ;
    iop:hasObjectOfInterest <https://www.wikidata.org/entity/Q629> ;
    iop:hasMatrix <https://www.wikidata.org/entity/Q283> .
<http://qudt.org/vocab/quantitykind/MassConcentration> a iop:Property ; rdfs:label "mass concentration" .
<https://www.wikidata.org/entity/Q629> a iop:Entity ; rdfs:label "oxygen" .
<https://www.wikidata.org/entity/Q283> a iop:Entity ; rdfs:label "water" .
`;

let unmount: (() => void) | null = null;
let runs = 0;
/** Lets the second decomposition go on to its failure. */
let goOn: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  runs = 0;
  goOn = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return json({ user, auth_enabled: true });
    if (path === '/api/auth/me/orcids') return json({ orcids: [] });
    if (path === '/api/events') return json({ status: 'ok' });
    if (path === '/api/model-options') return json({ default_model_provider: 'psnc', providers: { psnc: { label: 'PSNC', default_model_name: 'm', model_names: ['m'] } } });
    if (path === '/api/nanopub/preparation-options') return json({ conforms_to_uri: 'https://w3id.org/iadopt/ont/Variable', created_with_label: 'x' });
    if (path === '/api/catalogue/lookup') return json({ detail: 'Not part of this test.' }, 503);
    if (path === '/api/decompose/stream') {
      runs += 1;
      if (runs > 1) {
        // As a browser's fetch does, a stop rejects the request that waits for its answer.
        await new Promise<void>((resolve, reject) => {
          goOn = resolve;
          options.signal?.addEventListener('abort', () => reject(new DOMException('The decomposition was stopped.', 'AbortError')));
        });
        return json({ detail: 'The model is not available.' }, 502);
      }
      const result = { raw_llm_output: '{}', parsed_json: {}, schema_valid: true, validation_errors: [], enriched_json: {}, ttl: FIRST, record_id: null };
      return new Response(JSON.stringify({ type: 'final', data: result }), { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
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

async function mountApp() {
  window.location.hash = '#/';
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

test('while another definition is decomposed, the previous result is not shown as current', async () => {
  await mountApp();
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Dissolved oxygen in lake water');
  await page.getByRole('button', { name: /^Decompose/ }).click();

  const heading = page.getByRole('heading', { level: 1 });
  const identifier = page.getByText('first-run', { exact: true });
  const run = page.getByRole('region', { name: 'Run', exact: true });
  const review = page.getByRole('region', { name: 'Review', exact: true });
  await expect.element(heading).toHaveTextContent('dissolved oxygen in water');
  await expect.element(identifier).toBeVisible();
  await expect.element(run).toBeVisible();
  await expect.element(review).toBeVisible();

  const definition = page.getByRole('region', { name: 'Text for the next decomposition', exact: true });
  await definition.getByRole('button', { name: 'Edit' }).click();
  await userEvent.fill(definition.getByRole('textbox'), 'Maximum daily air temperature at 2 meters');
  await definition.getByRole('button', { name: /^Run again/ }).click();
  await expect.poll(() => goOn).not.toBeNull();
  await expect.element(heading).toHaveTextContent('Maximum daily air temperature at 2 meters');
  expect(identifier.query()).toBeNull();
  expect(run.query()).toBeNull();
  expect(review.query()).toBeNull();

  goOn?.();
  await expect.element(page.getByRole('alert').getByText('Decomposition failed')).toBeVisible();
  await expect.element(heading).toHaveTextContent('dissolved oxygen in water');
  await expect.element(identifier).toBeVisible();
  await expect.element(run).toBeVisible();
  await expect.element(review).toBeVisible();
});

test('a run that is stopped brings the previous result back, as a failed one does', async () => {
  await mountApp();
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Dissolved oxygen in lake water');
  await page.getByRole('button', { name: /^Decompose/ }).click();
  const heading = page.getByRole('heading', { level: 1 });
  const identifier = page.getByText('first-run', { exact: true });
  await expect.element(identifier).toBeVisible();

  const definition = page.getByRole('region', { name: 'Text for the next decomposition', exact: true });
  await definition.getByRole('button', { name: 'Edit' }).click();
  await userEvent.fill(definition.getByRole('textbox'), 'Maximum daily air temperature at 2 meters');
  await definition.getByRole('button', { name: /^Run again/ }).click();
  await expect.poll(() => goOn).not.toBeNull();
  await definition.getByRole('button', { name: 'Stop the decomposition' }).click();

  await expect.element(page.getByText('Decomposition stopped')).toBeVisible();
  await expect.element(heading).toHaveTextContent('dissolved oxygen in water');
  await expect.element(identifier).toBeVisible();
  await expect.element(page.getByRole('region', { name: 'Run', exact: true })).toBeVisible();
  expect(page.getByText('Decomposition failed').query()).toBeNull();
  // The earlier Turtle stays, not only its drawing.
  await page.getByRole('tab', { name: /Turtle/ }).click();
  await expect.element(page.getByRole('textbox', { name: 'Turtle' })).toHaveTextContent('first-run');
});
