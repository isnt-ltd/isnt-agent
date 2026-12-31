import assert from 'node:assert/strict';
import test from 'node:test';
import { runClient, type ReviewDecision, type SyntheticSubmit } from '@isnt/contracts/shared-run';

const origin = 'https://agent.example.invalid:8443';
const token = 'x'.repeat(43);
const runId = '11111111-1111-4111-8111-111111111111';
const commandId = '22222222-2222-4222-8222-222222222222';

test('explicit HTTPS transport pins the application origin for JSON and event requests', async () => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const request: typeof fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    return Response.json({});
  };
  const client = runClient(origin, {
    bearerToken: token,
    trustedHttpsOrigin: origin,
    fetch: request,
  });
  const submit: SyntheticSubmit = {
    version: 1,
    requestId: runId,
    workflow: 'synthetic-update',
    input: { value: 'synthetic', scenario: 'normal' },
  };
  const decision: ReviewDecision = {
    version: 1,
    requestId: commandId,
    type: 'review.decide',
    proposalDigest: 'a'.repeat(64),
    decision: 'approve',
  };
  await client.session();
  await client.list({ after: runId });
  await client.submit(submit);
  await client.get(runId);
  await client.command(runId, decision);
  await client.commandResult(runId, commandId);
  await client.events(runId, { after: 3 });
  assert.deepEqual(
    seen.map(({ url }) => url),
    [
      '/v1/session',
      `/v1/runs?after=${runId}`,
      '/v1/runs',
      `/v1/runs/${runId}`,
      `/v1/runs/${runId}/commands`,
      `/v1/runs/${runId}/commands/${commandId}`,
      `/v1/runs/${runId}/events?after=3`,
    ].map((path) => `${origin}${path}`),
  );
  for (const { url, init } of seen) {
    assert.equal(new URL(url).origin, origin);
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${token}`);
    assert.equal(new Headers(init?.headers).get('x-fixture-identity'), null);
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    assert.equal(init?.cache, 'no-store');
    assert(!url.includes(token));
    assert(!String(init?.body).includes(token));
  }
});

test('a trusted deployment HTTPS origin must be explicit, canonical and exactly matched', () => {
  const request: typeof fetch = async () => assert.fail('unexpected request');
  assert.throws(() => runClient(origin, { bearerToken: token, fetch: request }), {
    message: 'bearer_loopback_origin_required',
  });
  assert.throws(
    () =>
      runClient('https://other.example.invalid', {
        bearerToken: token,
        trustedHttpsOrigin: origin,
        fetch: request,
      }),
    { message: 'bearer_trusted_https_origin_required' },
  );
  for (const base of [
    'http://agent.example.invalid',
    'https://agent.example.invalid:443',
    'https://agent.example.invalid/',
    'https://agent.example.invalid/path',
    'https://agent.example.invalid?path=other',
    'https://agent.example.invalid#section',
    'https://user@agent.example.invalid',
    'https://Agent.example.invalid',
    'https://agent.example.invalid.',
    'https://*.example.invalid',
    '//agent.example.invalid',
  ]) {
    assert.throws(
      () => runClient(base, { bearerToken: token, trustedHttpsOrigin: base, fetch: request }),
      { message: 'bearer_trusted_https_origin_required' },
    );
  }
  assert.throws(
    () =>
      runClient(origin, {
        bearerToken: token,
        trustedHttpsOrigin: undefined,
        fetch: request,
      } as never),
    { message: 'bearer_trusted_https_origin_required' },
  );
  assert.throws(() => runClient(origin, { trustedHttpsOrigin: origin, fetch: request } as never), {
    message: 'scoped_transport_required',
  });
  // The original fixture-compatible default remains available on literal loopback.
  assert.doesNotThrow(() =>
    runClient('http://127.0.0.1:8095', { bearerToken: token, fetch: request }),
  );
});
