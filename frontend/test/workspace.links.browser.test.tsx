import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from 'sonner';

/*
 * A link a person adds to a component opens, and its box in the diagram shows the link symbol, as for the links the
 * model makes, whatever vocabulary it points to; text that no browser can open is no link and stays flagged.
 * No request reaches a real API.
 */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
// A deployment without accounts: nothing is recorded, so no record request goes out.
const user = { id: 1, username: 'reader', display_name: 'Local reader', roles: ['user'] };

// The matrix has the service's own IRI: no vocabulary link yet.
const TTL = `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<https://example.org/variable/oxygen> a iop:Variable ;
    rdfs:label "dissolved oxygen in water" ;
    iop:hasProperty <http://qudt.org/vocab/quantitykind/MassConcentration> ;
    iop:hasObjectOfInterest <https://www.wikidata.org/entity/Q629> ;
    iop:hasMatrix <https://w3id.org/iadopt/variable/20261212-oxygen#hasMatrix> .
<http://qudt.org/vocab/quantitykind/MassConcentration> a iop:Property ; rdfs:label "mass concentration" .
<https://www.wikidata.org/entity/Q629> a iop:Entity ; rdfs:label "oxygen" .
<https://w3id.org/iadopt/variable/20261212-oxygen#hasMatrix> a iop:Entity ; rdfs:label "water" .
`;

let unmount: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return json({ user, auth_enabled: false });
    if (path === '/api/auth/me/orcids') return json({ orcids: [] });
    if (path === '/api/events') return json({ status: 'ok' });
    if (path === '/api/model-options') return json({ default_model_provider: 'psnc', providers: { psnc: { label: 'PSNC', default_model_name: 'm', model_names: ['m'] } } });
    if (path === '/api/nanopub/preparation-options') return json({ conforms_to_uri: 'https://w3id.org/iadopt/ont/Variable', created_with_label: 'x' });
    if (path === '/api/catalogue/lookup') return json({ detail: 'Not part of this test.' }, 503);
    if (path === '/api/decompose/stream') {
      const result = { raw_llm_output: '{}', parsed_json: {}, schema_valid: true, validation_errors: [], enriched_json: {}, ttl: TTL, record_id: null };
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

/** Decompose from the start page and select the matrix's box in the diagram. */
async function selectMatrix() {
  window.location.hash = '#/';
  const helper = document.createElement('div');
  helper.id = 'helper';
  helper.innerHTML = '<svg><text></text></svg>';
  const container = document.createElement('div');
  document.body.append(helper, container);
  const { mountApp } = await import('../src/app/main');
  const root = mountApp(container);
  unmount = () => {
    root.unmount();
    container.remove();
    helper.remove();
  };
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Dissolved oxygen in water');
  await page.getByRole('button', { name: /^Decompose/ }).click();
  await matrix().click();
}

const matrix = () => page.getByRole('button', { name: 'Matrix: water' });
/** The symbols on the matrix's box: the link's and the warning's. */
const symbols = () => ['link', 'warning'].filter((kind) => matrix().element().querySelector(`[data-glyph="${kind}"]`));

async function setIri(iri: string) {
  await userEvent.fill(page.getByLabelText('IRI', { exact: true }), iri);
  await page.getByRole('button', { name: 'Save changes' }).click();
}

test('a link a person adds to another vocabulary opens, and its box shows the link symbol', async () => {
  await selectMatrix();
  expect(symbols()).toEqual(['warning']);
  await setIri('http://purl.obolibrary.org/obo/ENVO_00002006');
  const open = page.getByRole('link', { name: 'Open purl.obolibrary.org entry in a new tab' });
  await expect.element(open).toHaveAttribute('href', 'http://purl.obolibrary.org/obo/ENVO_00002006');
  await expect.element(open).toHaveAttribute('target', '_blank');
  await expect.poll(symbols).toEqual(['link']);
});

test('text that no browser can open is no link, and the box keeps its warning', async () => {
  await selectMatrix();
  await setIri('ENVO_00002006');
  await expect.element(page.getByText('Not a link.')).toBeVisible();
  expect(page.getByRole('link', { name: /entry in a new tab$/ }).query()).toBeNull();
  await expect.poll(symbols).toEqual(['warning']);
});

test('a constraint has no vocabulary link, so no field asks for its IRI', async () => {
  await selectMatrix();
  await page.getByRole('button', { name: 'Add constraint' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add constraint' });
  await userEvent.fill(dialog.getByLabelText('Label'), 'dissolved');
  expect(dialog.getByLabelText(/IRI/).query()).toBeNull();
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('button', { name: 'dissolved', exact: true }).click();
  await expect.element(page.getByLabelText('Label', { exact: true })).toHaveValue('dissolved');
  expect(page.getByLabelText('IRI', { exact: true }).query()).toBeNull();
});
