# @isntltd/storage-postgres

Install with `npm install @isntltd/storage-postgres` on Node.js 24 or later. This package shares the store and verification state with `@isntltd/runtime/storage-postgres`.

```ts
import {
  Store,
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '@isntltd/storage-postgres';
```

Provision PostgreSQL separately. The store includes its schema initialization and migrations. Run installation under a dedicated owner and open separate verified tenant and executor connections for the API and background processing. Keep owner credentials outside both processes.

Follow the [database boundary guide](https://github.com/isnt-ltd/isnt-agent/blob/main/runtime-fixture/run-service/DATABASE_BOUNDARY.md) for role setup, permissions and verification.
