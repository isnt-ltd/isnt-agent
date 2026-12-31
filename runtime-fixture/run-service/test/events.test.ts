import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunApi } from '../src/api';
import type { RunService } from '../src/service';

test('SSE drains a terminal event committed after a page read and replays stable cursors', async (t) => {
  const id = '11111111-1111-4111-8111-111111111111';
  const events = [{ id: '1', type: 'admitted' }];
  let terminal = false,
    commitAfterPage = true;
  const service = {
    snapshot: async () => ({ status: terminal ? 'succeeded' : 'running', terminal }),
    store: {
      db: {
        query: async (sql: string, params: unknown[]) => {
          if (sql.includes('max(id)')) return { rows: [{ last: events.at(-1)!.id }] };
          assert(sql.includes('ORDER BY id LIMIT 100'));
          const rows = events.filter((event) => Number(event.id) > Number(params[1])).slice(0, 100);
          // Materialize the page, then commit the terminal transition before the
          // caller continues. Reading state after this page used to lose event 2.
          if (commitAfterPage) {
            commitAfterPage = false;
            events.push({ id: '2', type: 'finished' });
            terminal = true;
          }
          return { rows };
        },
      },
    },
  } as unknown as RunService;
  const server = createRunApi(service);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/v1/runs/${id}/events`;
  const read = async (suffix = '', lastEventId?: string) => {
    const response = await fetch(url + suffix, {
      headers: {
        'x-fixture-identity': 'runner-a',
        ...(lastEventId ? { 'last-event-id': lastEventId } : {}),
      },
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    return response.text();
  };
  const first = await read();
  assert.deepEqual(
    [...first.matchAll(/^id: (\d+)$/gm)].map((match) => match[1]),
    ['1', '2'],
  );
  assert(first.includes(JSON.stringify({ runId: id, type: 'finished' })));
  const replay = await read('?after=1');
  assert.deepEqual(
    [...replay.matchAll(/^id: (\d+)$/gm)].map((match) => match[1]),
    ['2'],
  );
  assert.equal(
    await read('?after=0', '2'),
    '',
    'Last-Event-ID takes precedence and does not duplicate drained events',
  );
});
