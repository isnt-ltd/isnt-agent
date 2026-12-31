import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { destination } from '../src/destination';

test('interactive record reads follow tenant writes without changing receipts or default reads', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'interactive-record-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'ledger.sqlite');
  const interactive = { initialRecordValue: '10 boxes' };
  const command = {
    version: 1,
    type: 'effect.synthetic-write',
    operationId: randomUUID(),
    tenantId: 'tenant-a',
    recordId: 'record-001',
    value: '12 boxes',
    safety: 'idempotent',
    scenario: 'normal',
  };
  async function withLedger(
    options: typeof interactive | undefined,
    check: (origin: string) => Promise<void>,
  ) {
    const app = destination(file, undefined, options);
    try {
      app.server.listen(0, '127.0.0.1');
      await once(app.server, 'listening');
      const address = app.server.address();
      assert(address && typeof address !== 'string');
      await check('http://127.0.0.1:' + address.port);
    } finally {
      app.server.closeAllConnections();
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
      app.close();
    }
  }
  async function read(origin: string, tenant: string, value: string) {
    const response = await fetch(origin + '/records/' + tenant + '/record-001');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { recordId: 'record-001', value });
  }
  await withLedger(interactive, async (origin) => {
    const write = (body: typeof command) =>
      fetch(origin + '/effects', { method: 'POST', body: JSON.stringify(body) });
    await read(origin, 'tenant-a', '10 boxes');
    const receipt = await (await write(command)).json();
    assert.deepEqual(receipt, {
      tenantId: 'tenant-a',
      recordId: 'record-001',
      operationId: command.operationId,
      value: '12 boxes',
      receiptId: 1,
    });
    await read(origin, 'tenant-a', '12 boxes');
    assert.deepEqual(await (await write(command)).json(), receipt);
    assert.equal((await write({ ...command, value: '99 boxes' })).status, 409);
    assert.deepEqual(
      await (await fetch(origin + '/stats/tenant-a/' + command.operationId)).json(),
      { effects: 1, dispatches: 2 },
    );
    await read(origin, 'tenant-a', '12 boxes');
    await read(origin, 'tenant-b', '10 boxes');
    assert.equal(
      (await write({ ...command, operationId: randomUUID(), value: '14 boxes' })).status,
      200,
    );
    assert.deepEqual(await (await write(command)).json(), receipt);
    assert.deepEqual(
      await (await fetch(origin + '/effects/tenant-a/' + command.operationId)).json(),
      receipt,
    );
  });
  await withLedger(interactive, async (origin) => {
    await read(origin, 'tenant-a', '14 boxes');
    await read(origin, 'tenant-b', '10 boxes');
  });
  await withLedger(undefined, (origin) => read(origin, 'tenant-a', 'synthetic original'));
});
