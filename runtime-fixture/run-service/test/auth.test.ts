import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createBearerAuth } from '../src/auth';
import { createRunApi } from '../src/api';
import { RunService } from '../src/service';
import { BoundaryError, makeInput, type Principal } from '../../src/contracts';
import type { Store } from '../../src/store';

const id = '11111111-1111-4111-8111-111111111111';
const owner: Principal = { tenantId: 'tenant-a', actorId: 'alice', role: 'runner' };
const reviewer: Principal = { tenantId: 'tenant-a', actorId: 'bob', role: 'reviewer' };
const submitted = makeInput(owner, {
  version: 1,
  type: 'run.synthetic-update',
  requestId: id,
  recordId: 'record-001',
  value: 'example',
  safety: 'idempotent',
  scenario: 'normal',
});
function credential(principal: Principal, expiresAt = Date.now() + 60_000) {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    entry: {
      ...principal,
      expiresAt,
      tokenSha256: createHash('sha256').update(token).digest('hex'),
    },
  };
}
function service() {
  const store = {
    profile: 'scoped',
    requireActiveRole: async () => {},
    get: async (_id: string, tenant: string) => {
      if (tenant !== owner.tenantId) throw new BoundaryError(404, 'run_not_found');
      return { input: submitted };
    },
    getExecution: async (_id: string, tenant: string) => {
      if (tenant !== owner.tenantId) throw new BoundaryError(404, 'run_not_found');
      return { input: submitted, execution_kind: 'reviewed-effect', principal: owner };
    },
    canCancel: async () => false,
    snapshot: async () => ({
      status: 'awaiting_review',
      result: null,
      proposalDigest: submitted.proposalDigest,
      operationId: submitted.operationId,
      proposalRevision: 2,
    }),
    db: {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('FROM shared_runs'))
          return {
            rows: [{ workflow: 'synthetic-update', owner: owner.actorId, command_hash: 'hash' }],
          };
        if (sql.includes('FROM runtime_proposals')) {
          assert.equal(params[1], submitted.proposalDigest);
          return { rows: [{ input: submitted, revision: 2 }] };
        }
        if (sql.includes('max(id)')) return { rows: [{ last: 0 }] };
        if (sql.includes('FROM runtime_events')) return { rows: [] };
        return { rows: [] };
      },
    },
    decide: async () => assert.fail('self-review reached decision storage'),
  } as unknown as Store;
  return new RunService(store);
}

test('credential registry rejects missing, malformed, duplicate or fixture impersonating entries', () => {
  const { entry } = credential(owner);
  for (const tenantId of [
    '',
    '.',
    '..',
    '../other',
    'a/other',
    'a\\other',
    'a%2fother',
    'a?other',
    'other#id',
    'UPPER',
    'a​',
    'a\n',
    'a'.repeat(65),
  ]) {
    assert.throws(() => createBearerAuth(JSON.stringify([{ ...entry, tenantId }])), {
      message: 'auth_config_invalid',
    });
  }
  for (const tenantId of ['enterprise-north_17', 'a', 'a'.repeat(64)])
    assert.doesNotThrow(() => createBearerAuth(JSON.stringify([{ ...entry, tenantId }])));
  for (const config of [
    undefined,
    'bad',
    '[]',
    JSON.stringify([entry, entry]),
    JSON.stringify([{ ...entry, actorId: 'fixture-runner-a' }]),
    JSON.stringify([{ ...entry, tokenSha256: 'raw-token' }]),
  ]) {
    assert.throws(() => createBearerAuth(config), { message: 'auth_config_invalid' });
  }
  assert.throws(() => createRunApi(service()), { message: 'run_service_profile_mismatch' });
});

