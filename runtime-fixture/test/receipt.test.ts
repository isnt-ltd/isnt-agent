import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { boundReceipt, identity, makeInput } from '../src/contracts';
import { operatorActivities } from '../src/operator-activities';
import type { Activities } from '../src/activities';
import type { OperatorStore } from '../src/operator-store';

const input = () => makeInput(identity('runner-a'), {
  version:1, type:'run.synthetic-update', requestId:randomUUID(), recordId:'record-001',
  value:'SYNTHETIC receipt control', safety:'non_repeatable', scenario:'normal',
});
test('receipt binding explicitly checks the requested record as well as operation, tenant and value', () => {
  const current = input(), receipt = {...current.effect, receiptId:1};
  const valid = {operationId:receipt.operationId, tenantId:receipt.tenantId, recordId:receipt.recordId, value:receipt.value, receiptId:1};
  assert.deepEqual(boundReceipt(current, valid), valid);
  // The wire schema currently permits only record-001. Verify the comparison too.
  const otherRecord = {...current, command:{...current.command, recordId:'record-other'}};
  assert.throws(() => boundReceipt(otherRecord as typeof current, valid), {message:'receipt_mismatch'});
});

test('operator reconciliation accepts only a bound receipt; absent/bad receipts cause no write or false confirmation', async t => {
  const current = input();
  const valid = {operationId:current.operationId, tenantId:current.tenantId, recordId:current.command.recordId, value:current.command.value, receiptId:1};
  let status = 200, content = JSON.stringify(valid);
  const requests:Array<{method:string|undefined;url:string|undefined}> = [];
  const server = createServer((request, response) => {
    requests.push({method:request.method,url:request.url});
    response.writeHead(status, {'content-type':'application/json'});
    response.end(content);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {server.closeAllConnections();await new Promise<void>(resolve => server.close(() => resolve()));});
  const address = server.address();assert(address && typeof address !== 'string');
  const activity = operatorActivities({} as OperatorStore, {} as Activities, `http://127.0.0.1:${address.port}`).operatorReconcile;
  const found = await activity(current);assert.equal(found.found, true);assert(found.ms >= 0);
  status = 404;content = JSON.stringify({error:'not_found'});
  assert.equal((await activity(current)).found, false);
  status = 503;
  await assert.rejects(activity(current), {message:'receipt_lookup_failed'});
  status = 200;
  for (const bad of [
    {...valid, operationId:randomUUID()}, {...valid, tenantId:'tenant-b'},
    {...valid, value:'SYNTHETIC other value'},
  ]) {
    content = JSON.stringify(bad);
    await assert.rejects(activity(current), {message:'receipt_mismatch'});
  }
  const {recordId:omitted,...missingRecord} = valid;
  for (const bad of [missingRecord, {...valid, recordId:'record-other'}, {...valid, receiptId:0}, {...valid, unexpected:true}, null]) {
    content = JSON.stringify(bad);
    await assert.rejects(activity(current), {message:'receipt_invalid'});
  }
  content = '{malformed-json';
  await assert.rejects(activity(current), SyntaxError);
  assert.equal(requests.length, 12);
  assert(requests.every(r => r.method === 'GET' && r.url === `/effects/${current.tenantId}/${current.operationId}`));
});
