import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { activities, type Activities } from '../src/activities';
import { identity, makeInput, type EffectOutcome, type ReconciliationResult } from '../src/contracts';
import { operatorActivities } from '../src/operator-activities';
import { readDestinationJson } from '../src/destination-client';
import type { OperatorStore } from '../src/operator-store';
import type { Store } from '../src/store';

const input = () => makeInput(identity('runner-a'), {
  version: 1, type: 'run.synthetic-update', requestId: randomUUID(), recordId: 'record-001',
  value: 'Synthetic approved value', safety: 'non_repeatable', scenario: 'normal',
});

const receiptFor = (current: ReturnType<typeof input>) => ({
  operationId: current.operationId, tenantId: current.tenantId, recordId: current.command.recordId,
  value: current.command.value, receiptId: 1,
});

test('a large valid-looking destination acknowledgment cannot establish success and does not cause a second write', async t => {
  const current = input();
  const receipt = receiptFor(current);
  const methods: string[] = [];
  let oversized = true;
  const server = createServer((request, response) => {
    methods.push(request.method!);
    response.writeHead(200, {'content-type': 'application/json'});
    const data = JSON.stringify(receipt);
    if (oversized) {
      response.write(' '.repeat(4097));
    }
    response.end(data);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));});
  const address = server.address(); assert(address && typeof address !== 'string');
  let result: EffectOutcome | undefined;
  let reconciliation: ReconciliationResult | undefined;
  let dispatched = false;
  const store = {
    profile: 'scoped',
    async claimEffect() { const prior = dispatched ? 'dispatching' : 'pending'; dispatched = true; return {prior, epoch: 1}; },
    async finishEffect(_input: unknown, _epoch: number, outcome: EffectOutcome) {result = outcome; return outcome;},
    async reconciliationInput() {return {cmd: {run_id: current.runId, result: null}, input: current};},
    async finishReconciliation(_id: string, outcome: ReconciliationResult) {reconciliation = outcome;},
  } as unknown as Store;
  const activity = activities(store, `http://127.0.0.1:${address.port}`);
  assert.deepEqual(await activity.write(current), {status: 'unknown_external_result'});
  assert.deepEqual(result, {status: 'unknown_external_result'});
  assert.deepEqual(methods, ['POST', 'GET']);
  await activity.reconcileReceipt(randomUUID());
  assert.deepEqual(reconciliation, {status: 'receipt_invalid'});
  assert.deepEqual(methods, ['POST', 'GET', 'GET']);
  oversized = false;
  await activity.reconcileReceipt(randomUUID());
  assert.deepEqual(reconciliation, {status: 'receipt_found', receipt});
  assert.deepEqual(methods, ['POST', 'GET', 'GET', 'GET']);
});

test('operator reconciliation refuses redirects rather than reading a second destination', async t => {
  const current = input();
  let redirects = 0;
  const server = createServer((request, response) => {
    if (request.url === '/unbound') {redirects++; response.end(JSON.stringify(receiptFor(current))); return;}
    response.writeHead(302, {location: '/unbound'});
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));});
  const address = server.address(); assert(address && typeof address !== 'string');
  const activity = operatorActivities({} as OperatorStore, {} as Activities, `http://127.0.0.1:${address.port}`);
  await assert.rejects(activity.operatorReconcile(current));
  assert.equal(redirects, 0);
});


test('destination JSON limit counts decoded bytes, preserves valid boundary bodies and rejects invalid UTF-8', async () => {
  const json = JSON.stringify({value: 'é'});
  const bytes = Buffer.byteLength(json);
  const within = new Response(' '.repeat(4096 - bytes) + json);
  assert.deepEqual(await readDestinationJson(within), {value: 'é'});
  const over = new Response(' '.repeat(4097 - bytes) + json);
  await assert.rejects(readDestinationJson(over), {message: 'destination_response_too_large'});
  const badEncoding = new Response(Uint8Array.from([0x22, 0xc3, 0x22]));
  await assert.rejects(readDestinationJson(badEncoding), TypeError);
  await assert.rejects(readDestinationJson(new Response('not JSON')), SyntaxError);
});
