# @isntltd/review

Install with `npm install @isntltd/review` on Node.js 24 or later. This package re-exports `@isntltd/runtime/review` from the matching runtime release.

```ts
import { ReviewedCapabilityRegistry, reviewedDestinationBinding } from '@isntltd/review';
```

Register trusted descriptors and a host policy. Bind the destination, resource and arguments to the authorized proposal revision. Check receipts against the effect and reconcile uncertain outcomes before retrying. The host must authenticate the principal and authorize each decision.

Read the [reviewed capability guide](https://github.com/isnt-ltd/isnt-agent/blob/main/runtime-fixture/run-service/REVIEWED_CAPABILITIES.md) for the adapter and evidence contracts.
