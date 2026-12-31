import assert from 'node:assert/strict';
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { rootCertificates } from 'node:tls';
import test from 'node:test';
import { Client } from 'pg';
import { runtimeDatabaseConfig } from '../../src/database-config';
import {
  installScopedDatabaseBoundary,
  openScopedDatabase,
  openScopedExecutor,
} from '../../src/database-boundary';
import { Store, scopedDatabaseOptions, type ScopedPostgresTransport } from '../../src/store';
import { RunService } from '../src/service';

const database = 'scoped_test',
  host = 'postgres.private.example',
  port = 15432;
const url = `postgres://runner:synthetic@${host}:${port}/${database}`;
const target = { host, port, database };
const ca = rootCertificates.find((pem) => new X509Certificate(pem).ca)!;

test('scoped PostgreSQL transport is explicit, authenticated, and copied independently of ambient defaults', async () => {
  const bytes = Buffer.from(ca),
    config = { ...target, ca: bytes };
  const prior = process.env.PGSSLMODE;
  process.env.PGSSLMODE = 'disable';
  try {
    const options = scopedDatabaseOptions(url, config);
    const ssl = options.ssl as { rejectUnauthorized: boolean; ca: string };
    assert.equal(ssl.rejectUnauthorized, true);
    assert.equal(
      new X509Certificate(ssl.ca).fingerprint256,
      new X509Certificate(ca).fingerprint256,
    );
    bytes.fill(0);
    assert.equal(
      new X509Certificate(ssl.ca).fingerprint256,
      new X509Certificate(ca).fingerprint256,
    );
    const driver = new Client(options) as unknown as {
      connectionParameters: Record<string, unknown>;
    };
    assert.equal(driver.connectionParameters.host, host);
    assert.equal(driver.connectionParameters.port, port);
    assert.equal(driver.connectionParameters.ssl, ssl);
    assert.deepEqual(scopedDatabaseOptions(url, target).ssl, { rejectUnauthorized: true });
    assert.equal(
      scopedDatabaseOptions('postgres://runner:synthetic@127.0.0.1:15432/scoped_test').ssl,
      false,
    );
    assert.throws(() => scopedDatabaseOptions(url), /scoped_database_url_required/);
    assert.throws(
      () => new Store(url, 'fixture', undefined, target),
      /scoped_postgres_transport_invalid/,
    );
    const store = new Store(url, 'scoped', undefined, { ...target, ca });
    try {
      assert.deepEqual(store.pool.options.ssl, ssl);
      assert.equal(store.pool.options.host, host);
    } finally {
      await store.close();
    }
  } finally {
    if (prior === undefined) delete process.env.PGSSLMODE;
    else process.env.PGSSLMODE = prior;
  }
});

test('scoped PostgreSQL transport denies misbound endpoints, noncanonical identities and trust overrides', () => {
  const oversized = new TextEncoder().encode(ca + ' '.repeat(128 * 1024));
  Object.defineProperty(oversized, 'byteLength', { value: 16 });
  assert.throws(
    () => scopedDatabaseOptions(url, { ...target, ca: oversized }),
    /scoped_postgres_transport_invalid/,
  );
  for (const malformed of [
    { ...target, ca: undefined },
    Object.create(target),
    Object.defineProperty({ ...target }, 'extra', { value: true }),
    Object.defineProperty({ ...target }, 'ca', { value: ca }),
    Object.defineProperty({ ...target }, 'host', { get: () => host, enumerable: true }),
    { ...target, [Symbol('transport')]: true },
  ])
    assert.throws(() => scopedDatabaseOptions(url, malformed), /scoped_postgres_transport_invalid/);
  for (const invalid of [
    { host: '127.0.0.1' },
    { host: '[::1]' },
    { host: '127.1' },
    { host: '2130706433' },
    { host: '0x7f000001' },
    { host: 'POSTGRES.private.example' },
    { host: 'postgres.private.example.' },
    { host: 'postgres..example' },
    { host: '_postgres.example' },
    { host: 'a'.repeat(64) + '.example' },
    { host: 'postgres.example/path' },
    { host: 'postgres.example:15432' },
    { host: 'postgres.example@other' },
    { host: 'postgres%2eexample' },
    { host: 'postgres.example ' },
    { host: 'postgres.example\n' },
    { host: 'postgres.例' },
    { port: 0 },
    { port: 65536 },
    { port: 15432.5 },
    { database: '../other' },
    { database: 'scoped_test\n' },
    { database: 'a'.repeat(64) },
    { ca: '' },
    { ca: 'not a certificate' },
    { ca: Buffer.from([0xff]) },
    { ca: ca + '\nPRIVATE UNRECOGNIZED DATA' },
    { ca: ca.repeat(33) },
    { ca: 'x'.repeat(128 * 1024 + 1) },
    { rejectUnauthorized: false },
    { ssl: false },
  ]) {
    assert.throws(
      () => scopedDatabaseOptions(url, { ...target, ...invalid } as ScopedPostgresTransport),
      /scoped_postgres_transport_invalid/,
    );
  }
  for (const invalid of [
    url.replace(host, 'other.private.example'),
    url.replace(port.toString(), '12345'),
    url.replace(database, 'other'),
    url.replace(host, host.toUpperCase()),
    url.replace(host, '127.0.0.1'),
    url.replace(':' + port, ''),
    url + '?sslmode=disable',
    url + '?sslmode=no-verify',
    url + '?host=other',
    url + '?options=alternate',
    url + '?sslrootcert=other',
    url + '#override',
  ])
    assert.throws(() => scopedDatabaseOptions(invalid, target), /scoped_database_url_required/);
});

