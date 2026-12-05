import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { toast } from 'sonner';

/*
 * A run that PSNC could not answer goes on with the same model on OpenRouter (the backend's
 * pipeline.fallback_route). The stream says so, and the run panel names the model that answered,
 * not the one that was asked for. No request reaches a real API.
 */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const user = { id: 1, username: 'reader', display_name: 'Local reader', roles: ['user'] };
const NOTE = "[PSNC can't be reached for now, so qwen/qwen3.8-27b on OpenRouter answers instead.]\n\n";

let unmount: (() => void) | null = null;
/** What the final event names as the model that answered; nothing, as from a backend before the fallback. */
let answered: { model_provider?: string; model_name?: string } = {};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  answered = {};
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = new URL(String(url), window.location.href).pathname;
    if (path === '/api/auth/me') return json({ user, auth_enabled: true });
    if (path === '/api/auth/me/orcids') return json({ orcids: [] });
    if (path === '/api/events') return json({ status: 'ok' });
    if (path === '/api/model-options') {
      return json({ default_model_provider: 'psnc', providers: { psnc: { label: 'PSNC', default_model_name: 'Qwen3.8-27B', model_names: ['Qwen3.8-27B'] } } });
    }
    if (path === '/api/nanopub/preparation-options') return json({ conforms_to_uri: 'https://w3id.org/iadopt/ont/Variable', created_with_label: 'x' });
    if (path === '/api/catalogue/lookup') return json({ detail: 'Not part of this test.' }, 503);
    if (path === '/api/decompose/stream') {
      const result = {
        raw_llm_output: `${NOTE}{}`, parsed_json: {}, schema_valid: true, validation_errors: [], enriched_json: {}, ttl: '',
        record_id: null, ...answered,
      };
      const lines = [{ type: 'raw_delta', delta: NOTE }, { type: 'raw_delta', delta: '{}' }, { type: 'final', data: result }];
      return new Response(lines.map((line) => JSON.stringify(line)).join('\n'), { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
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

async function decompose() {
  await userEvent.fill(page.getByLabelText('Variable definition'), 'Dissolved oxygen in lake water');
  await page.getByRole('button', { name: /^Decompose/ }).click();
}

test('a run PSNC could not answer names the fallback model that did', async () => {
  answered = { model_provider: 'openrouter', model_name: 'qwen/qwen3.8-27b' };
  await mountApp();
  await decompose();
  const run = page.getByRole('region', { name: 'Run' });
  await expect.element(run.getByText('qwen/qwen3.8-27b on OPENROUTER')).toBeVisible();
});

test('without a model named in the answer, the run panel names the one asked for', async () => {
  await mountApp();
  await decompose();
  const run = page.getByRole('region', { name: 'Run' });
  await expect.element(run.getByText('Qwen3.8-27B on PSNC')).toBeVisible();
});
