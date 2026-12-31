import assert from 'node:assert/strict';
import test from 'node:test';
import { runClient } from '@isnt/contracts/shared-run';
const id = '11111111-1111-4111-8111-111111111111';
const commandId = '22222222-2222-4222-8222-222222222222';
test('trusted capability submission and revision use the existing scoped transport', async () => {
  const reference = {
    version: 1 as const,
    sourceId: 'inventory',
    revision: 7,
    mediaType: 'application/json' as const,
    sha256: 'b'.repeat(64),
  };
  const initialCitations = [
    { field: 'count', reference, startByte: 0, endByte: 2, sha256: 'c'.repeat(64) },
  ];
  const revisedCitations = [
    { field: 'count', reference, startByte: 5, endByte: 7, sha256: 'd'.repeat(64) },
  ];
  const payload: import('@isnt/contracts/shared-run').ReviewedCapabilitySubmit = {
    version: 1,
    requestId: id,
    workflow: 'reviewed-capability',
    input: {
      capability: { id: 'catalog@1', digest: 'a'.repeat(64) },
      resource: { sku: 'fixture' },
      args: { count: 2, enabled: false },
      evidence: [reference],
      citations: initialCitations,
    },
  };
  const revision: import('@isnt/contracts/shared-run').CapabilityRevisionCommand = {
    version: 1,
    requestId: commandId,
    type: 'proposal.revise-capability',
    expectedDigest: 'b'.repeat(64),
    args: { count: 3, enabled: true },
    citations: revisedCitations,
  };
  const requests: { url: string; body: unknown }[] = [];
  const client = runClient('http://127.0.0.1:8095', {
    bearerToken: 'a'.repeat(43),
    fetch: async (input, init) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response('{}');
    },
  });
  await client.submit(payload);
  await client.command(id, revision);
  assert.deepEqual(requests, [
    { url: 'http://127.0.0.1:8095/v1/runs', body: payload },
    { url: `http://127.0.0.1:8095/v1/runs/${id}/commands`, body: revision },
  ]);
});

test('ordinary reviewed capability revisions retain the absent citation field', async () => {
  const command: import('@isnt/contracts/shared-run').CapabilityRevisionCommand = {
    version: 1,
    requestId: commandId,
    type: 'proposal.revise-capability',
    expectedDigest: 'b'.repeat(64),
    args: { count: 3 },
  };
  const client = runClient('http://127.0.0.1:8095', {
    bearerToken: 'a'.repeat(43),
    fetch: async (_input, init) => {
      const sent = JSON.parse(String(init?.body));
      assert.deepEqual(sent, command);
      assert.equal(Object.hasOwn(sent, 'citations'), false);
      return new Response('{}');
    },
  });
  await client.command(id, command);
});
