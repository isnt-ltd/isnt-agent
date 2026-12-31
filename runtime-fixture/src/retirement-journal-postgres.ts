import type { Pool, PoolClient } from 'pg';
import { digest } from './contracts';
import {
  checkedRetirementAnchor,
  checkedRetirementSnapshot,
  retirementAnchor,
  type FrozenRetirementJournal,
  type RetirementAnchor,
  type RetirementJournal,
  type RetirementRecord,
  type RetirementSnapshot,
} from './report-retirement';

type Binding = Pick<RetirementSnapshot, 'journalId' | 'scope'>;
class JournalError extends Error {}
const fail = (message: string): never => {
  throw new JournalError(message);
};
const equal = (a: unknown, b: unknown) => digest(a) === digest(b);

function checkedBinding(binding: Binding): Binding {
  try {
    if (
      !binding ||
      Object.keys(binding).length !== 2 ||
      !Object.hasOwn(binding, 'journalId') ||
      !Object.hasOwn(binding, 'scope')
    )
      throw new Error();
    const snapshot = checkedRetirementSnapshot({ ...binding, records: [] });
    return Object.freeze({ journalId: snapshot.journalId, scope: snapshot.scope });
  } catch {
    return fail('retirement_journal_binding_invalid');
  }
}
function checkedAnchor(anchor: unknown) {
  try {
    return checkedRetirementAnchor(anchor);
  } catch {
    return fail('retirement_journal_invalid');
  }
}
function checkedSnapshot(snapshot: unknown): RetirementSnapshot {
  try {
    return checkedRetirementSnapshot(snapshot);
  } catch {
    return fail('retirement_journal_invalid');
  }
}
function sameHead(expected: RetirementAnchor, snapshot: RetirementSnapshot) {
  if (!equal(expected, retirementAnchor(snapshot))) fail('retirement_journal_head_mismatch');
}
function sanitized(error: unknown): JournalError {
  if (error instanceof JournalError) return error;
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === '55P03')
    return new JournalError('journal_writers_frozen');
  return new JournalError('retirement_journal_unavailable');
}

async function acquire(pool: Pool) {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw sanitized(error);
  }
  let failed = false,
    released = false;
  const onError = () => {
    failed = true;
  };
  client.on('error', onError);
  return {
    client,
    failed: () => failed,
    release(destroy = false) {
      if (released) return;
      released = true;
      client.release(destroy || failed);
      client.removeListener('error', onError);
    },
  };
}
async function transaction<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>) {
  const connection = await acquire(pool),
    c = connection.client;
  try {
    await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await c.query('SET LOCAL search_path=pg_catalog');
    const result = await fn(c);
    // An uncertain COMMIT acknowledgement is never retried here. The host
    // must obtain the authoritative head before attempting another operation.
    await c.query('COMMIT');
    connection.release();
    return result;
  } catch (error) {
    // Discard this session even if rollback is acknowledged. A failed COMMIT
    // might have reached the database, and rollback cannot prove otherwise.
    try {
      if (!connection.failed()) await c.query('ROLLBACK');
    } catch {
      // The discarded session cannot be reused; keep the original fixed error.
    } finally {
      connection.release(true);
    }
    throw sanitized(error);
  }
}

