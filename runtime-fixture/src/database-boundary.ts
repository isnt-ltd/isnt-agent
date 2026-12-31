import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Store, type ScopedPostgresTransport, type ScopedProductionPolicy } from './store';
import { tenantIdSchema } from './contracts';

export interface ScopedInstallation {
  tenants: readonly { tenantId: string; role: string }[];
  executorRole: string;
  authorityRole: string;
}
export type DatabaseAccess =
  { kind: 'tenant'; tenantId: string } | { kind: 'executor' } | { kind: 'authority' };

const linked = ['shared_runs', 'runtime_events', 'runtime_audit', 'runtime_proposals'];
const tenantLinked = [
  'runtime_effects',
  'runtime_decisions',
  'runtime_revisions',
  'runtime_cancellations',
  'runtime_reconciliations',
];
const protectedTables = [
  'runtime_runs',
  'runtime_role_revocations',
  'runtime_outbox',
  ...linked,
  ...tenantLinked,
];
const metadata = ['isnt_runtime_scope', 'isnt_runtime_bindings', 'isnt_runtime_roles'];
const commandSources = [
  ['start', 'runtime_runs'],
  ['cancel', 'runtime_cancellations'],
  ['review', 'runtime_decisions'],
  ['revise', 'runtime_revisions'],
  ['reconcile', 'runtime_reconciliations'],
] as const;

const securedTables = [...protectedTables, 'isnt_runtime_roles'];
const relations = [
  ...metadata,
  ...protectedTables,
  'runtime_events_id_seq',
  'runtime_audit_id_seq',
];

// Bind the generated policy expressions and grants to what PostgreSQL actually
// installed. Deparsed expressions avoid comparing source whitespace. Sorted
// ACL entries also cover PUBLIC and column-level rights inherited by a login.
async function catalogFingerprint(c: PoolClient, portable: boolean) {
  // PostgreSQL assigns different role OIDs in a restored cluster. Canonical
  // names preserve grants across logical restore without accepting drift.
  const grantee = portable
    ? "CASE WHEN grantee=0 THEN 'PUBLIC' ELSE 'role:' || pg_get_userbyid(grantee) END AS grantee"
    : 'grantee';
  const policies = await c.query(
    `SELECT tablename,policyname,permissive,roles,cmd,qual,with_check
    FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename=ANY($1)
    ORDER BY tablename,policyname`,
    [securedTables],
  );
  const privileges = await c.query(
    `WITH objects AS (
      SELECT oid,relname,relacl FROM pg_catalog.pg_class
      WHERE relnamespace='public'::regnamespace AND relname=ANY($1)
    ), grants AS (
      SELECT relname,''::name AS column_name,relacl AS acl FROM objects
      UNION ALL
      SELECT relname,attname,attacl FROM objects JOIN pg_catalog.pg_attribute ON attrelid=objects.oid
        WHERE attnum>0 AND NOT attisdropped AND attacl IS NOT NULL
    )
    SELECT relname,column_name,${grantee},privilege_type,is_grantable FROM grants
    CROSS JOIN LATERAL pg_catalog.aclexplode(acl)
    ORDER BY relname,column_name,grantee,privilege_type,is_grantable`,
    [relations],
  );
  return createHash('sha256')
    .update(JSON.stringify([policies.rows, privileges.rows]))
    .digest('hex');
}
function bindingFingerprint(catalog: string, login: string, kind: string, tenant: string | null) {
  return createHash('sha256')
    .update(JSON.stringify([catalog, login, kind, tenant]))
    .digest('hex');
}

async function verifyLogin(c: PoolClient, role: string) {
  const result = await c.query(
    `SELECT 1 FROM pg_roles r WHERE rolname=$1 AND rolcanlogin
    AND NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
    AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid)
    AND NOT has_schema_privilege(r.oid,'public','CREATE')
    AND NOT has_database_privilege(r.oid,current_database(),'CREATE')
    AND NOT EXISTS(SELECT 1 FROM pg_class WHERE relnamespace='public'::regnamespace AND relowner=r.oid)`,
    [role],
  );
  if (!result.rowCount) throw new Error('unsafe_runtime_role');
}