test('scoped routes resolve authority from bearer, constrain visibility, and display bound review material', async (t) => {
  const credentials = [
    owner,
    reviewer,
    { ...owner, actorId: 'another-runner' },
    { ...reviewer, tenantId: 'tenant-b' as const },
    { ...reviewer, actorId: owner.actorId },
  ].map((p) => credential(p));
  const expired = credential(owner, Date.now() - 1000);
  const auth = createBearerAuth(JSON.stringify([...credentials, expired].map((c) => c.entry)));
  const server = createRunApi(service(), { auth });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const path = `http://127.0.0.1:${address.port}/v1/runs/${id}`;
  const headers = (token: string) => ({ authorization: `Bearer ${token}` });
  assert.equal((await fetch(path)).status, 401);
  assert.equal(
    (await fetch(path, { headers: headers(randomBytes(32).toString('base64url')) })).status,
    401,
  );
  assert.equal((await fetch(path, { headers: headers(expired.token) })).status, 401);
  assert.equal(
    (
      await fetch(path, {
        headers: { ...headers(credentials[0]!.token), 'x-fixture-identity': 'reviewer-b' },
      })
    ).status,
    403,
  );
  for (const credential of credentials.slice(2, 4)) {
    for (const suffix of ['', '/events?after=0', `/commands/${id}`])
      assert.equal(
        (await fetch(path + suffix, { headers: headers(credential.token) })).status,
        404,
      );
  }
  for (const credential of credentials.slice(0, 2)) {
    const response = await fetch(path, { headers: headers(credential.token) });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).review, {
      kind: 'review',
      tenantId: owner.tenantId,
      proposalDigest: submitted.proposalDigest,
      proposalRevision: 2,
      operationId: submitted.operationId,
      recordId: 'record-001',
      value: 'example',
      safety: 'idempotent',
      scenario: 'normal',
    });
  }
  const response = await fetch(path + '/commands', {
    method: 'POST',
    headers: { ...headers(credentials[4]!.token), 'content-type': 'application/json' },
    body: JSON.stringify({
      version: 1,
      type: 'review.decide',
      requestId: id,
      decision: 'approve',
      proposalDigest: submitted.proposalDigest,
    }),
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'self_review_denied' });
});

