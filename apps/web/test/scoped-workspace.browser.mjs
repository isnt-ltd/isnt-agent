// Build in memory. Every HTTP request is intercepted before leaving Chromium.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolve } from 'node:path';
import { chromium } from 'playwright';
import { build } from 'vite';

const root = resolve(import.meta.dirname, '..');
const region = { id: 'region-check@1', digest: 'a'.repeat(64) };
const capability = { id: 'update@1', digest: 'b'.repeat(64) };
const runId = '11111111-1111-4111-8111-111111111111';
const origin = 'http://127.0.0.1:8181';
async function bundle(example, stock = false) {
  const input = resolve(
    root,
    example || stock ? 'src/shared-run/main.tsx' : 'test/scoped-workspace-entry.tsx',
  );
  const result = await build({
    root,
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: {
      'import.meta.env.VITE_ISNT_EXAMPLE_REGION_PIN': JSON.stringify(
        example ? JSON.stringify(region) : '',
      ),
    },
    esbuild: { jsx: 'automatic' },
    build: { write: false, minify: false, rollupOptions: { input } },
  });
  return result.output;
}

for (const variant of ['region', 'capability', 'stock']) {
  const example = variant === 'region',
    stock = variant === 'stock';
  test(variant + ' scoped submission surface', async (t) => {
    const files = await bundle(example, stock);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    let role = 'runner';
    let capabilityConfirmed = false;
    const requests = [];
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/*', async (route) => {
      const request = route.request(),
        url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      const path = url.pathname;
      const asset = files.find((file) => '/' + file.fileName === path);
      if (asset?.type === 'asset' && /\.(?:woff2|svg)$/.test(path))
        return route.fulfill({
          contentType: path.endsWith('.woff2') ? 'font/woff2' : 'image/svg+xml',
          body: Buffer.from(asset.source),
        });
      if (path === '/shared-run.html')
        return route.fulfill({
          contentType: 'text/html',
          body: '<div id="shared-run-root"></div>',
        });
      if (path === '/v1/session')
        return route.fulfill({
          json: {
            version: 1,
            principal: { tenantId: 'example', actorId: 'fixture', role },
            expiresAt: Date.now() + 60000,
            deliveryRuntime: 'controlled',
          },
        });
      if (path === '/v1/runs' && request.method() === 'GET')
        return route.fulfill({
          json: {
            runs:
              requests.length < 4
                ? []
                : example
                  ? [
                      {
                        id: runId,
                        definition: 'document-report@1',
                        module: region,
                        status: 'queued',
                      },
                      {
                        id: '22222222-2222-4222-8222-222222222222',
                        definition: 'document-report@1',
                        module: { ...region, digest: 'e'.repeat(64) },
                        status: 'queued',
                      },
                    ]
                  : [
                      {
                        id: runId,
                        definition: 'reviewed-capability@1',
                        status: capabilityConfirmed ? 'succeeded' : 'unknown_external_result',
                      },
                    ],
          },
        });
      if (path === '/v1/runs' && request.method() === 'POST') {
        requests.push(request.postDataJSON());
        if (requests.length === 1) return route.abort();
        if (requests.length === 2) return route.fulfill({ status: 403, json: { error: 'denied' } });
        if (requests.length === 3) return route.fulfill({ status: 409, json: { error: 'stale' } });
        return route.fulfill({ status: 202, json: { version: 1, id: runId } });
      }
      if (path === '/v1/runs/' + runId)
        return route.fulfill({
          json: {
            version: 1,
            id: runId,
            definition: example ? 'document-report@1' : 'reviewed-capability@1',
            status: example
              ? 'queued'
              : capabilityConfirmed
                ? 'succeeded'
                : 'unknown_external_result',
            terminal: capabilityConfirmed,
            ...(example
              ? { module: region }
              : capabilityConfirmed
                ? {
                    outcome: {
                      kind: 'effect-receipt',
                      receipt: {
                        kind: 'capability-receipt',
                        operationId: 'operation',
                        tenantId: 'example',
                        proposalDigest: 'c'.repeat(64),
                        capability,
                        evidence: { note: 'North' },
                      },
                    },
                  }
                : {}),
          },
        });
      if (path === '/v1/runs/' + runId + '/events')
        return route.fulfill({ contentType: 'text/event-stream', body: '' });
      return route.abort();
    });
    await page.goto(origin + '/shared-run.html?mode=scoped');
    const css = files.find((f) => f.fileName.endsWith('.css'));
    await page.addStyleTag({ content: css.source });
    await page.addScriptTag({ type: 'module', content: files.find((f) => f.isEntry).code });
    async function connect() {
      await page.getByLabel('Access token').fill('a'.repeat(43));
      await page.getByRole('button', { name: 'Connect', exact: true }).click();
      await page.getByRole('button', { name: 'Disconnect' }).waitFor();
    }
    await connect();
    const loadedFonts = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts]
        .filter((font) => font.status === 'loaded')
        .map((font) => font.family);
    });
    assert(loadedFonts.includes('InstrumentSans'));
    assert(loadedFonts.includes('SpaceGrotesk'));
    assert.equal(await page.getByText(/simulated workflow delivery|local demo/i).count(), 0);
    if (stock) {
      await page.getByLabel('Proposed value').waitFor();
      await page.getByLabel('Notice name').waitFor();
      await page.getByRole('button', { name: 'Use an example notice' }).click();
      assert.equal(await page.getByLabel('Notice name').inputValue(), 'supplier-notice');
      assert.equal(
        await page.getByLabel('What the notice says').inputValue(),
        'Record: record-001\nObserved value: 12 boxes',
      );
      assert.equal(requests.length, 0);
      assert.equal(await page.getByLabel('Region', { exact: true }).count(), 0);
      return;
    }
    const label = example ? 'Region' : 'Update';
    const title = example ? 'Check the recorded region' : 'Update the inventory note';
    const form = page.getByRole('form', { name: title, exact: true });
    await form.getByRole('heading', { name: title }).waitFor();
    await form
      .getByText(
        example
          ? 'Enter a region to see whether it matches the saved region.'
          : 'Enter a new note for this asset.',
        { exact: true },
      )
      .waitFor();
    await form
      .getByText(
        example
          ? 'Submit a read-only report. No records will change.'
          : 'Another person must approve this change.',
        { exact: true },
      )
      .waitFor();
    const field = form.getByLabel(label, { exact: true });
    await field.fill('North');
    assert.equal(await page.getByLabel('Proposed value').count(), 0);
    assert.equal(await page.getByLabel('Notice name').count(), 0);
    const submit = form.getByRole('button', {
      name: example ? 'Run report' : 'Send for review',
      exact: true,
    });
    for (const message of [
      'Retry the same action safely',
      'Action is not permitted',
      'Request conflicted',
      example ? 'Queued' : 'Needs follow-up',
    ]) {
      await submit.click();
      await page.getByText(message, { exact: false }).first().waitFor();
    }
    if (!example) {
      await page
        .locator('article.sr-result')
        .getByRole('heading', { name: 'Proposed change', exact: true })
        .waitFor();
      capabilityConfirmed = true;
      await page.getByRole('button', { name: 'Refresh task', exact: true }).click();
      await page.getByText('Completed', { exact: true }).waitFor();
    }
    await page
      .locator('article.sr-result')
      .getByRole('heading', { name: title, exact: true })
      .waitFor();
    await page.getByRole('list', { name: 'Task list' }).getByText(title, { exact: true }).waitFor();
    if (example)
      await page
        .getByRole('list', { name: 'Task list' })
        .getByText('Region check', { exact: true })
        .waitFor();
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[1], requests[0]);
    assert.equal(new Set(requests.map((x) => x.requestId)).size, 3);
    for (const { requestId, ...payload } of requests) {
      assert.match(requestId, /^[a-f0-9-]{36}$/);
      assert.deepEqual(
        payload,
        example
          ? {
              version: 1,
              workflow: 'document-report',
              input: { module: region, sourceId: 'region', text: 'North' },
            }
          : {
              version: 1,
              workflow: 'reviewed-capability',
              input: { capability, resource: { id: 'asset' }, args: { note: 'North' } },
            },
      );
    }
    const details = page.locator('details.sr-technical');
    assert.equal(await details.evaluate((node) => node.open), false);
    assert.equal((await page.locator('body').innerText()).includes(runId), false);
    await details.locator('summary').click();
    assert.equal(await details.getByText(runId, { exact: true }).isVisible(), true);
    await details.locator('summary').click();
    assert.equal(await field.inputValue(), '');
    assert.equal(new URL(page.url()).searchParams.get('run'), runId);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    role = 'reviewer';
    await connect();
    await page.getByRole('heading', { name: 'Team tasks' }).waitFor();
    await page
      .locator('article.sr-result')
      .getByRole('heading', { name: title, exact: true })
      .waitFor();
    assert.equal(await field.count(), 0);
    assert.equal(await submit.count(), 0);
    assert.equal(requests.length, 4);
    assert.deepEqual(errors, []);
  });
}