// The migration owner runs this once after RunService.init and executor binding.
// Logins must already be dedicated, unprivileged, and held by separate hosts.
export async function installScopedDatabaseBoundary(owner: Store, config: ScopedInstallation) {
  if (owner.profile !== 'scoped' || !config.tenants.length)
    throw new Error('invalid_database_installation');
  const names = [
    config.executorRole,
    config.authorityRole,
    ...config.tenants.map((item) => item.role),
  ];
  if (
    new Set(names).size !== names.length ||
    names.some((name) => !/^[a-z][a-z0-9_]{0,62}$/.test(name)) ||
    new Set(config.tenants.map((item) => item.tenantId)).size !== config.tenants.length ||
    config.tenants.some((item) => !tenantIdSchema.safeParse(item.tenantId).success)
  )
    throw new Error('invalid_database_installation');
  await owner.tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('isnt-runtime-profile-v1',0))");
    const existing = await c.query(
      `SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=ANY($1)`,
      [protectedTables],
    );
    if (existing.rowCount) throw new Error('database_policies_already_present');
    await c.query(
      `CREATE TABLE public.isnt_runtime_roles(login name PRIMARY KEY,tenant_id text UNIQUE,kind text NOT NULL,fingerprint text NOT NULL)`,
    );
    for (const role of names) {
      await verifyLogin(c, role);
      const existingGrants = await c.query(
        `SELECT 1 FROM pg_class
        WHERE relnamespace='public'::regnamespace AND relname=ANY($2)
        AND (has_table_privilege($1,oid,'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
        OR has_any_column_privilege($1,oid,'SELECT, INSERT, UPDATE, REFERENCES'))`,
        [role, [...protectedTables, ...metadata]],
      );
      const existingSequenceRights = await c.query(
        `SELECT 1 WHERE
        has_sequence_privilege($1,'public.runtime_events_id_seq','SELECT, UPDATE, USAGE') OR
        has_sequence_privilege($1,'public.runtime_audit_id_seq','SELECT, UPDATE, USAGE')`,
        [role],
      );
      if (existingGrants.rowCount || existingSequenceRights.rowCount)
        throw new Error('runtime_role_already_privileged');
    }
    await c.query('ALTER TABLE public.runtime_runs ADD UNIQUE(tenant_id,id)');
    for (const table of tenantLinked) {
      await c.query(
        `ALTER TABLE public.${table} ADD FOREIGN KEY(tenant_id,run_id) REFERENCES public.runtime_runs(tenant_id,id)`,
      );
    }
    for (const table of protectedTables) {
      await c.query(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
      await c.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
    }
    const all = [...metadata, ...protectedTables].map((table) => 'public.' + table).join(',');
    for (const role of names) {
      const tenant = config.tenants.find((item) => item.role === role)?.tenantId;
      const login = '"' + role + '"';
      await c.query(`GRANT USAGE ON SCHEMA public TO ${login}`);
      if (role === config.authorityRole) {
        await c.query(`GRANT SELECT ON public.isnt_runtime_scope,public.isnt_runtime_bindings,
          public.isnt_runtime_roles,public.runtime_role_revocations TO ${login}`);
        await c.query(
          `GRANT INSERT(tenant_id,actor_id,role) ON public.runtime_role_revocations TO ${login}`,
        );
        await c.query(
          `CREATE POLICY withdraw_role ON public.runtime_role_revocations TO ${login} USING(true) WITH CHECK(true)`,
        );
        continue;
      }
      await c.query(`GRANT SELECT ON ${all} TO ${login}`);
      await c.query(
        `GRANT USAGE ON SEQUENCE public.runtime_events_id_seq,public.runtime_audit_id_seq TO ${login}`,
      );
      if (!tenant) {
        await c.query(`GRANT UPDATE(status,result,report_epoch,recovery_attempt,recovery_due,recovery_state,recovery_reason)
          ON public.runtime_runs TO ${login}`);
        await c.query(`GRANT UPDATE(attempts,last_attempt_at,next_attempt_at,delivery_status,delivery_reason,dispatched,start_attempted)
          ON public.runtime_outbox TO ${login}`);
        await c.query(`GRANT UPDATE(status,epoch,result) ON public.runtime_effects TO ${login}`);
        await c.query(`GRANT UPDATE(result) ON public.runtime_reconciliations TO ${login}`);
        await c.query(`GRANT INSERT ON public.runtime_audit,public.runtime_events TO ${login}`);
        for (const table of protectedTables)
          await c.query(
            `CREATE POLICY executor_access ON public.${table} TO ${login} USING(true) WITH CHECK(true)`,
          );
        continue;
      }
      await c.query(`GRANT INSERT ON public.runtime_revisions,public.runtime_proposals,
        public.runtime_decisions,public.shared_runs,public.runtime_cancellations TO ${login}`);
      await c.query(`GRANT INSERT(id,tenant_id,request_id,input,request_hash,principal,status,current_digest,execution_kind)
        ON public.runtime_runs TO ${login}`);
      await c.query(
        `GRANT INSERT(operation_id,run_id,tenant_id) ON public.runtime_effects TO ${login}`,
      );
      await c.query(
        `GRANT INSERT(id,run_id,tenant_id,request_id,command,principal) ON public.runtime_reconciliations TO ${login}`,
      );
      await c.query(
        `GRANT INSERT(id,kind,reference_id,dispatched) ON public.runtime_outbox TO ${login}`,
      );
      await c.query(`GRANT INSERT(run_id,source_key,type) ON public.runtime_events TO ${login}`);
      await c.query(
        `GRANT INSERT(run_id,source_key,principal,action) ON public.runtime_audit TO ${login}`,
      );
      await c.query(`GRANT UPDATE(status,current_digest) ON public.runtime_runs TO ${login}`);
      await c.query(`GRANT UPDATE(status) ON public.runtime_effects TO ${login}`);
      await c.query(`GRANT UPDATE(result) ON public.runtime_reconciliations TO ${login}`);
      // The login and transaction context must agree. A caller setting another
      // tenant's GUC still has only the policies of its own database login.
      const scope = `current_setting('isnt.tenant',true)='${tenant}'`;
      for (const table of protectedTables) {
        let predicate: string;
        if (table === 'runtime_runs' || table === 'runtime_role_revocations')
          predicate = `tenant_id='${tenant}'`;
        else if (table === 'runtime_outbox')
          predicate = commandSources
            .map(
              ([kind, source]) =>
                `(kind='${kind}' AND EXISTS(SELECT 1 FROM public.${source} r WHERE r.id=runtime_outbox.reference_id))`,
            )
            .join(' OR ');
        else {
          const parent = `EXISTS(SELECT 1 FROM public.runtime_runs r WHERE r.id=${table}.run_id)`;
          predicate = tenantLinked.includes(table) ? `tenant_id='${tenant}' AND ${parent}` : parent;
        }
        const condition = `${scope} AND (${predicate})`;
        const checks: Record<string, string> = {
          runtime_outbox: 'NOT dispatched',
          runtime_runs: "status IN ('admitted','awaiting_review','cancelled')",
          runtime_effects: "status IN ('pending','superseded')",
          runtime_reconciliations: `result IS NULL OR (expires_at<=clock_timestamp() AND result='{"status":"lookup_expired"}'::jsonb)`,
        };
        const check = checks[table] ? `${condition} AND (${checks[table]})` : condition;
        await c.query(
          `CREATE POLICY tenant_${names.indexOf(role)} ON public.${table} TO ${login} USING(${condition}) WITH CHECK(${check})`,
        );
      }
    }
    await c.query(
      'CREATE POLICY login_binding ON public.isnt_runtime_roles FOR SELECT USING(login=current_user)',
    );
    const catalog = await catalogFingerprint(c, true);
    for (const login of names) {
      const tenant = config.tenants.find((item) => item.role === login)?.tenantId ?? null;
      const kind = tenant ? 'tenant' : login === config.authorityRole ? 'authority' : 'executor';
      await c.query('INSERT INTO public.isnt_runtime_roles VALUES($1,$2,$3,$4)', [
        login,
        tenant,
        kind,
        'v2:' + bindingFingerprint(catalog, login, kind, tenant),
      ]);
    }
    await c.query('ALTER TABLE public.isnt_runtime_roles ENABLE ROW LEVEL SECURITY');
    await c.query('ALTER TABLE public.isnt_runtime_roles FORCE ROW LEVEL SECURITY');
  });
}

