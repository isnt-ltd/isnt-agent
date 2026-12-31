import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApi, MemoryStore, TurnRunner } from '@isntltd/server';
import { CONTRACT_VERSION } from '@isntltd/contracts';
import { runClient } from '@isntltd/contracts/shared-run';
import { createManifest } from '@isntltd/cli';
import { createLocalTools, createSyntheticToolCalls } from '@isntltd/tools';
import { createTelemetry } from '@isntltd/telemetry';
import { createLocalJsonlSink } from '@isntltd/telemetry/node';
import { gradeOutput, localBase } from '@isntltd/evals';

assert.equal(createManifest({ name: 'stock', chat: true, review: false }).features.chat, true);
assert.equal(CONTRACT_VERSION, 2);
assert.equal(typeof runClient, 'function');
assert.equal(typeof createLocalJsonlSink, 'function');
assert.throws(() => localBase('https://example.com'));
const tools = createLocalTools();
const lookup = createSyntheticToolCalls().lookup;
assert.equal(
  (await tools.execute(lookup, { privacy: { allowLocalProcessing: true, dataClass: 'synthetic' } }))
    .status,
  'ok',
);
assert.equal(
  (
    await tools.execute(lookup, {
      privacy: { allowLocalProcessing: false, dataClass: 'restricted' },
    })
  ).status,
  'error',
);
const store = new MemoryStore();
const runner = new TurnRunner(store, { telemetry: createTelemetry() });
const api = createApi({ store, runner, pollMs: 2 });
api.listen(0, '127.0.0.1');
try {
  await once(api, 'listening');
  const address = api.address();
  assert(address && typeof address !== 'string');
  const base = localBase('http://127.0.0.1:' + address.port);
  const post = async (path: string, body: object) => {
    const result = await fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert(result.ok, 'HTTP ' + result.status);
    return (await result.json()) as { id: string };
  };
  const { id } = await post('/api/sessions', {});
  const request = { requestId: 'sample', message: 'Synthetic stock count' };
  const turn = await post('/api/sessions/' + id + '/turns', request);
  const stream = await fetch(base + '/api/turns/' + turn.id + '/events', {
    signal: AbortSignal.timeout(10000),
  });
  const check = gradeOutput(
    { id: 'stock', input: request.message, required: ['completed'], forbidden: ['event: error'] },
    await stream.text(),
  );
  assert(check.pass, check.detail);
  assert.equal((await post('/api/sessions/' + id + '/turns', request)).id, turn.id);
} finally {
  api.closeAllConnections();
  api.close();
}
