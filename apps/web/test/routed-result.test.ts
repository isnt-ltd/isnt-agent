import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RoutedResult } from '@isnt/contracts';
import { createHttpClient } from '../src/client/api.ts';
import { AgentSessionController } from '../src/client/controller.ts';
import { Turn } from '../src/components/AgentWorkspace.tsx';

const cases: [RoutedResult, string][] = [
  [{ kind: 'structured', value: { total: 17 } }, 'Structured response'],
  [{ kind: 'refusal', reason: '<unsafe>missing evidence' }, 'Request declined'],
  [
    { kind: 'tool-calls', calls: [{ id: 'a', name: 'lookup', arguments: '{"key":"sample"}' }] },
    'Proposed tool calls'
  ]
];
for (const [result, title] of cases) {
  test(title + ' survives stream completion and session restoration', async () => {
    let completed = false;
    const fetcher: typeof fetch = async (url) => {
      if (String(url).includes('/events?after=0')) {
        completed = true;
        return new Response(
          'id: 1\nevent: completed\ndata: ' + JSON.stringify({ status: 'completed', result }) + '\n\n',
          {
            headers: { 'Content-Type': 'text/event-stream' }
          }
        );
      }
      assert.equal(url, '/api/sessions/session');
      return Response.json({
        id: 'session',
        turns: [
          {
            id: 'turn',
            requestId: 'request',
            message: 'test',
            output: 'provisional model text',
            ...(completed ? { status: 'completed', result } : { status: 'running' })
          }
        ]
      });
    };
    const client = createHttpClient({ fetch: fetcher });
    const controller = new AgentSessionController(client, {
      load: () => ({ sessionId: 'session' }),
      save() {},
      clear() {}
    });
    try {
      await controller.start();
      for (let n = 0; n < 100 && controller.getSnapshot().phase === 'streaming'; n++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const streamed = controller.getSnapshot().turns[0];
      assert.equal(streamed.status, 'completed');
      const restored = (await client.getSession('session')).turns[0];
      for (const turn of [streamed, restored]) {
        assert.deepEqual(turn.result, result);
        const html = renderToStaticMarkup(
          createElement(Turn, {
            turn,
            reviewEnabled: true,
            canReview: true,
            reviewPending: false,
            onReview: async () => {}
          })
        );
        assert.ok(html.includes(title));
        assert.doesNotMatch(html, /<button|No response text|provisional model text|<unsafe>/);
        if (result.kind === 'refusal') assert.match(html, /&lt;unsafe&gt;missing evidence/);
        if (result.kind === 'tool-calls') assert.match(html, /lookup/);
        if (result.kind === 'structured') assert.match(html, /17/);
      }
    } finally {
      controller.disconnect();
    }
  });
}

test('an unknown terminal result cannot silently become a successful text turn', async () => {
  const client = createHttpClient({
    fetch: async () =>
      Response.json({
        id: 's',
        turns: [
          {
            id: 't',
            requestId: 'r',
            message: 'test',
            output: '',
            status: 'completed',
            result: { kind: 'execute' }
          }
        ]
      })
  });
  await assert.rejects(client.getSession('s'), /invalid_routed_result/);
});
