import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool, type PoolClient } from 'pg';
import { setTimeout as wait } from 'node:timers/promises';
import { digest } from '../../src/contracts';
import { retirementAnchor, type RetirementRecord } from '../../src/report-retirement';
import {
  PostgresRetirementJournal,
  provisionPostgresRetirementJournal,
} from '../../src/retirement-journal-postgres';

const fixture = process.env.SCOPED_JOURNAL_TEST_DATABASE_URL;
const sample = (eventId: number): RetirementRecord => ({
  tombstone: {
    version: 1,
    kind: 'report-content-retired',
    runId: randomUUID(),
    tenantId: 'journal-fixture-tenant',
    requestId: randomUUID(),
    requestHash: digest('synthetic request'),
    owner: 'synthetic-runner',
    sourceDigest: digest('synthetic source'),
    inputDigest: digest('synthetic input'),
    expiresAt: 1000,
    retiredAt: 3000,
    terminalStatus: 'succeeded',
  },
  actor: {
    kind: 'maintenance-database-owner',
    databaseLogin: 'fixture',
    tenantId: 'journal-fixture-tenant',
  },
  resultDigest: digest('synthetic result'),
  sharedHash: digest('synthetic shared metadata'),
  epoch: 1,
  terminal: { id: String(eventId - 1), key: 'terminal', type: 'succeeded', occurredAt: 2000 },
  eventId: String(eventId),
});

