# @isntltd/runtime

Build a scoped run service on Node.js 24 or later. Install with `npm install @isntltd/runtime zod`. The host supplies identity, tenant policy, trusted implementation digests, evidence and worker adapters. Installing the package starts no services.

```ts
import { defineApplication, defineReport } from '@isntltd/runtime';
import { z } from 'zod';

export function createApplication(implementationSha256: string, tenant: string) {
  const report = defineReport({
    manifest: { id: 'status@1', implementationSha256, deadlineMs: 1000 },
    input: z.strictObject({ sourceId: z.literal('status'), text: z.string() }),
    output: z.strictObject({ ready: z.boolean() }),
    async run({ source }) {
      return { ready: source.text === 'ready' };
    },
  });
  return defineApplication({
    reports: {
      modules: [report],
      permits: (id, pin) => id === tenant && pin.digest === report.reference.digest,
    },
  });
}
```

Use the same application definition in the API, dispatcher and worker. Bind `application.service` to a verified tenant store. The dispatcher and worker require verified executor stores. Set `RUN_SERVICE_MODE=scoped` and configure PostgreSQL and Temporal before starting processes. Keep authentication and exact operation authorization in the host.

The root exports `createRunApi`, `runSharedApi` and `RunService`. Import the browser-safe `runClient` from `@isntltd/runtime/client`. Server subpaths include `reports`, `review`, `contracts`, `definitions`, `evidence`, `retirement`, `storage-postgres`, `temporal` and `telemetry`. Use `workflow-authoring` inside deterministic workflows and `workflows` as the scoped workflow bundle entry point.

See the [scoped service guide](https://github.com/isnt-ltd/isnt-agent/blob/main/runtime-fixture/run-service/README.md) for deployment boundaries and required host configuration.
