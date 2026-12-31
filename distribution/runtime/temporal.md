# @isntltd/temporal

Install with `npm install @isntltd/temporal` on Node.js 24 or later. This package shares its implementation with `@isntltd/runtime/temporal`.

```ts
import { runSharedWorker, runSharedDispatcher, dispatcher } from '@isntltd/temporal';
```

Run the worker and dispatcher as separate host processes with verified executor database access, a configured Temporal service and `RUN_SERVICE_MODE=scoped`. The dispatcher schedules admitted runs from the database outbox. The worker binds activities to the host's application definition.

For a custom Temporal bundle use `require.resolve('@isntltd/temporal/workflows')` as the workflows path. Import deterministic composition helpers from `@isntltd/temporal/workflow-authoring`. Keep host I/O in activities and replay historical executions before changing workflow code.

See the [runtime guide](https://github.com/isnt-ltd/isnt-agent/blob/main/runtime-fixture/run-service/README.md) for process configuration.