const verified = new WeakMap<Store, DatabaseAccess>();
export function verifiedDatabaseAccess(store: Store) {
  return verified.get(store);
}

export async function openScopedDatabase(
  url: string,
  access: DatabaseAccess,
  transport?: ScopedPostgresTransport,
) {
  access = Object.freeze({ ...access });
  const store = new Store(url, 'scoped', access, transport);
  try {
    await store.checkReady();
    await store.tx(async (c) => {
      const {
        rows: [role],
      } =
        await c.query(`SELECT current_user AS login,kind,tenant_id,fingerprint FROM public.isnt_runtime_roles
        WHERE login=current_user AND current_user=session_user`);
      if (
        !role ||
        role.kind !== access.kind ||
        role.tenant_id !== (access.kind === 'tenant' ? access.tenantId : null)
      )
        throw new Error('runtime_role_mismatch');
      await verifyLogin(c, role.login);
      const protectedRelations = await c.query(
        `SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace='public'::regnamespace
        AND relname=ANY($1) AND relrowsecurity AND relforcerowsecurity AND row_security_active(oid)`,
        [securedTables],
      );
      if (protectedRelations.rowCount !== securedTables.length)
        throw new Error('runtime_rls_required');
      const portable = typeof role.fingerprint === 'string' && role.fingerprint.startsWith('v2:');
      const catalog = await catalogFingerprint(c, portable);
      const expectedFingerprint =
        (portable ? 'v2:' : '') +
        bindingFingerprint(catalog, role.login, role.kind, role.tenant_id);
      if (role.fingerprint !== expectedFingerprint) throw new Error('runtime_policy_mismatch');
    });
    verified.set(store, access);
    return store;
  } catch (error) {
    await store.close();
    throw error;
  }
}