test('protected runtime database config forwards only the checked host transport for tenant-map and executor', () => {
  const bytes = Buffer.from(ca);
  const input = { ...target, ca: bytes };
  const tenants = [
    { tenantId: 'transport-north', url },
    { tenantId: 'transport-south', url: url.replace('runner', 'second') },
  ];
  const env = {
    RUNTIME_DATABASE_ACCESS: 'tenant-map',
    RUNTIME_DATABASE_TENANT_URLS: JSON.stringify(tenants),
  };
  const map = runtimeDatabaseConfig(env, 'scoped', 'shared-api', input);
  const worker = runtimeDatabaseConfig(
    { RUNTIME_DATABASE_ACCESS: 'executor', RUNTIME_DATABASE_URL: url.replace('runner', 'worker') },
    'scoped',
    'worker',
    input,
  );
  assert.equal(map.kind, 'tenant-map');
  assert.equal(worker.kind, 'executor');
  bytes.fill(0);
  for (const cfg of [map, worker]) {
    assert(Object.isFrozen(cfg.transport));
    assert.equal(
      new X509Certificate(cfg.transport!.ca as string).fingerprint256,
      new X509Certificate(ca).fingerprint256,
    );
  }
  assert.throws(
    () => runtimeDatabaseConfig({ RUNTIME_DATABASE_URL: url }, 'scoped', 'shared-api', target),
    /runtime_database_access_invalid/,
  );
  assert.throws(
    () => runtimeDatabaseConfig(env, 'fixture', 'shared-api', target),
    /runtime_database_access_invalid/,
  );
  assert.throws(
    () =>
      runtimeDatabaseConfig(
        {
          ...env,
          RUNTIME_DATABASE_TENANT_URLS: JSON.stringify([
            tenants[0],
            { ...tenants[1], url: url.replace(host, 'other.private.example') },
          ]),
        },
        'scoped',
        'shared-api',
        target,
      ),
    /runtime_database_tenant_map_invalid/,
  );
  assert.throws(
    () =>
      runtimeDatabaseConfig(
        {
          RUNTIME_DATABASE_ACCESS: 'executor',
          RUNTIME_DATABASE_URL: url.replace(host, '127.0.0.1'),
        },
        'scoped',
        'dispatcher',
        target,
      ),
    /scoped_database_url_required/,
  );
});

