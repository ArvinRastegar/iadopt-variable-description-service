import { afterEach, describe, expect, test } from 'vitest';
import { Parser } from 'n3';

import { findHighlights } from '../src/lib/iadopt/highlight';
import { kindOfBoxClass } from '../src/lib/iadopt/kinds';
import { describeLink, linkSourceName, listComponents } from '../src/lib/iadopt/model';
import { addableToVariable, addConstraint, applyEdit, canDelete, deleteComponent, shapeOf } from '../src/lib/iadopt/editing';
import { readNdjson } from '../src/lib/ndjson';
import { safeRedirect } from '../src/lib/safeRedirect';
import { ApiError, fetchLatestPublication, fetchPublications, NetworkError, normalizeModelOptions, type PublishedVariable } from '../src/shared/api';
import { NETWORK_RETRY_MS, nextRefresh, WAITING_REFRESH_MS } from '../src/app/state/publicationRefresh';
import extract from '../src/lib/extract.js';
import { Entity, Variable } from '../src/model/models.js';
import toTurtle from '../src/model/toTurtle.js';

const TTL = `@prefix iop: <https://w3id.org/iadopt/ont/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
<https://w3id.org/iadopt/variable/20261023T104215-42> a iop:Variable ;
  rdfs:label "Daily mean dissolved oxygen" ;
  iop:hasProperty <http://qudt.org/vocab/quantitykind/MassConcentration> ;
  iop:hasObjectOfInterest <https://www.wikidata.org/entity/Q629> ;
  iop:hasMatrix <https://w3id.org/iadopt/variable/20261023T104215-42#hasMatrix> ;
  iop:hasConstraint _:c1 .
<http://qudt.org/vocab/quantitykind/MassConcentration> a iop:Property ; rdfs:label "mass concentration" .
<https://www.wikidata.org/entity/Q629> a iop:Entity ; rdfs:label "oxygen" .
<https://w3id.org/iadopt/variable/20261023T104215-42#hasMatrix> a iop:Entity ; rdfs:label "sea water" .
_:c1 a iop:Constraint ; rdfs:label "dissolved" ; iop:constrains <https://www.wikidata.org/entity/Q629> .
`;

async function variable(): Promise<Variable> {
  const [first] = await extract(TTL);
  return first;
}

describe('findHighlights', () => {
  test('marks labels where they occur, longest first, without overlaps', () => {
    const segments = findHighlights('Daily mean mass concentration of dissolved oxygen in sea water', [
      { label: 'concentration', kind: 'prop' },
      { label: 'mass concentration', kind: 'prop' },
      { label: 'oxygen', kind: 'ooi' },
      { label: 'sea water', kind: 'mat' },
      { label: 'missing', kind: 'ctx' },
    ]);
    expect(segments.filter((segment) => segment.kind).map((segment) => segment.text)).toEqual(['mass concentration', 'oxygen', 'sea water']);
    expect(segments.map((segment) => segment.text).join('')).toBe('Daily mean mass concentration of dissolved oxygen in sea water');
  });

  test('needs word boundaries and ignores case', () => {
    expect(findHighlights('Airmass of AIR', [{ label: 'air', kind: 'ooi' }]).filter((s) => s.kind).map((s) => s.text)).toEqual(['AIR']);
  });
});

describe('readNdjson', () => {
  test('yields one value per line, including a trailing line without newline', async () => {
    const chunks = ['{"type":"raw_delta","delta":"a"}\n{"type":"raw', '_delta","delta":"b"}\n\n', '{"type":"final","data":{"ttl":"x"}}'];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const values = [];
    for await (const value of readNdjson(stream)) values.push(value);
    expect(values).toEqual([
      { type: 'raw_delta', delta: 'a' },
      { type: 'raw_delta', delta: 'b' },
      { type: 'final', data: { ttl: 'x' } },
    ]);
  });
});