/** Open a pre-bound worker or dispatcher without any migration privileges. */
export async function openScopedExecutor(
  url: string,
  expected: { address: string; namespace: string; destination: string },
  transport?: ScopedPostgresTransport,
  deployment?: { policy?: ScopedProductionPolicy },
) {
  const store = await openScopedDatabase(url, { kind: 'executor' }, transport);
  try {
    await store.checkReady(expected, deployment);
    const destination = await store.db.query(
      "SELECT value FROM public.isnt_runtime_bindings WHERE name='destination'",
    );
    if (!expected.destination || destination.rows[0]?.value !== expected.destination)
      throw new Error('runtime_executor_binding_mismatch');
    return store;
  } catch (error) {
    await store.close();
    throw error;
  }
}

export const scopedOperationalSnapshotCap = 1000;

export type ScopedOperationalSnapshot =
  | {
      status: 'available';
      observedAt: string;
      runs: {
        admitted: number;
        processing: number;
        awaitingReview: number;
        approved: number;
        approvedUnconfirmed: number;
        approvedRecoveryDue: number;
        unknownExternalResult: number;
      };
      effects: { dispatching: number; unknownExternalResult: number };
      delivery: {
        pending: number;
        readyStarts: number;
        readyCommands: number;
        delayed: number;
        oldestReadyAgeMs: number | null;
      };
    }
  | { status: 'capped'; cap: number; sources: ('runs' | 'effects' | 'delivery')[] }
  | { status: 'unavailable' };

/** Authoritative, point-in-time deployment-wide counts for a trusted executor host.
 * No tenant or row identity crosses this boundary. Capped or failed observations
 * are explicitly unavailable for interpreting exact counts or health. */
