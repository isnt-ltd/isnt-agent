import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  openAiVisionDecider,
  reviewPoolCandidate,
  type VisionDecision,
  type VisionDecider,
} from '../server/vision.ts';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRdcAAAAASUVORK5CYII=',
  'base64',
);
const signal = new AbortController().signal;
const noRead = async () => assert.fail('Unexpected supplemental image request');

test('a clear candidate completes with one model call', async () => {
  const result = await reviewPoolCandidate({
    initial: png,
    signal,
    readView: noRead,
    decide: async (views, suppliedSignal) => {
      assert.equal(suppliedSignal, signal);
      assert.deepEqual(views, [{ view: 'initial', image: png }]);
      return { action: 'pool', reason: 'Centered pool with defined edges.' };
    },
  });
  assert.deepEqual(result, {
    verdict: 'pool',
    reason: 'Centered pool with defined edges.',
    steps: [{ action: 'pool', reason: 'Centered pool with defined edges.' }],
    calls: 1,
  });
});

test('requesting both supplemental views is bounded to three calls', async () => {
  for (const order of [
    ['wide', 'older'],
    ['older', 'wide'],
  ] as const) {
    const requested: string[] = [];
    const decisionActions = [...order, 'not_pool'] as const;
    const result = await reviewPoolCandidate({
      initial: png,
      signal,
      readView: async (view, suppliedSignal) => {
        assert.equal(suppliedSignal, signal);
        requested.push(view);
        return png;
      },
      decide: async (views) => {
        assert.deepEqual(
          views.map(({ view }) => view),
          ['initial', ...requested],
        );
        return { action: decisionActions[requested.length], reason: 'Visual observation.' };
      },
    });
    assert.deepEqual(requested, order);
    assert.equal(result.verdict, 'not_pool');
    assert.equal(result.calls, 3);
    assert.deepEqual(
      result.steps.map(({ action }) => action),
      decisionActions,
    );
  }
});

test('uncertain evidence and unavailable crops remain legitimate uncertain results', async () => {
  const result = await reviewPoolCandidate({
    initial: png,
    signal,
    readView: noRead,
    decide: async () => ({ action: 'uncertain', reason: 'Deep shadow over the center.' }),
  });
  assert.equal(result.verdict, 'uncertain');
  assert.equal(result.calls, 1);

  const missing = await reviewPoolCandidate({
    initial: png,
    signal,
    readView: async () => null,
    decide: async () => ({ action: 'older', reason: 'Need historical context.' }),
  });
  assert.equal(missing.verdict, 'uncertain');
  assert.match(missing.reason, /older aerial view is unavailable/);
  assert.equal(missing.calls, 1);
});

test('malformed decisions, repeated requests and provider failures reject', async () => {
  for (const decision of [
    { action: 'yes', reason: 'Observation.' },
    { action: 'pool', reason: '' },
    { action: 'pool', reason: 'x'.repeat(241) },
    { action: 'pool', reason: 'a\nb' },
    { action: 'pool', reason: 'Pool.', extra: 'unrequested' },
  ]) {
    await assert.rejects(
      reviewPoolCandidate({
        initial: png,
        signal,
        readView: noRead,
        decide: async () => decision as VisionDecision,
      }),
      /Invalid aerial vision decision/,
    );
  }
  let reads = 0;
  await assert.rejects(
    reviewPoolCandidate({
      initial: png,
      signal,
      readView: async () => {
        reads++;
        return png;
      },
      decide: async () => ({ action: 'wide', reason: 'Need context.' }),
    }),
    /unavailable decision step/,
  );
  assert.equal(reads, 1);
  const fail: VisionDecider = async () => {
    throw new Error('simulated failure');
  };
  await assert.rejects(
    reviewPoolCandidate({ initial: png, signal, readView: noRead, decide: fail }),
    /simulated failure/,
  );
});

test('abort prevents further reads and model calls', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    reviewPoolCandidate({
      initial: png,
      signal: controller.signal,
      readView: noRead,
      decide: async () => assert.fail('Model called after abort'),
    }),
    { name: 'AbortError' },
  );

  const during = new AbortController();
  await assert.rejects(
    reviewPoolCandidate({
      initial: png,
      signal: during.signal,
      readView: noRead,
      decide: async () => {
        during.abort();
        return { action: 'wide', reason: 'Need context.' };
      },
    }),
    { name: 'AbortError' },
  );
});

function completed(value: unknown): object {
  return {
    status: 'completed',
    output: [
      {
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify(value) }],
      },
    ],
  };
}

