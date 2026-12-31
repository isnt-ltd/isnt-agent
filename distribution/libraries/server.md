# @isntltd/server

Install with `npm install @isntltd/server`. Run a synthetic teaching API on loopback with Node.js 24 or later.

```ts
import { createApi, MemoryStore, TurnRunner } from '@isntltd/server';

const store = new MemoryStore();
const api = createApi({ store, runner: new TurnRunner(store) });
api.listen(3001, '127.0.0.1');
```

Visit `http://127.0.0.1:3001/api/health` for the status. The memory store resets on exit. The package also exports `PostgresStore` and `migrate` with the teaching schema migrations.

This example has no user authentication or tenant isolation. Keep it local with synthetic data. For authenticated jobs and human review, start with the [scoped runtime](https://www.npmjs.com/package/@isntltd/runtime).