async function verifyAuthority(c: PoolClient) {
  const row = (
    await c.query<{ authorized: boolean }>(`
    SELECT (current_user=session_user AND
      (d.datdba=r.oid OR r.rolsuper) AND NOT pg_is_in_recovery()
      AND current_setting('transaction_read_only')='off'
      AND current_setting('fsync')='on'
      AND current_setting('full_page_writes')='on'
      AND to_regclass('public.isnt_runtime_scope') IS NULL
      AND to_regclass('public.runtime_runs') IS NULL
      AND to_regclass('public.shared_runs') IS NULL) AS authorized
    FROM pg_database d JOIN pg_roles r ON r.rolname=current_user
    WHERE d.datname=current_database()`)
  ).rows[0];
  if (!row?.authorized) fail('retirement_journal_owner_required');
}
async function verifyCatalog(c: PoolClient) {
  const schema = (
    await c.query<{ authorized: boolean }>(`
    SELECT (n.nspowner=r.oid AND NOT EXISTS (
      SELECT 1 FROM aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) a
      WHERE a.grantee<>n.nspowner)) AS authorized
    FROM pg_namespace n JOIN pg_roles r ON r.rolname=current_user
    WHERE n.nspname='isnt_retirement_journal'`)
  ).rows[0];
  if (!schema?.authorized) fail('retirement_journal_catalog_mismatch');
  const tables = (
    await c.query<{ name: string; authorized: boolean }>(`
    SELECT t.relname AS name,(t.relowner=r.oid AND t.relkind='r' AND t.relpersistence='p'
      AND NOT EXISTS(SELECT 1 FROM aclexplode(COALESCE(t.relacl,acldefault('r',t.relowner))) a
        WHERE a.grantee<>t.relowner)) AS authorized
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_roles r ON r.rolname=current_user
    WHERE n.nspname='isnt_retirement_journal' AND t.relname IN ('binding','entries')
    ORDER BY t.relname`)
  ).rows;
  if (
    tables.length !== 2 ||
    tables[0]?.name !== 'binding' ||
    tables[1]?.name !== 'entries' ||
    !tables.every((table) => table.authorized)
  )
    fail('retirement_journal_catalog_mismatch');
}
async function readBinding(c: PoolClient, binding: Binding, lock = false) {
  const rows = (
    await c.query<{ singleton: boolean; version: number; journalId: string; scope: string }>(
      'SELECT singleton,version,journal_id AS "journalId",scope FROM isnt_retirement_journal.binding LIMIT 2' +
        (lock ? ' FOR UPDATE NOWAIT' : ''),
    )
  ).rows;
  if (
    rows.length !== 1 ||
    rows[0]?.singleton !== true ||
    rows[0].version !== 1 ||
    rows[0].journalId !== binding.journalId ||
    rows[0].scope !== binding.scope
  )
    fail('retirement_journal_binding_mismatch');
}
async function readSnapshot(c: PoolClient, binding: Binding) {
  const rows = (
    await c.query<{ position: number; intent: unknown }>(
      'SELECT position,intent FROM isnt_retirement_journal.entries ORDER BY position LIMIT 1001',
    )
  ).rows;
  if (rows.some((row, index) => row.position !== index + 1)) fail('retirement_journal_invalid');
  return checkedSnapshot({ ...binding, records: rows.map((row) => row.intent) });
}
async function currentSnapshot(c: PoolClient, binding: Binding, lock = false) {
  await verifyAuthority(c);
  await verifyCatalog(c);
  await readBinding(c, binding, lock);
  return readSnapshot(c, binding);
}

/** Explicit offline provisioning into an existing independent, host-owned database.
 * Never adopts a partial schema or overwrites an existing binding or record. */
export async function provisionPostgresRetirementJournal(
  pool: Pool,
  supplied: Binding,
): Promise<void> {
  const binding = checkedBinding(supplied);
  await transaction(pool, async (c) => {
    await verifyAuthority(c);
    await c.query("SET LOCAL synchronous_commit='on'");
    const lock = (
      await c.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtext('isnt_retirement_journal_provision_v1')) AS locked",
      )
    ).rows[0];
    if (!lock?.locked) fail('journal_writers_frozen');
    const exists = (
      await c.query<{ exists: boolean }>(`SELECT EXISTS (
      SELECT 1 FROM pg_namespace WHERE nspname='isnt_retirement_journal') AS exists`)
    ).rows[0]?.exists;
    if (!exists) {
      await c.query(`CREATE SCHEMA isnt_retirement_journal AUTHORIZATION CURRENT_USER;
        REVOKE ALL ON SCHEMA isnt_retirement_journal FROM PUBLIC;
        CREATE TABLE isnt_retirement_journal.binding (
          singleton boolean PRIMARY KEY CHECK(singleton),
          version integer NOT NULL CHECK(version=1),
          journal_id text NOT NULL CHECK(journal_id::uuid IS NOT NULL),
          scope text NOT NULL CHECK(scope ~ '^[a-f0-9]{64}$')
        );
        CREATE TABLE isnt_retirement_journal.entries (
          position integer PRIMARY KEY CHECK(position BETWEEN 1 AND 1000),
          intent jsonb NOT NULL
        );
        REVOKE ALL ON ALL TABLES IN SCHEMA isnt_retirement_journal FROM PUBLIC`);
      await c.query('INSERT INTO isnt_retirement_journal.binding VALUES(true,1,$1,$2)', [
        binding.journalId,
        binding.scope,
      ]);
    }
    await currentSnapshot(c, binding, true);
  });
}