test('OpenAI transport sends only labelled crops to the pinned model with strict output', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(init.signal, signal);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-key');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'gpt-5.4-mini-2026-03-17');
    assert.equal(body.store, false);
    assert.deepEqual(body.reasoning, { effort: 'none' });
    assert.match(body.instructions, /exact candidate/);
    assert.match(body.instructions, /older image cannot establish/);
    assert.equal(body.text.format.strict, true);
    assert.deepEqual(body.text.format.schema.properties.action.enum, [
      'pool',
      'not_pool',
      'uncertain',
    ]);
    assert.equal(body.text.format.schema.additionalProperties, false);
    assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.tool_choice, 'auto');
    assert.deepEqual(
      body.tools.map((tool: { name: string }) => tool.name),
      ['request_wide'],
    );
    assert.equal(body.tools[0].strict, true);
    assert.deepEqual(body.tools[0].parameters, {
      type: 'object',
      properties: { reason: { type: 'string', minLength: 1, maxLength: 240 } },
      required: ['reason'],
      additionalProperties: false,
    });
    const [message] = body.input;
    assert.deepEqual(Object.keys(message), ['role', 'content']);
    const [initialLabel, initialImage, olderLabel, olderImage] = message.content;
    assert.match(initialLabel.text, /exact image center/);
    assert.match(olderLabel.text, /Earlier imagery year/);
    for (const image of [initialImage, olderImage]) {
      assert.deepEqual(image, {
        type: 'input_image',
        image_url: 'data:image/png;base64,' + png.toString('base64'),
        detail: 'high',
      });
    }
    assert.equal(message.content.length, 4);
    return Response.json(
      completed({ action: 'uncertain', reason: 'Tree canopy obscures pool outline.' }),
    );
  });
  const decide = openAiVisionDecider('fixture-key');
  assert.deepEqual(
    await decide(
      [
        { view: 'initial', image: png },
        { view: 'older', image: png },
      ],
      signal,
    ),
    { action: 'uncertain', reason: 'Tree canopy obscures pool outline.' },
  );
});

function functionCall(name: string, args: unknown = { reason: 'More detail needed.' }) {
  return {
    type: 'function_call',
    name,
    arguments: JSON.stringify(args),
    status: 'completed',
    call_id: 'call_test_fixture',
  };
}

test('native tools request each supplemental view once, then the host requires a verdict', async (t) => {
  const chosen = ['wide', 'older'];
  const received: string[] = [];
  const reasoning = {
    type: 'reasoning',
    id: 'rs_fixture',
    summary: [{ type: 'summary_text', text: 'Synthetic reasoning.' }],
  };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.deepEqual(
      body.tools.map((tool: { name: string }) => tool.name),
      chosen.slice(calls).map((view) => 'request_' + view),
    );
    assert.equal(body.parallel_tool_calls, false);
    assert.equal(body.tool_choice, calls === 2 ? 'none' : 'auto');
    if (calls === 2) {
      calls++;
      return Response.json({
        ...completed({ action: 'pool', reason: 'Centered pool.' }),
        output: [
          reasoning,
          ...(completed({ action: 'pool', reason: 'Centered pool.' }) as { output: unknown[] })
            .output,
        ],
      });
    }
    return Response.json({
      status: 'completed',
      output: [reasoning, functionCall('request_' + chosen[calls++])],
    });
  });
  const result = await reviewPoolCandidate({
    initial: png,
    signal,
    decide: openAiVisionDecider('fixture-key'),
    readView: async (view) => {
      received.push(view);
      return png;
    },
  });
  assert.deepEqual(received, chosen);
  assert.equal(result.calls, 3);
  assert.equal(result.verdict, 'pool');
  assert.equal(calls, 3);
});

test('native tools reject mixed or repeated calls, unavailable views, and invalid typed output', async (t) => {
  const final = (completed({ action: 'pool', reason: 'Centered pool.' }) as { output: unknown[] })
    .output[0];
  const responses = [
    [functionCall('request_wide'), final],
    [functionCall('request_wide'), functionCall('request_wide')],
    [functionCall('request_older')],
    [functionCall('request_unknown')],
    [functionCall('request_wide', {})],
    [functionCall('request_wide', { reason: 'a'.repeat(241) })],
    [functionCall('request_wide', { reason: 'Context.', extra: 'unexpected' })],
    [{ ...functionCall('request_wide'), status: 'in_progress' }],
    [{ ...functionCall('request_wide'), arguments: 'not JSON' }],
    [
      { type: 'reasoning', id: 'rs_fixture', summary: [{ type: 'unknown', text: 'Invalid.' }] },
      final,
    ],
    (
      completed({ action: 'wide', reason: 'Must be a typed function call.' }) as {
        output: unknown[];
      }
    ).output,
  ];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ status: 'completed', output: responses[calls++] }),
  );
  const decide = openAiVisionDecider('fixture-key');
  for (const _ of responses)
    await assert.rejects(
      decide(
        [
          { view: 'initial', image: png },
          { view: 'older', image: png },
        ],
        signal,
      ),
      { message: 'Aerial vision provider failed to return a valid decision.' },
    );
  assert.equal(calls, responses.length);
});

test('OpenAI transport rejects bounded provider errors, invalid output, refusals and incomplete responses', async (t) => {
  const responses = [
    new Response('private error detail', { status: 503 }),
    Response.json(completed({ action: 'pool', reason: '' })),
    Response.json({ status: 'incomplete', output: [] }),
    Response.json({
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'refusal', refusal: 'private response detail' }],
        },
      ],
    }),
    new Response('x'.repeat(65537)),
  ];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => responses[calls++]);
  const decide = openAiVisionDecider('fixture-key');
  for (const _ of responses) {
    await assert.rejects(decide([{ view: 'initial', image: png }], signal), {
      message: 'Aerial vision provider failed to return a valid decision.',
    });
  }
  assert.equal(calls, responses.length);
  await assert.rejects(
    decide([{ view: 'initial', image: Buffer.from('not a PNG') }], signal),
    /Invalid aerial vision crop/,
  );
  assert.equal(calls, responses.length);
});