describe('safeRedirect', () => {
  test('keeps same-site paths and refuses other sites', () => {
    expect(safeRedirect('/admin.html')).toBe('/admin.html');
    expect(safeRedirect('/index.html?x=1#/workspace')).toBe('/index.html?x=1#/workspace');
    expect(safeRedirect('https://example.org/')).toBe('/');
    expect(safeRedirect('//example.org/')).toBe('/');
    expect(safeRedirect('/\\example.org')).toBe('/');
    expect(safeRedirect(null)).toBe('/');
  });

  // Which redirect targets a sign-in may return to, as login.html decides it.
  test.each([
    '/', '/#/workspace', '/index.html?x=1#/workspace', '/admin.html', '/admin.html?x=y', '/admin.html#variable-sets', '/remote.html',
    // Every kind of name character; and `api` and `login.html` are refused as whole names only.
    '/a_b-C.9', '/api.html', '/login',
  ])('returns to %j as it is', (target) => {
    expect(safeRedirect(target)).toBe(target);
  });

  test.each([
    // A scheme or another host, also where it only appears once the path is normalized.
    'https://evil.example/', 'https:/admin.html', 'javascript:alert(1)', 'evil.example', '//evil.example', '/\\evil.example',
    '/.//evil.example', '/..//evil.example', '/%2e//evil.example', '/%2E%2e//evil.example', '/x/..//evil.example',
    '/./\\evil.example', '/.\\/evil.example', '/x/..\\\\evil.example', '/.\t//evil.example', '/\t/evil.example',
    // Not a page: a second name, the API, the sign-in page (encoded or not), no letter or digit, no slash in front.
    '/x/y', '/admin.html/', '/api', '/api?x=y', '/api#x', '/api/x', '/%61pi/x', '/a%70i',
    '/login.html', '/login.html?redirect=/admin.html', '/login.html#x', '/%6cogin.html', '/login%2ehtml',
    '/.', '/..', '/-', '/_', 'admin.html', '?x=y', '#/workspace',
    // A space, backslash, control or non-ASCII character in the name or around the target.
    ' /admin.html', '/admin.html ', '/ad min.html', '/admin\\html', '\n/admin.html', '/admin.html\n', '/\u00e4dmin.html', '/\u212a.html',
  ])('does not return to %j', (target) => {
    expect(safeRedirect(target)).toBe('/');
  });

  test('takes letters, digits, ".", "_" and "-" in the name, and printable ASCII without a space or backslash after it', () => {
    for (let code = 0; code <= 0x17f; code += 1) {
      const character = String.fromCharCode(code);
      const inName = /[A-Za-z0-9._?#-]/.test(character); // `?` and `#` end the name.
      const after = code > 0x20 && code < 0x7f && character !== '\\';
      const targets: Array<[string, boolean]> = [
        [`/a${character}b`, inName], [`/admin.html?x=${character}`, after], [`/admin.html#${character}`, after], [`/?x=y#${character}`, after],
      ];
      for (const [target, taken] of targets) expect(safeRedirect(target), JSON.stringify(target)).toBe(taken ? target : '/');
    }
  });

  test('takes at most 2,048 characters', () => {
    const longest = `/admin.html?${'x'.repeat(2048 - '/admin.html?'.length)}`;
    expect(safeRedirect(longest)).toBe(longest);
    expect(safeRedirect(`${longest}x`)).toBe('/');
  });

  test('gives the fallback the caller names', () => {
    for (const target of ['/.//evil.example', '', null, undefined]) expect(safeRedirect(target, '/index.html')).toBe('/index.html');
    expect(safeRedirect('/admin.html', '/index.html')).toBe('/admin.html');
  });
});

describe('the network apart from the service', () => {
  const realFetch = globalThis.fetch;
  const answer = (status: number, body: unknown, type = 'application/json') => {
    globalThis.fetch = (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': type } })) as typeof fetch;
  };
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('a network problem is a NetworkError with what failed, and a refusal says why', async () => {
    answer(502, { detail: { message: 'The nanopublication network isn’t answering.', source: 'nanopub_network', service: 'query', reason: 'unreachable' } });
    const problem = await fetchPublications().catch((error: unknown) => error);
    expect(problem).toBeInstanceOf(NetworkError);
    expect(problem).toMatchObject({ status: 502, service: 'query', reason: 'unreachable', message: 'The nanopublication network isn’t answering.' });

    answer(409, { detail: { message: 'A newer version of this variable was published since you opened it.', reason: 'newer_version' } });
    const refusal = await fetchLatestPublication('0123456789abcdef').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ApiError);
    expect(refusal).not.toBeInstanceOf(NetworkError);
    expect(refusal).toMatchObject({ status: 409, reason: 'newer_version', message: 'A newer version of this variable was published since you opened it.' });
  });

  test("the proxy's own bad gateway page is this service's error, not the network's", async () => {
    answer(502, '<html><body>502 Bad Gateway</body></html>', 'text/html');
    const error = await fetchPublications().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(NetworkError);
  });
});

describe('the publications list asks again by itself', () => {
  const MINUTE = 60_000;
  const variable = (record: string, status: string, nanopub = `https://w3id.org/np/RA${record.repeat(43)}`): PublishedVariable => ({
    record_id: record,
    label: null,
    variable_uri: null,
    publications: [{ nanopub_uri: nanopub, published_at: '2026-11-29T10:00:00+00:00', orcid: null, version: 0 }],
    network: { status, head: null, heads: [], updated_elsewhere: false } as PublishedVariable['network'],
  });

  test('a publication or retraction on its way is asked about for 15 minutes of its own', () => {
    const seen = new Map<string, number>();
    expect(nextRefresh([variable('a', 'current')], seen, null, 0)).toBeNull();
    expect(nextRefresh([variable('a', 'waiting')], seen, null, 0)).toBe(WAITING_REFRESH_MS);
    // Answers that failed meanwhile leave the list as it was; asked again, it is still on its way.
    expect(nextRefresh([variable('a', 'waiting')], seen, null, 14 * MINUTE)).toBe(WAITING_REFRESH_MS);
    expect(nextRefresh([variable('a', 'waiting')], seen, null, 16 * MINUTE)).toBeNull();
    // A newer publication gets its own 15 minutes, not what is left of the one before.
    expect(nextRefresh([variable('a', 'waiting'), variable('b', 'waiting')], seen, null, 16 * MINUTE)).toBe(WAITING_REFRESH_MS);
    // A retraction of the same variable is on its way anew.
    expect(nextRefresh([variable('a', 'retracting')], seen, null, 17 * MINUTE)).toBe(WAITING_REFRESH_MS);
    // What arrived is forgotten.
    expect(nextRefresh([variable('a', 'retracted')], seen, null, 18 * MINUTE)).toBeNull();
    expect(seen.size).toBe(0);
  });

  test('while the network does not answer, the list is asked again for 15 minutes', () => {
    const seen = new Map<string, number>();
    const unknown = [variable('a', 'unknown')];
    expect(nextRefresh(unknown, seen, 0, 0)).toBe(NETWORK_RETRY_MS);
    expect(nextRefresh(unknown, seen, 0, 15 * MINUTE)).toBe(NETWORK_RETRY_MS);
    expect(nextRefresh(unknown, seen, 0, 16 * MINUTE)).toBeNull();
    // Something on its way is asked about sooner.
    expect(nextRefresh([variable('b', 'waiting')], seen, 0, MINUTE)).toBe(WAITING_REFRESH_MS);
    expect(nextRefresh(null, new Map(), null, 0)).toBeNull();
  });
});

describe('normalizeModelOptions', () => {
  test('keeps the backend default and falls back when the response is empty', () => {
    const options = normalizeModelOptions({
      default_model_provider: 'psnc',
      providers: { psnc: { label: 'PSNC', default_model_name: 'B', model_names: ['A', 'B', 'B'] } },
    });
    expect(options.defaultProvider).toBe('psnc');
    expect(options.providers.psnc).toEqual({ label: 'PSNC', default_model_name: 'B', model_names: ['A', 'B'] });
    expect(Object.keys(normalizeModelOptions({}).providers)).toEqual(['psnc']);
  });
});

describe('the I-ADOPT model views', () => {
  test('lists components with their kind and recognises vocabulary links', async () => {
    const parsed = await variable();
    const items = listComponents(parsed);
    expect(items.map((item) => [item.kind, item.label])).toEqual([
      ['var', 'Daily mean dissolved oxygen'],
      ['prop', 'mass concentration'],
      ['ooi', 'oxygen'],
      ['mat', 'sea water'],
      ['con', 'dissolved'],
    ]);
    expect(describeLink(parsed.getProperty())).toMatchObject({ source: 'QUDT', name: 'MassConcentration' });
    expect(describeLink(parsed.getObjectOfInterest())).toMatchObject({ source: 'Wikidata', name: 'Q629' });
    expect(describeLink(parsed.getMatrix()).source).toBe('Local');
  });

  test('takes any web address a person sets as a link, and text that no browser can open as none', async () => {
    const matrix = (await variable()).getMatrix()!;
    const linkTo = (iri: string) => {
      applyEdit(matrix, { label: 'sea water', iri, comment: '' });
      return describeLink(matrix);
    };
    expect(linkTo('http://vocab.nerc.ac.uk/collection/P07/current/CFSN0335/')).toMatchObject({ source: 'External', name: 'CFSN0335' });
    expect(linkSourceName(linkTo('https://purl.obolibrary.org/obo/ENVO_00002149'))).toBe('purl.obolibrary.org');
    for (const text of ['ENVO_00002149', 'wd:Q183', 'https://', 'https://example.org/sea water']) {
      expect(linkTo(text).source, text).toBe('Unresolvable');
    }
  });

  test('maps layout box classes to kinds, including system parts', () => {
    expect(kindOfBoxClass('variable variable')).toBe('var');
    expect(kindOfBoxClass('statmod statisticalmodifier')).toBe('stat');
    expect(kindOfBoxClass('entity contextobject')).toBe('ctx');
    expect(kindOfBoxClass('system matrix')).toBe('mat');
    expect(kindOfBoxClass('entity ooi')).toBe('ooi');
  });
});

describe('editing', () => {
  test('edits fields, turns an entity into a system and back, and adds or deletes parts', async () => {
    const parsed = await variable();
    const matrix = parsed.getMatrix() as Entity;

    expect(applyEdit(parsed, { label: 'Renamed', iri: parsed.getIri() ?? '', comment: '' })).toEqual({ comp: parsed, label: '', comment: null });
    expect(parsed.getLabel()).toBe('Renamed');

    applyEdit(matrix, { label: 'sea water', iri: '', comment: 'the matrix' }, { shape: 'asym', pairIndex: 1 });
    expect(matrix.isBlank()).toBe(true);
    expect(matrix.getComment()).toBe('the matrix');
    expect(shapeOf(matrix)).toEqual({ shape: 'asym', pairIndex: 1 });
    applyEdit(matrix, { label: 'sea water', iri: '', comment: '' }, { shape: 'simple', pairIndex: 0 });
    expect(matrix.isSystem()).toBe(false);

    expect(addableToVariable(parsed)).toEqual(['ContextObject', 'StatisticalModifier']);
    const constraint = addConstraint(matrix, { label: 'at 10 m depth', iri: '', comment: '' });
    expect(matrix.getConstraints()).toContain(constraint);

    expect(canDelete(parsed.getObjectOfInterest())).toBe(false);
    expect(canDelete(matrix)).toBe(true);
    deleteComponent(matrix);
    expect(parsed.getMatrix()).toBeUndefined();
    expect(parsed.getConstraints().map((item) => item.getLabel())).toEqual(['dissolved']);
  });

  test('gives same-named parts of two systems their own review keys', async () => {
    const parsed = await variable();
    applyEdit(parsed.getObjectOfInterest() as Entity, { label: 'oxygen', iri: '', comment: '' }, { shape: 'sym', pairIndex: 0 });
    applyEdit(parsed.getMatrix() as Entity, { label: 'sea water', iri: '', comment: '' }, { shape: 'sym', pairIndex: 0 });
    const keys = listComponents(parsed).map((item) => item.key);
    // Both systems got blank "Component 1" and "Component 2" parts.
    expect(keys).toHaveLength(9);
    expect(new Set(keys).size).toBe(keys.length);
    // The same Turtle gives the same keys again, so checks survive a re-parse.
    const [again] = await extract(TTL);
    expect(listComponents(again).map((item) => item.key)).toEqual(listComponents(await variable()).map((item) => item.key));
  });

  test('writes labels with quotes, backslashes and line breaks as valid Turtle', async () => {
    const parsed = await variable();
    applyEdit(parsed.getMatrix() as Entity, { label: '2" soil \\ depth', iri: '', comment: 'line one\nsaid "two"' });
    const quads: Array<{ object: { value: string } }> = new Parser().parse(toTurtle(parsed));
    const literals = quads.map((quad) => quad.object.value);
    expect(literals).toContain('2" soil \\ depth');
    expect(literals).toContain('line one\nsaid "two"');
  });
});
