# Application SDK

Use `@isntltd/runtime` to define a read-only report or a change that needs approval. Your application supplies the data schemas and the rules for who may submit each job. The worker receives the credentials and adapters for external calls.

```sh
npm install @isntltd/runtime zod
```

Follow the [report example](#define-a-report), [restrict submissions](#restrict-admissions), then [connect the API, dispatcher, and worker](#configure-trusted-process-entry-points). For a job that changes an external system, [add a reviewed action](#compose-a-report-with-a-reviewed-action).

See [the SDK source](../../runtime-fixture/run-service/src/application.ts) for the implementation, [the architecture overview](../architecture/overview.md) for process boundaries, and [multiple independent agents](multiple-agents.md) for separate deployments.

Run the [region walkthrough](quickstart.md#3-author-an-application-defined-agent) with `npm run demo:scoped-browser -- --example-region` to see a registered application use this API. The [HTTP integration test](../../runtime-fixture/run-service/test/application.test.ts) covers its admission policy, dispatcher, activity, result and replay.

## Define a report

The [synthetic region example](../../runtime-fixture/run-service/src/examples/region-agent.ts) defines an application-specific comparison and exposes a stable submission builder, exercised by the [developer example test](../../runtime-fixture/run-service/test/developer-example.test.ts). A report receives a bounded source and only the capabilities declared by its reviewed manifest.

```ts
import { z } from 'zod';
import { defineApplication, defineReport } from '@isntltd/runtime';

const report = defineReport({
  manifest: {
    id: 'region-check@1',
    implementationSha256: approvedApplicationBuildDigest,
    readCapability: 'region@1',
    deadlineMs: 2000,
  },
  input: z.strictObject({ sourceId: z.literal('region'), text: z.string().min(1).max(32) }),
  output: z.strictObject({ matched: z.boolean() }),
  async run({ source, read }) {
    const record = z.strictObject({ region: z.string() }).parse(await read());
    return { matched: source.text === record.region };
  },
});

const application = defineApplication({
  reports: {
    modules: [report],
    permits: (tenant, ref) =>
      tenant === configuredTenant &&
      ref.id === report.reference.id &&
      ref.digest === report.reference.digest,
  },
});
```

The application supplies the SHA-256 identity of its reviewed implementation. Changing the approved code or manifest requires a correspondingly approved new reference. The runtime validates that submitted references match the registered pin. The reference is not a caller-supplied implementation.

## Restrict admissions

By default, `defineApplication` accepts only registered report modules and reviewed capabilities authorized by their tenant policies. A host can explicitly add `builtins: ['document-report']` for the unpinned document report or `builtins: ['synthetic-update']` for the synthetic reviewed write, including its held-ack scenario. Leave both disabled for a report-only application. Direct `RunService` construction retains the stock demo defaults. Admission restrictions apply to new requests. Existing authorized reads and exact retries preserve their original identity, and a changed command using the same request ID conflicts. Registered modules still require their current tenant permission.

The example reader checks the named read capability, tenant and abort signal before returning a synthetic record. A host-owned `ModuleHost['read']` implementation should bind that name to a fixed permitted resource, propagate the supplied signal to its client and validate the result against the module's expected schema. The worker receives the reader through `application.worker`. A model response or request body cannot register a new implementation.

For modules that need a model to interpret the authorized read, see [report modules](../../runtime-fixture/run-service/REPORT_MODULES.md). With `modelReadContext: true`, the worker's model adapter receives the completed read as `invocation.readResult` of type `ModelReadContext` exported by the application SDK. Keep the model route and permitted fields under host control. The region example uses no model.

## Configure trusted process entry points

Register the same trusted definitions in all three process entrypoints. The API has per-tenant stores and a host-owned identity resolver. The dispatcher has a restricted verified executor store and checks the admitted definition's immutable metadata. Only the worker receives provider, tool and reviewed destination adapters. Supply process-specific settings and authenticated transports from trusted deployment composition.

```ts
// API entrypoint
await runSharedApi(
  {
    identity: hostIdentityResolver,
    service: application.service,
    trustedHttpsOrigin: configuredPublicOrigin,
    transport: apiTransport,
  },
  apiEnv,
);

// Dispatcher entrypoint, in a separate process
await runDispatcherProcess(application.dispatcher, dispatcherEnv, dispatcherTransport);

// Worker entrypoint, in a separate process
await runSharedWorker(
  (store, destination, telemetry) =>
    application.worker(store, {
      destination,
      telemetry,
      read: tenantScopedRegionReader,
    }),
  workerEnv,
  workerTransport,
);
```

The shipped entrypoints own startup, runtime binding checks, scheduler connection and graceful shutdown. For an explicit production deployment, each process's transport includes the same owner-provisioned production policy. The API receives only the scheduler address and namespace binding; the dispatcher and worker each receive their own scheduler authentication and protected PostgreSQL transport. The API rejects fixture identity in production. Its trusted HTTPS origin must match a host-owned gateway that preserves authority at the loopback upstream. The host supplies real identity, membership, connector and retention policy. See [host-owned infrastructure transports](../../runtime-fixture/run-service/README.md#host-owned-infrastructure-transports), the [explicit production configuration](../../runtime-fixture/run-service/README.md#explicit-production-configuration-profile) and the [database boundary](../../runtime-fixture/run-service/DATABASE_BOUNDARY.md).

## Submit through the normal run interface

Use the same scoped client that the operator browser uses. A report submission includes the exact registered reference and a stable request ID:

```ts
const request = {
  version: 1 as const,
  workflow: 'document-report' as const,
  requestId,
  input: { sourceId: 'region', text: 'North', module: report.reference },
};

const receipt = await client.submit(request);
const snapshot = await client.get(receipt.id);
```

Submission acknowledges admission; the run may still be in progress. Read the committed state and replay its events through the client. A reviewed capability uses the existing proposal revision and approval lifecycle with a separately configured trusted destination adapter.

## Compose a report with a reviewed action

The [packing-label example](../../runtime-fixture/run-service/src/examples/packing-label.ts) registers both a read-only packing slip parser and a reviewed label operation in the same application. A headless application can let a runner submit a slip, wait for the persisted typed report, and explicitly submit a proposal derived from that report. Use the same API, dispatcher and worker registrations described above.

```ts
const packing = createPackingApplication(buildDigest, tenant, destination);
const report = await runner.submit(packing.report('Order: BOX-123\nUnits: 5', reportRequestId));
// Wait for the report's successful terminal state, then explicitly request a proposal.
const proposal = await packing.propose(runner, report.id, proposalRequestId);
const proposed = await runner.submit(proposal);
```

The helper reads the saved report through the authenticated client, checks its exact registered module and typed output, and builds a separate reviewed submission. The application should retain both request IDs for retries. The review and destination receipt follow the normal lifecycle, so the reviewer can inspect the proposed order and delivery choice in the same workspace as other reviewed tasks.

The example's host policy independently permits only the known synthetic order and quantity. Report IDs and digests supplied by the client are advisory provenance, and the helper cannot prove authority for direct API submissions. For a business operation that requires authoritative source provenance, use a host-owned [versioned evidence catalog](../../runtime-fixture/run-service/REVIEWED_CAPABILITIES.md#bind-an-effect-to-immutable-evidence) and appropriate resource policy. No action is dispatched merely because a report succeeds.

The [packing journey integration test](../../runtime-fixture/run-service/test/examples/packing-label.ts) runs as part of `npm run test:scoped-runs`. It uses HTTP, disposable PostgreSQL, controlled scheduler delivery and a counted synthetic label destination.

The SDK exposes the scoped report and reviewed capability extension contracts. See the [step-by-step builder guide](../building-agents.md) for application-owned adapters and schemas.
