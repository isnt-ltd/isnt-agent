import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRegionApplication, regionFixtureReader } from '../src/examples/region-agent';

test('the developer example creates a stable versioned submission and a bounded fixture read', async () => {
  const release = 'a'.repeat(64);
  const { application, submission } = createRegionApplication(release, 'example_tenant');
  const requestId = randomUUID();
  const command = submission('North', requestId);
  assert.deepEqual(command, {
    version: 1,
    workflow: 'document-report',
    requestId,
    input: { sourceId: 'region', text: 'North', module: application.pins.reports[0] },
  });
  assert.deepEqual(submission('North', requestId), command);
  assert.throws(() => submission('', requestId));
  assert.notDeepEqual(
    createRegionApplication('b'.repeat(64), 'example_tenant').application.pins.reports,
    application.pins.reports,
  );

  const read = regionFixtureReader('example_tenant', 'North');
  const context = {
    tenantId: 'example_tenant',
    operationKey: 'example-operation',
    signal: new AbortController().signal,
    source: { sourceId: 'region', text: 'North' },
  };
  assert.deepEqual(await read('region@1', context), { region: 'North' });
  await assert.rejects(read('region@1', { ...context, tenantId: 'other_tenant' }));
  await assert.rejects(read('unexpected@1', context));
  await assert.rejects(read('region@1', { ...context, signal: AbortSignal.abort() }));
});
