# @isntltd/telemetry

Install with `npm install @isntltd/telemetry`. Use `createTelemetry` to trace operations with bounded labels and counters. The Node entry point provides a local JSONL sink.

```ts
import { createTelemetry } from '@isntltd/telemetry';
import { createLocalJsonlSink } from '@isntltd/telemetry/node';

const sink = createLocalJsonlSink({ path: './.artifacts/traces.jsonl' });
const telemetry = createTelemetry({ sink });
// Pass telemetry into the host runner. Close the sink at shutdown.
sink.close();
```

Keep traces in a private directory. Use `redactForExport` before sharing records. See the [telemetry guide](https://github.com/isnt-ltd/isnt-agent/tree/main/packages/telemetry) for the label catalog and export rules.