export async function readScopedOperationalSnapshot(
  store: Store,
): Promise<ScopedOperationalSnapshot> {
  if (verifiedDatabaseAccess(store)?.kind !== 'executor')
    throw new Error('verified_runtime_executor_required');
  const cap = scopedOperationalSnapshotCap;
  try {
    return await store.tx(async (c) => {
      await c.query(
        'SET TRANSACTION READ ONLY; SET LOCAL statement_timeout=750; SET LOCAL lock_timeout=250',
      );
      // Verify the live executor role and unconditional SELECT policies used by
      // these three sources; a role/policy narrowing must not look like zero.
      const result = await c.query(
        `WITH permitted AS (
          SELECT 1 FROM public.isnt_runtime_roles
          WHERE login=current_user AND current_user=session_user AND kind='executor' AND tenant_id IS NULL
            AND row_security_active('public.runtime_runs'::regclass)
            AND row_security_active('public.runtime_effects'::regclass)
            AND row_security_active('public.runtime_outbox'::regclass)
            AND (SELECT count(*) FROM pg_catalog.pg_policies
              WHERE schemaname='public' AND tablename=ANY(ARRAY['runtime_runs','runtime_effects','runtime_outbox'])
                AND policyname='executor_access' AND permissive='PERMISSIVE'
                AND cmd IN ('ALL','SELECT') AND roles=ARRAY[current_user]::name[] AND qual='true')=3
            AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_policies
              WHERE schemaname='public' AND tablename=ANY(ARRAY['runtime_runs','runtime_effects','runtime_outbox'])
                AND permissive='RESTRICTIVE')
        ), run_sample AS MATERIALIZED (
          SELECT status,recovery_state,recovery_due FROM public.runtime_runs
          WHERE status IN ('admitted','processing','awaiting_review','approved','unknown_external_result')
          LIMIT $1
        ), effect_sample AS MATERIALIZED (
          SELECT status FROM public.runtime_effects WHERE status IN ('dispatching','unknown_external_result')
          LIMIT $1
        ), delivery_sample AS MATERIALIZED (
          SELECT kind,next_attempt_at FROM public.runtime_outbox WHERE NOT dispatched LIMIT $1
        ), r AS (
          SELECT count(*)::int AS n,
            count(*) FILTER(WHERE status='admitted')::int AS admitted,
            count(*) FILTER(WHERE status='processing')::int AS processing,
            count(*) FILTER(WHERE status='awaiting_review')::int AS "awaitingReview",
            count(*) FILTER(WHERE status='approved')::int AS approved,
            count(*) FILTER(WHERE status='approved' AND recovery_state='unconfirmed')::int AS "approvedUnconfirmed",
            count(*) FILTER(WHERE status='approved' AND recovery_due<=statement_timestamp())::int AS "approvedRecoveryDue",
            count(*) FILTER(WHERE status='unknown_external_result')::int AS "unknownExternalResult"
          FROM run_sample
        ), e AS (
          SELECT count(*)::int AS n,
            count(*) FILTER(WHERE status='dispatching')::int AS dispatching,
            count(*) FILTER(WHERE status='unknown_external_result')::int AS "unknownExternalResult"
          FROM effect_sample
        ), d AS (
          SELECT count(*)::int AS pending,
            count(*) FILTER(WHERE kind='start' AND next_attempt_at<=statement_timestamp())::int AS "readyStarts",
            count(*) FILTER(WHERE kind<>'start' AND next_attempt_at<=statement_timestamp())::int AS "readyCommands",
            count(*) FILTER(WHERE next_attempt_at>statement_timestamp())::int AS delayed,
            floor(extract(epoch FROM statement_timestamp()-min(next_attempt_at) FILTER(WHERE next_attempt_at<=statement_timestamp()))*1000)::float8 AS "oldestReadyAgeMs"
          FROM delivery_sample
        ) SELECT statement_timestamp() AS "observedAt", row_to_json(r) AS runs,
          row_to_json(e) AS effects,row_to_json(d) AS delivery FROM permitted,r,e,d`,
        [cap + 1],
      );
      const row = result.rows[0];
      if (result.rowCount !== 1 || !row) return { status: 'unavailable' };
      const { n: runRows, ...runs } = row.runs;
      const { n: effectRows, ...effects } = row.effects;
      const delivery = row.delivery;
      const sources: ('runs' | 'effects' | 'delivery')[] = [];
      if (runRows > cap) sources.push('runs');
      if (effectRows > cap) sources.push('effects');
      if (delivery.pending > cap) sources.push('delivery');
      if (sources.length) return { status: 'capped', cap, sources };
      return {
        status: 'available',
        observedAt: row.observedAt.toISOString(),
        runs,
        effects,
        delivery,
      };
    });
  } catch {
    return { status: 'unavailable' };
  }
}