/** The host owns the independent authenticated pool and its lifecycle. This
 * adapter never connects to the protected run database or to a caller URL. */
export class PostgresRetirementJournal implements RetirementJournal {
  private readonly binding: Binding;
  constructor(
    private readonly pool: Pool,
    binding: Binding,
  ) {
    this.binding = checkedBinding(binding);
  }

  async readLatest(): Promise<RetirementSnapshot> {
    return transaction(this.pool, (c) => currentSnapshot(c, this.binding));
  }

  async append(expected: RetirementAnchor, intent: RetirementRecord): Promise<void> {
    const head = checkedAnchor(expected);
    // Parse/copy the bounded proposed intent before waiting for the pool.
    const record = checkedSnapshot({ ...this.binding, records: [intent] }).records[0]!;
    await transaction(this.pool, async (c) => {
      await c.query("SET LOCAL synchronous_commit='on'");
      const snapshot = await currentSnapshot(c, this.binding, true);
      sameHead(head, snapshot);
      if (snapshot.records.length >= 1000) fail('retirement_journal_capacity');
      const next = checkedSnapshot({ ...snapshot, records: [...snapshot.records, record] });
      await c.query('INSERT INTO isnt_retirement_journal.entries(position,intent) VALUES($1,$2)', [
        next.records.length,
        record,
      ]);
      // Validate the exact next head before commit, even if the catalog
      // contains an unexpected trigger or the inserted value was transformed.
      sameHead(retirementAnchor(next), await readSnapshot(c, this.binding));
    });
  }

  async freeze(
    expected: RetirementAnchor,
  ): Promise<{ lease: FrozenRetirementJournal; release(): Promise<void> }> {
    const head = checkedAnchor(expected);
    const connection = await acquire(this.pool),
      c = connection.client;
    const identity = async (assign = false) =>
      (
        await c.query<{ pid: number; xid: string | null }>(
          'SELECT pg_backend_pid() AS pid,' +
            (assign ? 'pg_current_xact_id()' : 'pg_current_xact_id_if_assigned()') +
            '::text AS xid',
        )
      ).rows[0];
    let original: Awaited<ReturnType<typeof identity>>;
    try {
      await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await c.query('SET LOCAL search_path=pg_catalog');
      sameHead(head, await currentSnapshot(c, this.binding, true));
      original = await identity(true);
      if (!original?.xid) fail('retirement_journal_freeze_lost');
    } catch (error) {
      try {
        if (!connection.failed()) await c.query('ROLLBACK');
      } catch {
        // The discarded session cannot be reused; keep the original fixed error.
      } finally {
        connection.release(true);
      }
      throw sanitized(error);
    }
    let active = true;
    let pending = Promise.resolve();
    let released: Promise<void> | undefined;
    const verify = (): Promise<RetirementSnapshot> => {
      if (released) return Promise.reject(new JournalError('journal_freeze_required'));
      if (!active) return Promise.reject(new JournalError('retirement_journal_freeze_lost'));
      const operation = pending.then(async () => {
        if (!active || connection.failed()) fail('retirement_journal_freeze_lost');
        try {
          const current = await identity();
          if (!current?.xid || current.pid !== original?.pid || current.xid !== original.xid)
            fail('retirement_journal_freeze_lost');
          const snapshot = await currentSnapshot(c, this.binding);
          sameHead(head, snapshot);
          return snapshot;
        } catch {
          active = false;
          return fail('retirement_journal_freeze_lost');
        }
      });
      pending = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    };
    return {
      lease: {
        readLatest: verify,
        assertFrozen: async (anchor) => {
          if (released) fail('journal_freeze_required');
          if (!equal(checkedAnchor(anchor), head)) fail('retirement_journal_head_mismatch');
          await verify();
        },
      },
      release() {
        if (!released) {
          const lost = !active || connection.failed();
          active = false;
          released = pending.then(async () => {
            try {
              if (!lost && !connection.failed()) await c.query('ROLLBACK');
            } catch (error) {
              if (!connection.failed()) throw sanitized(error);
            } finally {
              connection.release(true);
            }
          });
        }
        return released;
      },
    };
  }
}