test('scoped event stream expires in flight and denies an expired resume', async (t) => {
  const short = credential(owner, Date.now() + 1_000);
  const auth = createBearerAuth(JSON.stringify([short.entry]));
  const stub = {
    snapshot: async () => ({ terminal: false, status: 'running' }),
    store: {
      profile: 'scoped',
      requireActiveRole: async () => {},
      db: {
        query: async (sql: string, params: unknown[]) => ({
          rows: sql.includes('max(id)')
            ? [{ last: 1 }]
            : Number(params[1]) === 0
              ? [{ id: '1', type: 'admitted' }]
              : [],
        }),
      },
    },
  } as unknown as RunService;
  const server = createRunApi(stub, { auth });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}/v1/runs/${id}/events`;
  const headers = { authorization: `Bearer ${short.token}` };
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /event: run_event/);
  assert(Date.now() >= short.entry.expiresAt);
  assert.equal((await fetch(url, { headers: { ...headers, 'last-event-id': '1' } })).status, 401);
});

test('a host resolver can await server identity and fails closed on malformed or expired sessions', async (t) => {
  const expiresAt = Date.now() + 30_000;
  let resolved: unknown = { principal: owner, expiresAt };
  const auth = {
    async resolve() {
      return resolved as { principal: Principal; expiresAt: number };
    },
  };
  const server = createRunApi(service(), { auth });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const session = () => fetch('http://127.0.0.1:' + address.port + '/v1/session');
  assert.deepEqual((await (await session()).json()).principal, owner);
  const custom = { ...owner, tenantId: 'host-project_51' };
  resolved = { principal: custom, expiresAt };
  assert.deepEqual((await (await session()).json()).principal, custom);
  for (resolved of [
    undefined,
    null,
    { principal: owner, expiresAt: Date.now() - 1 },
    { principal: { ...owner, role: 'admin' }, expiresAt },
    { principal: { ...owner, actorId: 'fixture-runner-a' }, expiresAt },
    { principal: { ...owner, tenantId: '../unknown' }, expiresAt },
    { principal: owner, expiresAt, token: 'hidden' },
  ]) {
    const response = await session();
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'authentication_required' });
  }
});

type Session = { principal: Principal; expiresAt: number };
type SessionLookup = (
  req: import('node:http').IncomingMessage,
  signal?: AbortSignal,
) => Promise<Session> | Session;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
async function streamFixture(
  t: import('node:test').TestContext,
  resolveSession: SessionLookup,
  interval = 100,
) {
  const events = [{ id: '1', type: 'admitted', source_key: 'admission', occurred_at: null }];
  let withdrawn = false,
    roleChecks = 0;
  const stub = {
    snapshot: async () => ({ terminal: false, status: 'running' }),
    store: {
      profile: 'scoped',
      requireActiveRole: async () => {
        roleChecks++;
        if (withdrawn) throw new BoundaryError(403, 'role_revoked');
      },
      db: {
        query: async (sql: string, params: unknown[]) => ({
          rows: sql.includes('max(id)')
            ? [{ last: events.at(-1)?.id ?? '0' }]
            : events.filter((e) => Number(e.id) > Number(params[1])),
        }),
      },
    },
  } as unknown as RunService;
  const server = createRunApi(stub, {
    auth: { resolve: resolveSession },
    streamReauthorizationMs: interval,
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const path = 'http://127.0.0.1:' + address.port + '/v1/runs/' + id + '/events';
  const open = async (after = 0) => {
    const res = await fetch(path + '?after=' + after, { signal: AbortSignal.timeout(7000) });
    assert.equal(res.status, 200);
    return res.body!.getReader();
  };
  const append = () =>
    events.push({
      id: String(events.length + 1),
      type: 'report_started',
      source_key: 'report/start',
      occurred_at: null,
    });
  return {
    server,
    path,
    open,
    append,
    withdraw: () => {
      withdrawn = true;
    },
    checks: () => roleChecks,
  };
}
async function eventChunk(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const chunk = await reader.read();
  assert(!chunk.done);
  return new TextDecoder().decode(chunk.value);
}
const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

test(
  'scoped stream re-resolves changing host identity without starting another lookup per poll',
  { timeout: 6000 },
  async (t) => {
    for (const change of ['logout', 'tenant', 'actor', 'role'] as const)
      await t.test(change, async (st) => {
        const expiresAt = Date.now() + 30000;
        const entered = deferred<void>(),
          pending = deferred<Session>();
        let calls = 0;
        const fixture = await streamFixture(
          st,
          () => {
            calls++;
            if (calls === 1) return { principal: owner, expiresAt };
            entered.resolve();
            return pending.promise;
          },
          300,
        );
        const reader = await fixture.open();
        assert.match(await eventChunk(reader), /id: 1/);
        // At least two database polls may occur, but no host check before cadence.
        await wait(120);
        assert.equal(calls, 1);
        await entered.promise;
        fixture.append();
        const following = reader.read();
        // New data cannot be emitted while the current host reauthorization is unresolved.
        const whilePending = await Promise.race([
          following.then(() => 'read'),
          wait(70).then(() => 'held'),
        ]);
        assert.equal(whilePending, 'held');
        if (change === 'logout') pending.reject(Error('controlled host logout'));
        else
          pending.resolve({
            principal: {
              ...owner,
              ...(change === 'tenant'
                ? { tenantId: 'tenant-b' }
                : change === 'actor'
                  ? { actorId: 'different' }
                  : { role: 'reviewer' as const }),
            },
            expiresAt,
          });
        assert.equal((await following).done, true);
        assert.equal(calls, 2);
      });
  },
);

test(
  'stream renewal caps expiry and accepts normal event replay without prolonging the credential',
  { timeout: 5000 },
  async (t) => {
    const initialExpiry = Date.now() + 1100;
    let calls = 0;
    const refreshed = deferred<void>();
    const fixture = await streamFixture(
      t,
      () => {
        calls++;
        if (calls > 1) refreshed.resolve();
        return { principal: owner, expiresAt: calls === 1 ? initialExpiry : Date.now() + 60000 };
      },
      150,
    );
    const reader = await fixture.open();
    assert.match(await eventChunk(reader), /id: 1/);
    await refreshed.promise;
    fixture.append();
    assert.match(await eventChunk(reader), /id: 2/);
    const done = await reader.read();
    assert(done.done);
    assert(Date.now() >= initialExpiry);
    assert(Date.now() < initialExpiry + 2000);
    assert(calls >= 2 && calls < 15);
    // A fresh request has its own host authorization and cursor; the old
    // connection was never prolonged by that refreshed expiry.
    const resumed = await fixture.open(1);
    assert.match(await eventChunk(resumed), /id: 2/);
    await resumed.cancel();
  },
);

test(
  'stream expires when a current host session shortens the original deadline',
  { timeout: 3000 },
  async (t) => {
    let calls = 0,
      shortened = 0;
    const fixture = await streamFixture(
      t,
      () => {
        calls++;
        if (calls === 1) return { principal: owner, expiresAt: Date.now() + 30_000 };
        if (calls === 2) {
          shortened = Date.now() + 350;
          return { principal: owner, expiresAt: shortened };
        }
        return { principal: owner, expiresAt: Date.now() + 60_000 };
      },
      100,
    );
    const reader = await fixture.open();
    assert.match(await eventChunk(reader), /id: 1/);
    assert((await reader.read()).done);
    assert(calls >= 3);
    assert(Date.now() >= shortened && Date.now() < shortened + 1000);
  },
);

test(
  'hung host resolver is cancelled and closes a scoped stream within bounded deadline',
  { timeout: 6000 },
  async (t) => {
    let calls = 0;
    const entered = deferred<void>(),
      cancelled = deferred<void>(),
      late = deferred<Session>();
    const fixture = await streamFixture(
      t,
      (_req, signal) => {
        if (++calls === 1) return { principal: owner, expiresAt: Date.now() + 30_000 };
        signal?.addEventListener('abort', () => cancelled.resolve(), { once: true });
        entered.resolve();
        return late.promise;
      },
      100,
    );
    const reader = await fixture.open();
    assert.match(await eventChunk(reader), /id: 1/);
    await entered.promise;
    fixture.append();
    await cancelled.promise;
    assert((await reader.read()).done);
    const roleChecks = fixture.checks();
    late.resolve({ principal: owner, expiresAt: Date.now() + 60000 });
    await wait(150);
    assert.equal(fixture.checks(), roleChecks);
    assert.equal(calls, 2);
  },
);

test(
  'stream host refresh and DB withdrawal close a blocked drain without sending later events',
  { timeout: 7000 },
  async (t) => {
    for (const withdrawal of ['host', 'database'] as const)
      await t.test(withdrawal, async (st) => {
        let revoked = false,
          calls = 0,
          writes = 0;
        const fixture = await streamFixture(
          st,
          () => {
            calls++;
            if (revoked) throw Error('controlled host revoked');
            return { principal: owner, expiresAt: Date.now() + 30000 };
          },
          120,
        );
        // Simulate a slow consumer deterministically at the response boundary,
        // allowing the first write but withholding drain indefinitely.
        fixture.server.prependListener('request', (_req, res) => {
          const write = res.write.bind(res);
          res.write = ((...values: Parameters<typeof res.write>) => {
            writes++;
            write(...values);
            return false;
          }) as typeof res.write;
        });
        const reader = await fixture.open();
        assert.match(await eventChunk(reader), /id: 1/);
        fixture.append();
        if (withdrawal === 'host') revoked = true;
        else fixture.withdraw();
        assert((await reader.read()).done);
        assert.equal(writes, 1);
        assert(calls >= 2);
      });
  },
);

test(
  'disconnect cancels a pending stream host lookup without further reauthorization',
  { timeout: 3000 },
  async (t) => {
    const entered = deferred<void>(),
      cancelled = deferred<void>();
    let calls = 0;
    const fixture = await streamFixture(
      t,
      (_req, signal) => {
        if (++calls === 1) return { principal: owner, expiresAt: Date.now() + 30000 };
        signal?.addEventListener('abort', () => cancelled.resolve(), { once: true });
        entered.resolve();
        return new Promise<Session>(() => {});
      },
      100,
    );
    const reader = await fixture.open();
    await eventChunk(reader);
    await entered.promise;
    await reader.cancel();
    await cancelled.promise;
    await wait(120);
    assert.equal(calls, 2);
  },
);

test(
  'host request lookup has finite cancellation and does not expose adapter errors',
  { timeout: 6000 },
  async (t) => {
    let behavior: 'error' | 'denied' | 'hung' = 'error',
      roleChecks = 0;
    const cancelled = deferred<void>();
    const stub = {
      store: {
        profile: 'scoped',
        requireActiveRole: async () => {
          roleChecks++;
        },
      },
    } as unknown as RunService;
    const server = createRunApi(stub, {
      auth: {
        resolve(_req, signal) {
          if (behavior === 'error') throw Error('private adapter credentials');
          if (behavior === 'denied') throw new BoundaryError(403, 'private_host_policy_detail');
          signal?.addEventListener('abort', () => cancelled.resolve(), { once: true });
          return new Promise<Session>(() => {});
        },
      },
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    });
    const address = server.address();
    assert(address && typeof address !== 'string');
    const call = () =>
      fetch('http://127.0.0.1:' + address.port + '/v1/session', {
        signal: AbortSignal.timeout(5000),
      });
    const first = await call();
    assert.equal(first.status, 503);
    assert.deepEqual(await first.json(), { error: 'service_unavailable' });
    behavior = 'denied';
    const denied = await call();
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: 'authentication_required' });
    behavior = 'hung';
    const hung = await call();
    await cancelled.promise;
    assert.equal(hung.status, 401);
    assert.deepEqual(await hung.json(), { error: 'authentication_required' });
    assert.equal(roleChecks, 0);
    for (const interval of [0, 50, 45001, Infinity, NaN])
      assert.throws(
        () =>
          createRunApi(stub, {
            auth: { resolve: () => ({ principal: owner, expiresAt: Date.now() + 1 }) },
            streamReauthorizationMs: interval,
          }),
        /invalid_stream_reauthorization_interval/,
      );
  },
);
