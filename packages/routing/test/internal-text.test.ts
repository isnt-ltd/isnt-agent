import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LOCAL_POLICY,
  MemoryRoutingJournal,
  OpenAIResponsesAdapter,
  planRoute,
  runRoutedTurn,
} from '../src/index.ts';
import type {
  BackendProfile,
  ModelRoute,
  OpenAIResponsesTransport,
  RoutingPolicy,
  TurnInput,
} from '../src/index.ts';

const profile: BackendProfile = {
  protocol: 'openai-responses',
  deployment: 'approved-test-deployment',
  models: ['fixture-model'],
  capabilities: ['text'],
  internalText: true,
  limits: {
    maxInputChars: 10_000,
    maxOutputTokens: 256,
    maxImages: 0,
    maxImageBytes: 0,
    maxTools: 0,
    maxSchemaBytes: 0,
  },
};
const route: ModelRoute = {
  id: 'approved-test',
  provider: 'openai',
  model: 'fixture-model',
  configVersion: '1',
  network: true,
  capabilities: ['text'],
  allowedDataClasses: ['internal'],
  quality: 1,
  expectedLatencyMs: 100,
  inputUsdPerMillion: 0,
  outputUsdPerMillion: 0,
  backend: profile,
};
const policy: RoutingPolicy = {
  ...LOCAL_POLICY,
  version: 'approved-internal-test',
  allowedDataClasses: ['internal'],
  allowedProviderIds: ['openai', 'other'],
  allowNetwork: true,
  internalTextProviderId: 'openai',
};
const input: TurnInput = {
  turnId: 'internal-fixture',
  messages: [
    { role: 'user', content: 'Synthetic test text classified internal.', dataClass: 'internal' },
  ],
};
const { internalText: _privateCapability, ...defaultProfile } = profile;

async function consume<T>(stream: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test('internal text requires policy, the exact provider and an explicit text-only backend', () => {
  assert.equal(planRoute(input, [route], policy).candidates[0]?.route.id, route.id);
  assert.throws(() => planRoute(input, [route], LOCAL_POLICY), /data_class_denied/);
  assert.throws(
    () => planRoute(input, [route], { ...policy, internalTextProviderId: undefined }),
    /invalid_policy/,
  );
  assert.throws(
    () => planRoute(input, [{ ...route, provider: 'other' }], policy),
    /no_eligible_model/,
  );
  assert.throws(
    () => planRoute(input, [{ ...route, backend: defaultProfile }], policy),
    /no_eligible_model/,
  );
  assert.throws(
    () =>
      planRoute(
        input,
        [{ ...route, backend: { ...profile, limits: { ...profile.limits, maxTools: 1 } } }],
        policy,
      ),
    /invalid_backend_profile/,
  );
  assert.throws(
    () =>
      planRoute(
        { ...input, tools: [{ name: 'fixture', parameters: { type: 'object' } }] },
        [route],
        policy,
      ),
    /data_class_denied/,
  );
  assert.throws(
    () => planRoute(input, [route], { ...policy, allowedDataClasses: ['restricted'] }),
    /invalid_policy/,
  );
});

test('the adapter denies internal text by default and replay respects provider approval', async () => {
  let calls = 0;
  const transport: OpenAIResponsesTransport = {
    async create(request) {
      calls++;
      assert.equal(request.store, false);
      assert.equal(request.tools, undefined);
      return (async function* () {
        yield { type: 'response.output_text.delta', delta: 'fixture output' };
        yield { type: 'response.completed' };
      })();
    },
  };
  await assert.rejects(
    consume(
      new OpenAIResponsesAdapter(transport, { profile: defaultProfile }).stream(input, route),
    ),
    /data_class_denied/,
  );
  const journal = new MemoryRoutingJournal();
  const options = {
    input,
    policy,
    catalog: [route],
    adapters: [new OpenAIResponsesAdapter(transport, { profile })],
    journal,
  };
  const proved = await consume(runRoutedTurn(options));
  assert.equal(proved.at(-1)?.type, 'completed');
  assert.equal(calls, 1);
  assert.deepEqual(await consume(runRoutedTurn(options)), proved);
  await assert.rejects(
    consume(runRoutedTurn({ ...options, policy: { ...policy, internalTextProviderId: 'other' } })),
    /data_class_denied/,
  );
  assert.equal(calls, 1);
});
