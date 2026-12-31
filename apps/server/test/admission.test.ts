import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import pg from 'pg';
import { MemoryStore } from '../src/memory-store.js';
import { PostgresStore } from '../src/postgres-store.js';
import { localDatabaseUrl, migrate } from '../src/migrate.js';
import { PUBLIC_MAX_OUTSTANDING, PUBLIC_MAX_CONCURRENT } from '../src/admission.js';
import { createApi } from '../src/http.js';
import { loadPublicModelProfile } from '../src/public-model-profile.js';
import { TurnRunner } from '../src/runner.js';
import type { Store } from '../src/types.js';

async function boundedAdmission(store: Store, other: Store = store) {
  const sessions = await Promise.all(Array.from({ length: 32 }, () => store.createSession()));
  const attempts = await Promise.allSettled(
    sessions.map((session, index) =>
      (index % 2 ? other : store).createTurn(session.id, 'public source', 'same-key')
    )
  );
  const accepted = attempts.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  const refused = sessions.filter((_, index) => attempts[index]!.status === 'rejected');
  assert.equal(accepted.length, PUBLIC_MAX_OUTSTANDING);
  for (const result of attempts) if (result.status === 'rejected') assert.equal(result.reason.status, 429);
  for (const { turn } of accepted) {
    assert.equal((await other.createTurn(turn.sessionId, turn.message, turn.requestId)).created, false);
  }
  const first = accepted[0]!.turn;
  await assert.rejects(other.createTurn(first.sessionId, 'changed', first.requestId), { status: 409 });
  await assert.rejects(other.createTurn(first.sessionId, first.message, 'different-key'), { status: 409 });
  await store.claimTurn(first.id);
  await assert.rejects(other.createTurn(refused[0]!.id, 'public source', 'new'), { status: 429 });
  // Review holds capacity too, even though this mode normally disables review.
  const review = accepted[1]!.turn;
  await store.claimTurn(review.id);
  await store.append(review.id, 'review_required', { reviewId: review.id }, 'awaiting_review');
  await assert.rejects(other.createTurn(refused[0]!.id, 'public source', 'new'), { status: 429 });
  await store.append(first.id, 'completed', { turnId: first.id, status: 'completed' }, 'completed');
  assert.equal((await other.createTurn(refused[0]!.id, 'public source', 'new')).created, true);
  await store.cancel(accepted[2]!.turn.id);
  assert.equal((await other.createTurn(refused[1]!.id, 'public source', 'new')).created, true);
  const failed = accepted[3]!.turn;
  await store.claimTurn(failed.id);
  await store.append(failed.id, 'error', { code: 'test_failure' }, 'failed');
  assert.equal((await other.createTurn(refused[2]!.id, 'public source', 'new')).created, true);
  await assert.rejects(other.createTurn(refused[3]!.id, 'public source', 'new'), { status: 429 });
}

test('bounded memory admission preserves retries/conflicts and releases only terminal capacity', async () => {
  await boundedAdmission(new MemoryStore({ maxOutstanding: PUBLIC_MAX_OUTSTANDING }));
  const unbounded = new MemoryStore();
  for (let i = 0; i < 20; i++) {
    const session = await unbounded.createSession();
    await unbounded.createTurn(session.id, 'deterministic source', 'new');
  }
  assert.throws(() => new MemoryStore({ maxOutstanding: 0 }));
});

test('public HTTP admission returns structured 429 and runner execution stays bounded at two', async (t) => {
  const token = 'test_only_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789';
  const profile = loadPublicModelProfile({
    ISNT_RUNTIME_MODE: 'public-local-model',
    LOCAL_MODEL_ENDPOINT: 'http://127.0.0.1:12345/v1/chat/completions',
    LOCAL_MODEL_ID: 'test-v1',
    LOCAL_MODEL_DEPLOYMENT: 'test-v1',
    LOCAL_MODEL_BEARER_TOKEN: token
  })!;
  const store = new MemoryStore({ maxOutstanding: PUBLIC_MAX_OUTSTANDING });
  let active = 0,
    peak = 0,
    release!: () => void,
    reached!: () => void;
  const held = new Promise<void>((resolve) => {
      release = resolve;
    }),
    started = new Promise<void>((resolve) => {
      reached = resolve;
    });
  const runner = new TurnRunner(store, {
    maxConcurrent: PUBLIC_MAX_CONCURRENT,
    skipSyntheticTools: true,
    toolsEnabled: false,
    reviewEnabled: false,
    run: async () => {
      active++;
      peak = Math.max(peak, active);
      if (active === PUBLIC_MAX_CONCURRENT) reached();
      try {
        await held;
      } finally {
        active--;
      }
    }
  });
  const api = createApi({ store, runner, publicModelProfile: profile });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const address = api.address();
  assert(address && typeof address !== 'string');
  t.after(async () => {
    release();
    await runner.shutdown();
    api.closeAllConnections();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${address.port}`,
    headers = { 'content-type': 'application/json', authorization: 'Bearer ' + token };
  const sessions = await Promise.all(Array.from({ length: 24 }, () => store.createSession()));
  const requests = await Promise.all(
    sessions.map((session) =>
      fetch(base + '/api/sessions/' + session.id + '/turns', {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'Public source', dataClass: 'public', requestId: 'original' })
      })
    )
  );
  assert.equal(requests.filter((response) => response.status === 202).length, 16);
  assert.equal(requests.filter((response) => response.status === 429).length, 8);
  for (const response of requests.filter((response) => response.status === 429)) {
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'admission_limit');
  }
  await started;
  assert.equal(active, 2);
  assert.equal(peak, 2);
  const session = sessions[requests.findIndex((response) => response.status === 202)]!;
  assert.equal(
    (
      await fetch(base + '/api/sessions/' + session.id + '/turns', {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'Public source', dataClass: 'public', requestId: 'original' })
      })
    ).status,
    200
  );
});

const databaseUrl = process.env.TEST_DATABASE_URL;
test(
  'Postgres admissions serialize across pools and sessions without exceeding the outstanding limit',
  { skip: !databaseUrl },
  async () => {
    const connectionString = localDatabaseUrl(databaseUrl),
      admin = new pg.Pool({ connectionString });
    const schema = 'test_admission_' + randomUUID().replaceAll('-', '');
    await admin.query(`CREATE SCHEMA ${schema}`);
    const config = { connectionString, options: `-c search_path=${schema}`, max: 8 };
    const first = new PostgresStore(config, { maxOutstanding: PUBLIC_MAX_OUTSTANDING });
    const second = new PostgresStore(config, { maxOutstanding: PUBLIC_MAX_OUTSTANDING });
    try {
      await migrate(first.pool);
      await boundedAdmission(first, second);
    } finally {
      await first.close();
      await second.close();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  }
);
