import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AgentWorkspace } from '@isntltd/react';
import {
  createBrowserSessionStorage,
  createHttpClient,
  streamTurnEvents,
} from '@isntltd/react/client';
import { OperatorConsole, OperatorError, ReviewPanel } from '@isntltd/react/operator';
import { ScopedWorkspace } from '@isntltd/react/scoped';

const render = (component, props) => renderToStaticMarkup(createElement(component, props));
const client = createHttpClient({
  baseUrl: 'https://example.invalid/api',
  fetch: async () => {
    throw new Error('Rendering should not fetch');
  },
});

assert.match(
  render(AgentWorkspace, {
    client,
    storage: createBrowserSessionStorage(),
    title: 'Installed chat workspace',
  }),
  /Installed chat workspace/,
);

const operator = { async getSnapshot() {} };
assert.match(render(OperatorConsole, { client: operator }), /Loading operator workspace/);
assert.match(
  render(ReviewPanel, {
    client: operator,
    authorization: {
      canReview: false,
      source: 'configured',
      reason: 'Observer identity',
    },
    review: {
      status: 'pending',
      comparisons: [],
      fields: [
        {
          id: 'title',
          label: 'Fixture title',
          kind: 'text',
          current: { kind: 'text', value: 'Before review' },
          suggested: { kind: 'text', value: 'After review' },
          evidence: [],
        },
      ],
    },
  }),
  /Read-only review access.+After review/,
);
assert.equal(new OperatorError('conflict', 'Review changed').code, 'conflict');

// Provide the location that a browser supplies during the scoped workspace's initial render.
globalThis.location = new URL('https://example.invalid/runs');
try {
  assert.match(
    render(ScopedWorkspace, { builtins: false }),
    /Welcome to your workspace.+Access token/,
  );
} finally {
  delete globalThis.location;
}

const events = [];
await streamTurnEvents({
  url: 'https://example.invalid/events',
  after: 2,
  signal: new AbortController().signal,
  async fetch(url) {
    assert.equal(new URL(url).searchParams.get('after'), '2');
    return new Response(
      'id: 3\nevent: delta\ndata: {"text":"Hello"}\n\n' +
        'id: 4\nevent: completed\ndata: {"status":"completed"}\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } },
    );
  },
  onConnection() {},
  onEvent(event) {
    events.push(event);
  },
});
assert.deepEqual(events, [
  { id: 3, event: 'delta', data: { text: 'Hello' } },
  { id: 4, event: 'completed', data: { status: 'completed' } },
]);

for (const [sheet, selector] of [
  ['styles.css', '.ia-workbench'],
  ['operator.css', '.io-operator'],
  ['scoped.css', '.sr-shell'],
]) {
  const url = new URL(import.meta.resolve('@isntltd/react/' + sheet));
  const css = await readFile(url, 'utf8');
  assert.ok(css.includes(selector));
  const assetPaths = [...css.matchAll(/url\(['"]?(\.\/assets\/[^)'"]+)['"]?\)/g)];
  if (sheet === 'scoped.css') assert.equal(assetPaths.length, 5);
  for (const [, asset] of assetPaths) {
    const bytes = await readFile(new URL(asset, url));
    if (asset.endsWith('.woff2')) {
      assert.equal(bytes.subarray(0, 4).toString(), 'wOF2');
    } else {
      assert.match(bytes.toString(), /<svg\b/);
    }
  }
}

console.log('React package renders chat, operator, review and scoped workspaces and streams SSE.');
