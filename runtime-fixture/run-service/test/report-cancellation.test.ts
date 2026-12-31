import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { test, type TestContext } from 'node:test';
import { Context } from '@temporalio/activity';
import { CancelledFailure } from '@temporalio/common';
import { z } from 'zod';
import { activities } from '../../src/activities';
import { type Principal } from '../../src/contracts';
import { buildReport, makeReportInput, type ReportInput } from '../../src/document-report';
import { ReportRegistry, reportModuleReference, type ReportModule } from '../../src/report-modules';
import { Store } from '../../src/store';
import { RunService } from '../src/service';

const owner: Principal = { tenantId: 'tenant-a', actorId: 'report-cancel-owner', role: 'runner' };
const destination = 'http://unused.invalid';
const source = { sourceId: 'report-cancel', text: 'Record: record-001\nObserved value: value' };
const record = { recordId: 'record-001', value: 'value' };
const input = () =>
  makeReportInput(owner, {
    version: 1,
    type: 'run.document-report',
    requestId: randomUUID(),
    source,
  });

function latch() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

function context(t: TestContext, heartbeatTimeoutMs: number | undefined = 5000) {
  const controller = new AbortController();
  const reason = new CancelledFailure('cancelled test report');
  let beats = 0;
  t.mock.method(
    Context,
    'current',
    () =>
      ({
        info: { heartbeatTimeoutMs },
        heartbeat() {
          beats++;
        },
        cancellationSignal: controller.signal,
      }) as unknown as Context,
  );
  return {
    controller,
    reason,
    cancel: () => controller.abort(reason),
    beats: () => beats,
  };
}

function fixture(report: ReportInput) {
  let claims = 0;
  let completions = 0;
  const store = {
    profile: 'scoped',
    async claimReport(id: string, digest: string) {
      assert.equal(id, report.runId);
      assert.equal(digest, report.sourceDigest);
      claims++;
      return { terminal: false, input: report, epoch: 1 };
    },
    async finishReport(saved: ReportInput, epoch: number) {
      assert.deepEqual(saved, report);
      assert.equal(epoch, 1);
      completions++;
    },
  };
  return {
    store: store as unknown as Store,
    claims: () => claims,
    completions: () => completions,
  };
}

function blockedFetch(t: TestContext) {
  const encountered = latch();
  let signal: AbortSignal | undefined;
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, destination + '/records/tenant-a/record-001');
    signal = options.signal!;
    encountered.release();
    await new Promise<never>((_, reject) => {
      signal!.addEventListener(
        'abort',
        () => {
          cancelled = true;
          reject(signal!.reason);
        },
        { once: true },
      );
    });
    throw Error('unexpected response');
  });
  return { encountered, aborted: () => cancelled, signal: () => signal };
}

