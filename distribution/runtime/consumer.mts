import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  defineApplication,
  defineReport,
  createRunApi,
  runSharedApi,
  RunService,
} from '@isntltd/runtime';
import { runClient } from '@isntltd/runtime/client';
import { ReportRegistry } from '@isntltd/runtime/reports';
import { ReviewedCapabilityRegistry, reviewedDestinationBinding } from '@isntltd/review';
import { ReviewedCapabilityRegistry as RuntimeRegistry } from '@isntltd/runtime/review';
import { runSharedWorker, runSharedDispatcher } from '@isntltd/temporal';
import { Store, installScopedDatabaseBoundary } from '@isntltd/storage-postgres';
import { Store as RuntimeStore } from '@isntltd/runtime/storage-postgres';
import { runnerTelemetry } from '@isntltd/runtime/telemetry';

assert.equal(ReviewedCapabilityRegistry, RuntimeRegistry);
assert.equal(Store, RuntimeStore);
for (const api of [
  createRunApi,
  runSharedApi,
  RunService,
  runClient,
  runSharedWorker,
  runSharedDispatcher,
  installScopedDatabaseBoundary,
])
  assert.equal(typeof api, 'function');
const implementationSha256 = 'a'.repeat(64);
const permits = (tenant: string) => tenant === 'allowed';
const report = defineReport({
  manifest: { id: 'check@1', implementationSha256, deadlineMs: 1000 },
  input: z.strictObject({ sourceId: z.literal('check'), text: z.string() }),
  output: z.strictObject({ ready: z.boolean() }),
  async run({ source }) {
    return { ready: source.text === 'ready' };
  },
});
const schema = z.strictObject({ ready: z.boolean() });
const descriptor = {
  manifest: {
    id: 'mark@1',
    implementationSha256,
    deadlineMs: 1000,
    contractSha256: 'b'.repeat(64),
    destinationBindingDigest: reviewedDestinationBinding('https://example.invalid'),
  },
  resource: schema,
  args: schema,
  receipt: schema,
  matchesReceipt: () => false,
};
const application = defineApplication({
  reports: { modules: [report], permits },
  reviewed: { descriptors: [descriptor], permits },
});
assert.deepEqual(application.pins.reports, [report.reference]);
const source = { sourceId: 'check', text: 'ready' };
const modules = new ReportRegistry([report], { permits });
modules.resolve('allowed', report.reference, source);
assert.throws(() => modules.resolve('other', report.reference, source), /report_module_denied/);
const registry = new ReviewedCapabilityRegistry([descriptor], permits);
const effect = {
  capability: application.pins.reviewed[0]!,
  resource: { ready: true },
  args: { ready: true },
};
registry.validate('allowed', effect, true);
assert.throws(() => registry.validate('other', effect, true), /reviewed_capability_denied/);
assert.throws(() => application.service({} as Store), /verified_runtime_tenant_required/);
assert.throws(() => application.dispatcher({} as Store), /verified_runtime_executor_required/);
const telemetry = runnerTelemetry(false);
assert.equal(await telemetry.measure('fixture_read', async () => 42), 42);
await telemetry.stop();
