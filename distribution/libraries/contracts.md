# @isntltd/contracts

Install with `npm install @isntltd/contracts`. Import the agent manifest and session types from the package root. Use `parseRoutedResult` from `@isntltd/contracts/routed-result` to validate stored model results.

```ts
import { runClient } from '@isntltd/contracts/shared-run';

const client = runClient('http://127.0.0.1:3001', { bearerToken: runnerToken });
```

The host supplies the scoped service origin and credential. Keep tokens out of URLs, logs and build artifacts. The host authenticates every operation and checks the tenant, resource and proposal revision. See the [run service guide](https://github.com/isnt-ltd/isnt-agent/tree/main/runtime-fixture/run-service).