// Explicit standalone qualification, run only against the isolated TLS fixture
// supplied by its owning launcher. Ordinary offline suites run the pure checks.
const fixture = process.env.SCOPED_TLS_TEST_DATABASE_URL;
const tlsFixtureExpected = Boolean(process.env.SCOPED_RLS_TEST_DATABASE_URL);
if (fixture || tlsFixtureExpected)
  test(
    'authenticated PostgreSQL TLS actual handshake preserves protected role and endpoint checks',
    { timeout: 30000 },
    async (t) => {
      assert(
        fixture &&
          process.env.SCOPED_TLS_TEST_CA_FILE &&
          process.env.SCOPED_TLS_TEST_WRONG_NAME_URL &&
          process.env.SCOPED_TLS_TEST_PLAIN_URL,
        'scoped TLS qualification fixture required',
      );
      const parsed = new URL(fixture);
      const fixtureCA = await readFile(process.env.SCOPED_TLS_TEST_CA_FILE!);
      const fixtureTarget = {
        host: parsed.hostname,
        port: Number(parsed.port),
        database: parsed.pathname.slice(1),
        ca: fixtureCA,
      };
      assert.equal(fixtureTarget.host, 'localhost');
      assert.equal(fixtureTarget.database, 'scoped_tls_fixture');
      assert.equal(parsed.username, 'tls_fixture_owner');
      const wrong = new URL(process.env.SCOPED_TLS_TEST_WRONG_NAME_URL!);
      const wrongTarget = { ...fixtureTarget, port: Number(wrong.port) };
      assert.notEqual(wrongTarget.port, fixtureTarget.port);
      assert.equal(wrong.hostname, 'localhost');
      assert.equal(wrong.pathname, parsed.pathname);
      assert.equal(wrong.username, parsed.username);
      const owner = new Store(fixture, 'scoped', undefined, fixtureTarget);
      t.after(() => owner.close());
      await new RunService(owner).init();
      const expected = {
        address: '127.0.0.1:1',
        namespace: 'tls-qualified',
        destination: 'http://127.0.0.1:1',
      };
      await owner.bindExecutor(expected.address, expected.namespace, expected.destination);
      const urls = new Map<string, string>();
      for (const login of ['tls_north', 'tls_south', 'tls_worker', 'tls_authority']) {
        const roleUrl = new URL(fixture);
        roleUrl.username = login;
        roleUrl.password = randomBytes(32).toString('hex');
        await owner.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${roleUrl.password}'`);
        urls.set(login, roleUrl.href);
      }
      const north = 'transport-north',
        south = 'transport-south';
      await installScopedDatabaseBoundary(owner, {
        tenants: [
          { tenantId: north, role: 'tls_north' },
          { tenantId: south, role: 'tls_south' },
        ],
        executorRole: 'tls_worker',
        authorityRole: 'tls_authority',
      });
      const tenant = await openScopedDatabase(
        urls.get('tls_north')!,
        { kind: 'tenant', tenantId: north },
        fixtureTarget,
      );
      t.after(() => tenant.close());
      const peer = await openScopedDatabase(
        urls.get('tls_south')!,
        { kind: 'tenant', tenantId: south },
        fixtureTarget,
      );
      t.after(() => peer.close());
      const executor = await openScopedExecutor(urls.get('tls_worker')!, expected, fixtureTarget);
      t.after(() => executor.close());
      const authority = await openScopedDatabase(
        urls.get('tls_authority')!,
        { kind: 'authority' },
        fixtureTarget,
      );
      t.after(() => authority.close());
      for (const store of [owner, tenant, peer, executor, authority]) {
        const ssl = await store.db.query(
          'SELECT ssl,version,host(inet_server_addr()) AS host,inet_server_port() AS port FROM pg_stat_ssl WHERE pid=pg_backend_pid()',
        );
        assert.equal(ssl.rows[0]?.ssl, true);
        assert.equal(ssl.rows[0]?.host, '127.0.0.1');
        assert.equal(ssl.rows[0]?.port, fixtureTarget.port);
        assert.match(ssl.rows[0]?.version, /^TLSv1\.[23]$/);
      }
      const command = {
        version: 1 as const,
        requestId: randomUUID(),
        workflow: 'document-report' as const,
        input: { sourceId: 'tls-fixture', text: 'synthetic TLS report' },
      };
      const runner = { tenantId: north, role: 'runner' as const, actorId: 'tls-runner' };
      const accepted = await new RunService(tenant).submit(runner, command);
      assert.equal(accepted.created, true);
      const cross = await peer.db.query('SELECT id FROM public.runtime_runs WHERE id=$1', [
        accepted.receipt.id,
      ]);
      assert.equal(cross.rowCount, 0);
      await assert.rejects(
        openScopedDatabase(
          urls.get('tls_north')!,
          { kind: 'tenant', tenantId: south },
          fixtureTarget,
        ),
        /runtime_role_mismatch/,
      );
      await assert.rejects(
        openScopedExecutor(
          urls.get('tls_worker')!,
          { ...expected, namespace: 'wrong' },
          fixtureTarget,
        ),
        /runtime_executor_binding_mismatch/,
      );
      const rejectTrust = (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        [
          'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
          'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
          'SELF_SIGNED_CERT_IN_CHAIN',
          'DEPTH_ZERO_SELF_SIGNED_CERT',
        ].includes(String(error.code));
      // Explicit verification survives both driver and Node ambient insecure defaults.
      const envDefaults = {
        PGSSLMODE: process.env.PGSSLMODE,
        NODE_TLS_REJECT_UNAUTHORIZED: process.env.NODE_TLS_REJECT_UNAUTHORIZED,
      };
      process.env.PGSSLMODE = 'disable';
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      try {
        await assert.rejects(
          openScopedDatabase(
            urls.get('tls_north')!,
            { kind: 'tenant', tenantId: north },
            { ...fixtureTarget, ca },
          ),
          rejectTrust,
        );
        // A correct CA signature with a different DNS SAN must fail before login.
        const wrongLogin = new URL(wrong);
        await assert.rejects(
          openScopedDatabase(wrongLogin.href, { kind: 'tenant', tenantId: north }, wrongTarget),
          (error: unknown) =>
            error instanceof Error &&
            'code' in error &&
            error.code === 'ERR_TLS_CERT_ALTNAME_INVALID',
        );
      } finally {
        for (const [key, value] of Object.entries(envDefaults)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      const plain = new URL(process.env.SCOPED_TLS_TEST_PLAIN_URL!);
      const plainTarget = { ...fixtureTarget, port: Number(plain.port) };
      assert.equal(plain.hostname, 'localhost');
      assert.notEqual(plainTarget.port, fixtureTarget.port);
      assert.notEqual(plainTarget.port, wrongTarget.port);
      assert.equal(plain.pathname, parsed.pathname);
      assert.equal(plain.username, parsed.username);
      await assert.rejects(
        openScopedDatabase(plain.href, { kind: 'tenant', tenantId: north }, plainTarget),
        /server does not support SSL/i,
      );
    },
  );