test('patched report heartbeats, aborts the actual bounded fetch signal, and stops without finish projection', async (t) => {
  const report = input();
  const state = fixture(report);
  const activity = context(t);
  const http = blockedFetch(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const executing = activities(state.store, destination).documentReport(
    report.runId,
    report.sourceDigest,
  );
  const cancellation = assert.rejects(executing, (error) => error === activity.reason);
  await http.encountered.reached;
  assert.equal(activity.beats(), 1);
  t.mock.timers.tick(1000);
  assert.equal(activity.beats(), 2);
  assert.notEqual(http.signal(), activity.controller.signal);
  activity.cancel();
  await cancellation;
  assert(http.aborted());
  assert.equal(state.claims(), 1);
  assert.equal(state.completions(), 0);
  t.mock.timers.tick(3000);
  assert.equal(activity.beats(), 2);
  assert.equal(getEventListeners(activity.controller.signal, 'abort').length, 0);
});

test('patched report cancellation before claim starts neither claim nor heartbeat', async (t) => {
  const report = input();
  const state = fixture(report);
  const activity = context(t);
  activity.cancel();
  await assert.rejects(
    activities(state.store, destination).documentReport(report.runId, report.sourceDigest),
    (error) => error === activity.reason,
  );
  assert.equal(state.claims(), 0);
  assert.equal(state.completions(), 0);
  assert.equal(activity.beats(), 0);
});

test('legacy report activity and direct no-Context calls preserve prior behavior', async (t) => {
  const report = input();
  const state = fixture(report);
  t.mock.method(globalThis, 'fetch', async () => Response.json(record));
  const activity = activities(state.store, destination);
  // Direct controlled invocation without a Temporal activity context.
  await activity.documentReport(report.runId, report.sourceDigest);
  // The old proxy has no heartbeat timeout.
  const old = new AbortController();
  let beats = 0;
  let heartbeatTimeoutMs: number | undefined;
  t.mock.method(
    Context,
    'current',
    () =>
      ({
        info: { heartbeatTimeoutMs },
        heartbeat() {
          beats++;
        },
        cancellationSignal: old.signal,
      }) as unknown as Context,
  );
  old.abort(new CancelledFailure('legacy report'));
  await activity.documentReport(report.runId, report.sourceDigest);
  // The native scheduler also serializes an absent heartbeat timeout as 0s.
  heartbeatTimeoutMs = 0;
  await activity.documentReport(report.runId, report.sourceDigest);
  assert.equal(state.completions(), 3);
  assert.equal(beats, 0);
});

test('patched successful report clears its heartbeat timer and cancel listener', async (t) => {
  const report = input();
  const state = fixture(report);
  const activity = context(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.mock.method(globalThis, 'fetch', async () => Response.json(record));
  await activities(state.store, destination).documentReport(report.runId, report.sourceDigest);
  assert.equal(state.completions(), 1);
  assert.equal(activity.beats(), 1);
  t.mock.timers.tick(5000);
  assert.equal(activity.beats(), 1);
  assert.equal(getEventListeners(activity.controller.signal, 'abort').length, 0);
});

function moduleReport(run: ReportModule['run']) {
  const module: ReportModule = {
    manifest: {
      id: 'cancellation-test@1',
      implementationSha256: 'a'.repeat(64),
      modelRoute: 'model-test@1',
      plannedModelUnits: 3,
      readCapability: 'read-test@1',
      deadlineMs: 1000,
    },
    input: z.object({ sourceId: z.string(), text: z.string() }),
    output: z.object({ matched: z.boolean() }),
    run,
  };
  const report = makeReportInput(owner, {
    version: 1,
    type: 'run.document-report',
    requestId: randomUUID(),
    source: { ...source, module: reportModuleReference(module.manifest) },
  });
  return { module, report };
}

test('cancellation mid-module reaches its host signal, retains the reservation and prevents dependent reads', async (t) => {
  const activity = context(t);
  const atModel = latch();
  const ended = latch();
  const { module, report } = moduleReport(async ({ model, read }) => {
    try {
      await model().catch(() => undefined);
      // Even a module that catches its host cancellation cannot start a read.
      await read();
      return { matched: true };
    } finally {
      ended.release();
    }
  });
  const reservations: string[] = [];
  let hostAborted = false;
  let reads = 0;
  const registry = new ReportRegistry([module], {
    permits: () => true,
    async model(_name, { signal }) {
      atModel.release();
      return new Promise((_, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            hostAborted = true;
            reject(signal.reason);
          },
          { once: true },
        ),
      );
    },
    async read() {
      reads++;
      return record;
    },
  });
  const state = fixture(report);
  Object.assign(state.store, {
    async reserveReportCapability(
      _report: ReportInput,
      _epoch: number,
      kind: string,
      units?: number,
    ) {
      reservations.push(kind + ':' + units);
      return true;
    },
  });
  const executing = activities(state.store, destination, undefined, registry).documentReport(
    report.runId,
    report.sourceDigest,
  );
  const cancelled = assert.rejects(executing, (error) => error === activity.reason);
  await atModel.reached;
  activity.cancel();
  await cancelled;
  await ended.reached;
  assert(hostAborted);
  assert.deepEqual(reservations, ['model:3']);
  assert.equal(reads, 0);
  assert.equal(state.completions(), 0);
});

test('a module cannot reserve after cancellation arrives before its capability call', async () => {
  const beforeCall = latch();
  const resume = latch();
  const ended = latch();
  const controller = new AbortController();
  const reason = new CancelledFailure('cancel before reserve');
  const { module, report } = moduleReport(async ({ model }) => {
    beforeCall.release();
    await resume.reached;
    try {
      await model();
      return { matched: true };
    } finally {
      ended.release();
    }
  });
  let calls = 0;
  let reservations = 0;
  const registry = new ReportRegistry([module], {
    permits: () => true,
    async model() {
      calls++;
    },
    async read() {
      calls++;
    },
  });
  const executing = registry.execute(
    report,
    async () => {
      reservations++;
      return true;
    },
    controller.signal,
  );
  const cancelled = assert.rejects(executing, (error) => error === reason);
  await beforeCall.reached;
  controller.abort(reason);
  await cancelled;
  resume.release();
  await ended.reached;
  assert.equal(reservations, 0);
  assert.equal(calls, 0);
});

test('cancellation between reservation commit and response retains the reservation and starts no provider call', async () => {
  const committed = latch();
  const acknowledged = latch();
  const ended = latch();
  const controller = new AbortController();
  const reason = new CancelledFailure('cancel before provider dispatch');
  const { module, report } = moduleReport(async ({ model, read }) => {
    try {
      await model().catch(() => undefined);
      await read();
      return { matched: true };
    } finally {
      ended.release();
    }
  });
  let calls = 0;
  const reserved: string[] = [];
  const registry = new ReportRegistry([module], {
    permits: () => true,
    async model() {
      calls++;
    },
    async read() {
      calls++;
    },
  });
  const executing = registry.execute(
    report,
    async (kind, units) => {
      reserved.push(kind + ':' + units);
      committed.release();
      await acknowledged.reached;
      return true;
    },
    controller.signal,
  );
  const cancelled = assert.rejects(executing, (error) => error === reason);
  await committed.reached;
  controller.abort(reason);
  await cancelled;
  acknowledged.release();
  await ended.reached;
  assert.deepEqual(reserved, ['model:3']);
  assert.equal(calls, 0);
});

test('composing a live activity signal preserves the existing module deadline and uncertainty', async (t) => {
  const providerStarted = latch();
  const controller = new AbortController();
  const { module, report } = moduleReport(async ({ model }) => {
    await model();
    return { matched: true };
  });
  let hostAborted = false;
  const registry = new ReportRegistry([module], {
    permits: () => true,
    async model(_name, { signal }) {
      providerStarted.release();
      return new Promise((_, reject) =>
        signal.addEventListener(
          'abort',
          () => {
            hostAborted = true;
            reject(signal.reason);
          },
          { once: true },
        ),
      );
    },
    async read() {
      throw new Error('unexpected_dependent_read');
    },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const executing = registry.execute(report, async () => true, controller.signal);
  await providerStarted.reached;
  t.mock.timers.tick(module.manifest.deadlineMs - 1);
  assert.equal(hostAborted, false);
  t.mock.timers.tick(1);
  const result = await executing;
  assert.equal(result.status, 'module_refused');
  if (result.status === 'module_refused') assert.equal(result.reason, 'invocation_uncertain');
  assert.equal(hostAborted, true);
  assert.equal(controller.signal.aborted, false);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

const database = process.env.SCOPED_REPORT_CANCELLATION_TEST_DATABASE_URL;
test(
  'a committed owner cancellation fences genuine late report completion and creates no effect',
  {
    skip: !database,
    timeout: 10_000,
  },
  async (t) => {
    const store = new Store(database!, 'scoped');
    t.after(() => store.close());
    const service = new RunService(store);
    await service.init();
    const { receipt } = await service.submit(owner, {
      version: 1,
      requestId: randomUUID(),
      workflow: 'document-report',
      input: source,
    });
    const initial = (await store.getReport(receipt.id)).input;
    const activity = context(t);
    const http = blockedFetch(t);
    const executing = activities(store, destination).documentReport(
      receipt.id,
      initial.sourceDigest,
    );
    const cancelled = assert.rejects(executing, (error) => error === activity.reason);
    await http.encountered.reached;
    assert.equal((await store.getReport(receipt.id)).status, 'processing');
    const command = {
      version: 1 as const,
      type: 'run.cancel' as const,
      requestId: randomUUID(),
      expectedDigest: initial.sourceDigest,
    };
    const cancellation = await service.command(receipt.id, owner, command);
    activity.cancel();
    await cancelled;
    assert(http.aborted());
    // Even a late valid result from the exact original claim cannot replace the
    // committed cancellation. The real store checks the run lock and epoch.
    await store.finishReport(initial, 1, buildReport(initial, record));
    assert.deepEqual((await service.snapshot(receipt.id, owner)).outcome, {
      kind: 'refusal',
      reason: 'cancelled',
    });
    assert.equal((await store.getReport(receipt.id)).result, null);
    assert.deepEqual(
      (await service.command(receipt.id, owner, command)).receipt,
      cancellation.receipt,
    );
    assert.equal(
      (await store.pool.query('SELECT 1 FROM runtime_effects WHERE run_id=$1', [receipt.id]))
        .rowCount,
      0,
    );
    assert.equal(
      (
        await store.pool.query(
          "SELECT 1 FROM runtime_events WHERE run_id=$1 AND type='cancelled'",
          [receipt.id],
        )
      ).rowCount,
      1,
    );
    assert.equal(
      (
        await store.pool.query(
          "SELECT 1 FROM runtime_events WHERE run_id=$1 AND type='succeeded'",
          [receipt.id],
        )
      ).rowCount,
      0,
    );
  },
);