test(
  'independent PostgreSQL retirement journal binds durable CAS, capacity and a live freeze',
  {
    skip: !fixture,
    timeout: 60000,
  },
  async (t) => {
    const url = new URL(fixture!);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.pathname, '/journal_adapter_test');
    const options = {
      connectionString: fixture,
      connectionTimeoutMillis: 3000,
      query_timeout: 5000,
      max: 2,
    };
    const first = new Pool({ ...options, application_name: 'journal-adapter-first' }),
      second = new Pool({ ...options, application_name: 'journal-adapter-second' });
    // Active-session errors belong to the adapter; idle pool errors belong to
    // this test-owned host pool.
    first.on('error', () => {});
    second.on('error', () => {});
    t.after(async () => {
      await Promise.all([first.end(), second.end()]);
    });
    const binding = { journalId: randomUUID(), scope: digest('synthetic deployment') };
    const left = new PostgresRetirementJournal(first, binding),
      right = new PostgresRetirementJournal(second, binding);
    // Provisioning never adopts a runtime database or partially created schema.
    await first.query('CREATE TABLE public.isnt_runtime_scope (profile text)');
    await assert.rejects(
      provisionPostgresRetirementJournal(first, binding),
      /retirement_journal_owner_required/,
    );
    await first.query('DROP TABLE public.isnt_runtime_scope');
    await first.query('CREATE SCHEMA isnt_retirement_journal');
    await assert.rejects(
      provisionPostgresRetirementJournal(first, binding),
      /retirement_journal_catalog_mismatch/,
    );
    await first.query('DROP SCHEMA isnt_retirement_journal');
    await assert.rejects(left.readLatest(), /retirement_journal_catalog_mismatch/);
    await provisionPostgresRetirementJournal(first, binding);
    await provisionPostgresRetirementJournal(second, binding);
    const readOnly = new Pool({ ...options, options: '-c default_transaction_read_only=on' });
    readOnly.on('error', () => {});
    t.after(() => readOnly.end());
    await assert.rejects(
      new PostgresRetirementJournal(readOnly, binding).readLatest(),
      /retirement_journal_owner_required/,
    );
    await assert.rejects(
      provisionPostgresRetirementJournal(readOnly, binding),
      /retirement_journal_owner_required/,
    );

    await assert.rejects(
      provisionPostgresRetirementJournal(second, { ...binding, journalId: randomUUID() }),
      /retirement_journal_binding_mismatch/,
    );
    await assert.rejects(
      new PostgresRetirementJournal(second, { ...binding, scope: digest('wrong') }).readLatest(),
      /retirement_journal_binding_mismatch/,
    );
    const guestUrl = new URL(url);
    guestUrl.username = 'journal_fixture_guest';
    guestUrl.password = randomBytes(32).toString('hex');
    await first.query(`CREATE ROLE journal_fixture_guest LOGIN PASSWORD '${guestUrl.password}'`);
    const guest = new Pool({
      connectionString: guestUrl.href,
      connectionTimeoutMillis: 3000,
      query_timeout: 5000,
    });
    guest.on('error', () => {});
    t.after(() => guest.end());
    await assert.rejects(
      new PostgresRetirementJournal(guest, binding).readLatest(),
      /retirement_journal_owner_required/,
    );
    await assert.rejects(
      provisionPostgresRetirementJournal(guest, binding),
      /retirement_journal_owner_required/,
    );
    await first.query('GRANT USAGE ON SCHEMA isnt_retirement_journal TO PUBLIC');
    await assert.rejects(left.readLatest(), /retirement_journal_catalog_mismatch/);
    await first.query('REVOKE USAGE ON SCHEMA isnt_retirement_journal FROM PUBLIC');
    const initial = retirementAnchor(await left.readLatest());
    assert.equal(initial.count, 0);
    const a = sample(2),
      b = sample(4);
    // Competing callers share the exact same head. No second append is accepted
    // even if its NOWAIT acquisition occurs after the first commit.
    const raced = await Promise.allSettled([left.append(initial, a), right.append(initial, b)]);
    assert.equal(raced.filter((r) => r.status === 'fulfilled').length, 1);
    const loser = raced.find((r) => r.status === 'rejected');
    assert(loser?.status === 'rejected');
    assert.match(String(loser.reason), /journal_writers_frozen|retirement_journal_head_mismatch/);
    const firstState = await right.readLatest();
    assert.equal(firstState.records.length, 1);
    assert.deepEqual(firstState.records[0], raced[0]?.status === 'fulfilled' ? a : b);
    const firstHead = retirementAnchor(firstState);
    await assert.rejects(right.freeze(initial), /retirement_journal_head_mismatch/);
    await assert.rejects(left.append(initial, sample(6)), /retirement_journal_head_mismatch/);
    await assert.rejects(
      left.append(firstHead, firstState.records[0]!),
      /retirement_journal_invalid/,
    );
    await assert.rejects(
      left.append(firstHead, { ...sample(8), actor: { ...a.actor, tenantId: 'wrong-tenant' } }),
      /retirement_journal_invalid/,
    );
    assert.deepEqual(await left.readLatest(), firstState);
    // Dedicated transaction row lock rejects independent writers and competing
    // freezes without blocking; ordinary authoritative reads remain available.
    const frozen = await left.freeze(firstHead);
    try {
      await frozen.lease.assertFrozen(firstHead);
      assert.deepEqual(await frozen.lease.readLatest(), firstState);
      assert.deepEqual(await right.readLatest(), firstState);
      await assert.rejects(right.append(firstHead, sample(10)), /journal_writers_frozen/);
      await assert.rejects(right.freeze(firstHead), /journal_writers_frozen/);
      await assert.rejects(frozen.lease.assertFrozen(initial), /retirement_journal_head_mismatch/);
      await frozen.lease.assertFrozen(firstHead);
    } finally {
      await frozen.release();
      await frozen.release();
    }
    await assert.rejects(frozen.lease.assertFrozen(firstHead), /journal_freeze_required/);
    // Simulate a lost COMMIT acknowledgement after PostgreSQL actually commits.
    const next = sample(12);
    const originalConnect = first.connect.bind(first);
    let acknowledged = false;
    first.connect = (async () => {
      const client = await originalConnect();
      const query = client.query.bind(client);
      client.query = (async (...args: unknown[]) => {
        const result = await (query as (...values: unknown[]) => Promise<unknown>)(...args);
        if (args[0] === 'COMMIT' && !acknowledged) {
          acknowledged = true;
          throw Error('controlled lost commit acknowledgement');
        }
        return result;
      }) as PoolClient['query'];
      return client;
    }) as Pool['connect'];
    try {
      await assert.rejects(left.append(firstHead, next), /retirement_journal_unavailable/);
    } finally {
      first.connect = originalConnect;
    }
    assert(acknowledged);
    const confirmed = await right.readLatest(),
      confirmedHead = retirementAnchor(confirmed);
    assert.deepEqual(confirmed.records, [...firstState.records, next]);
    await assert.rejects(right.append(firstHead, next), /retirement_journal_head_mismatch/);
    await assert.rejects(right.append(confirmedHead, next), /retirement_journal_invalid/);
    // Kill only the actual test-owned dedicated freeze backend, identified by
    // application name and current disposable database. The old lease fails
    // closed, and the other pool can acquire the row lock after loss.
    const lost = await left.freeze(confirmedHead);
    try {
      const backend = (
        await second.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity
      WHERE datname=current_database() AND application_name='journal-adapter-first'
      AND state='idle in transaction' AND pid<>pg_backend_pid()`)
      ).rows;
      assert.equal(backend.length, 1);
      assert.equal(
        (await second.query('SELECT pg_terminate_backend($1) AS stopped', [backend[0]!.pid]))
          .rows[0].stopped,
        true,
      );
      await assert.rejects(
        lost.lease.assertFrozen(confirmedHead),
        /retirement_journal_freeze_lost/,
      );
      await assert.rejects(lost.lease.readLatest(), /retirement_journal_freeze_lost/);
    } finally {
      await lost.release();
      await lost.release();
    }
    const afterLoss = sample(14);
    // Termination is acknowledged asynchronously by PostgreSQL. Wait for the
    // specific terminated backend to disappear, never retry a journal append.
    for (let i = 0; i < 30; i++) {
      const row = (
        await second.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
      AND application_name='journal-adapter-first' AND state='idle in transaction'`)
      ).rowCount;
      if (!row) break;
      await wait(20);
    }
    await right.append(confirmedHead, afterLoss);
    const recovered = await left.readLatest();
    assert.deepEqual(recovered.records, [...confirmed.records, afterLoss]);
    // Corrupt only the owned fixture, then show missing positions fail closed.
    const corrupt = sample(16);
    await first.query('INSERT INTO isnt_retirement_journal.entries VALUES($1,$2)', [5, corrupt]);
    await assert.rejects(left.readLatest(), /retirement_journal_invalid/);
    await assert.rejects(
      right.append(retirementAnchor(recovered), sample(18)),
      /retirement_journal_invalid/,
    );
    await first.query('DELETE FROM isnt_retirement_journal.entries WHERE position=5');
    // Shape-only capacity setup uses 996 independently validated synthetic rows;
    // no report content or real maintenance authority is represented.
    const capacityRows = Array.from({ length: 999 - recovered.records.length }, (_, i) => ({
      position: recovered.records.length + i + 1,
      intent: sample(10000 + i * 2),
    }));
    await first.query(
      `INSERT INTO isnt_retirement_journal.entries(position,intent)
    SELECT position,intent FROM jsonb_to_recordset($1::jsonb) AS x(position integer,intent jsonb)`,
      [JSON.stringify(capacityRows)],
    );
    const near = await right.readLatest();
    assert.equal(near.records.length, 999);
    const final = sample(50000);
    await left.append(retirementAnchor(near), final);
    const full = await right.readLatest(),
      fullHead = retirementAnchor(full);
    assert.equal(full.records.length, 1000);
    assert.deepEqual(full.records.at(-1), final);
    await assert.rejects(right.append(fullHead, sample(50002)), /retirement_journal_capacity/);
    assert.deepEqual(await left.readLatest(), full);
    const fullFreeze = await right.freeze(fullHead);
    try {
      await fullFreeze.lease.assertFrozen(fullHead);
      assert.deepEqual(await fullFreeze.lease.readLatest(), full);
    } finally {
      await fullFreeze.release();
    }
  },
);
