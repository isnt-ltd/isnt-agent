import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from 'node:fs';
import { parseArgs } from 'node:util';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';
import { startScopedPostgres } from './disposable-postgres.mjs';
import { runScopedCommand, FixtureGroupStopError } from './scoped-command.mjs';

const { values } = parseArgs({ options: { 'quality-out': { type: 'string' } } });
const qualityOut = values['quality-out'];
if (qualityOut !== undefined && (!isAbsolute(qualityOut) || existsSync(qualityOut)))
  throw Error('quality output must be a new absolute path');
const quality =
  qualityOut === undefined ? undefined : await import('../runtime-fixture/quality/scoped/gate.mjs');
const qualityBefore = quality ? await quality.provenance(process.cwd()) : undefined;
const dir = mkdtempSync(join(tmpdir(), 'isnt-scoped-'));
const dist = join(dir, 'dist');
const clusters = [];
const controller = new AbortController();
const onSignal = () => controller.abort();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, onSignal);
let groupUnconfirmed = false;
async function startCluster(path, tls) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return startScopedPostgres(path, port, controller.signal, (owned) => clusters.push(owned), tls);
}
function tlsFixtures() {
  // Only test-owned one-day certificates. OpenSSL requires no network, and
  // The API gateway test receives a separate test-owned server key; database keys remain private.
  const caPath = join(dir, 'ca.crt'),
    caKey = join(dir, 'ca.key');
  const openssl = (...args) => {
    controller.signal.throwIfAborted();
    execFileSync('openssl', args, { stdio: 'ignore', timeout: 30_000 });
  };
  openssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-sha256',
    '-days',
    '1',
    '-subj',
    '/CN=Isnt isolated TLS fixture CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
    '-keyout',
    caKey,
    '-out',
    caPath,
  );
  chmodSync(caKey, 0o600);
  const leaf = (name, hostname, serial) => {
    const path = join(dir, name);
    mkdirSync(path, { mode: 0o700 });
    const key = join(path, 'server.key'),
      cert = join(path, 'server.crt'),
      csr = join(path, 'server.csr'),
      extensions = join(path, 'extensions');
    writeFileSync(
      extensions,
      '[leaf]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:' +
        hostname +
        '\n',
      { mode: 0o600, flag: 'wx' },
    );
    openssl(
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-subj',
      '/CN=' + hostname,
      '-keyout',
      key,
      '-out',
      csr,
    );
    chmodSync(key, 0o600);
    openssl(
      'x509',
      '-req',
      '-in',
      csr,
      '-CA',
      caPath,
      '-CAkey',
      caKey,
      '-set_serial',
      String(serial),
      '-days',
      '1',
      '-sha256',
      '-extfile',
      extensions,
      '-extensions',
      'leaf',
      '-out',
      cert,
    );
    return { path, tls: { key, cert } };
  };
  return {
    caPath,
    good: leaf('g', 'localhost', 2),
    wrong: leaf('w', 'wrong.invalid', 3),
    gateway: leaf('gateway', 'localhost', 4),
  };
}
try {
  const qualityCapture = join(dir, 'quality-observations');
  if (quality) mkdirSync(qualityCapture, { mode: 0o700 });
  symlinkSync(resolve('runtime-fixture/node_modules'), join(dir, 'node_modules'), 'dir');
  await runScopedCommand(
    'npm',
    ['--prefix', 'runtime-fixture', 'run', 'build:shared', '--', '--outDir', dist],
    process.cwd(),
    controller.signal,
  );
  const cluster = await startCluster(dir);
  const { caPath, good, wrong, gateway } = tlsFixtures();
  const tls = await startCluster(good.path, good.tls);
  const wrongName = await startCluster(wrong.path, wrong.tls);
  // The existing plaintext fixture must reject SSL negotiation before login.
  const plain = new URL(cluster.createDatabase('scoped_tls_fixture'));
  plain.hostname = 'localhost';
  plain.username = 'tls_fixture_owner';
  const testDir = join(dist, 'run-service/test');
  const tests = readdirSync(testDir)
    .filter((name) => name.endsWith('.test.js'))
    .map((name) => join(testDir, name));
  await runScopedCommand(process.execPath, ['--test', ...tests], process.cwd(), controller.signal, {
    PATH: process.env.PATH,
    HOME: dir,
    SCOPED_TLS_TEST_DATABASE_URL: tls.createDatabase('scoped_tls_fixture'),
    SCOPED_TLS_TEST_WRONG_NAME_URL: wrongName.createDatabase('scoped_tls_fixture'),
    SCOPED_TLS_TEST_PLAIN_URL: plain.href,
    SCOPED_TLS_TEST_CA_FILE: caPath,
    SCOPED_TLS_PRODUCTION_ENTRY_TEST_DATABASE_URL: tls.createDatabase(
      'scoped_production_entry_test',
    ),
    SCOPED_TLS_PRODUCTION_GATEWAY_KEY: gateway.tls.key,
    SCOPED_TLS_PRODUCTION_GATEWAY_CERT: gateway.tls.cert,
    ...(quality ? { SCOPED_QUALITY_CAPTURE_DIR: qualityCapture } : {}),
    SCOPED_REVOCATION_TEST_DATABASE_URL: cluster.createDatabase('scoped_revocation_test'),
    SCOPED_RLS_TEST_DATABASE_URL: cluster.createDatabase('scoped_rls_test'),
    SCOPED_POOL_TEST_DATABASE_URL: cluster.createDatabase('scoped_pool_test'),
    SCOPED_ENTRY_TEST_DATABASE_URL: cluster.createDatabase('scoped_entry_test'),
    SCOPED_PRODUCTION_POLICY_TEST_DATABASE_URL: cluster.createDatabase(
      'scoped_production_policy_test',
    ),
    SCOPED_CAPABILITY_TEST_DATABASE_URL: cluster.createDatabase('scoped_capability_test'),
    SCOPED_RUN_TEST_DATABASE_URL: cluster.createDatabase('scoped_test'),
    SCOPED_RECOVERY_TEST_DATABASE_URL: cluster.createDatabase('scoped_recovery_test'),
    SCOPED_APPROVED_RECOVERY_TEST_DATABASE_URL: cluster.createDatabase(
      'scoped_approved_recovery_test',
    ),
    SCOPED_RECONCILIATION_TEST_DATABASE_URL: cluster.createDatabase('scoped_reconciliation_test'),
    SCOPED_MODULE_TEST_DATABASE_URL: cluster.createDatabase('scoped_module_test'),
    SCOPED_APPLICATION_TEST_DATABASE_URL: cluster.createDatabase('scoped_application_test'),
    SCOPED_INDEPENDENT_ALPHA_TEST_DATABASE_URL: cluster.createDatabase(
      'scoped_independent_alpha_test',
    ),
    SCOPED_INDEPENDENT_BETA_TEST_DATABASE_URL: cluster.createDatabase(
      'scoped_independent_beta_test',
    ),
    SCOPED_REPORT_TEST_DATABASE_URL: cluster.createDatabase('scoped_report_test'),
    SCOPED_CANCEL_TEST_DATABASE_URL: cluster.createDatabase('scoped_cancel_test'),
    SCOPED_REPORT_CANCELLATION_TEST_DATABASE_URL: cluster.createDatabase(
      'scoped_report_cancellation_test',
    ),
    SCOPED_QUOTA_TEST_DATABASE_URL: cluster.createDatabase('scoped_quota_test'),
    SCOPED_ADMISSION_LIMITS_TEST_DATABASE_URL: cluster.createDatabase('scoped_limits_test'),
    SCOPED_OUTBOX_TEST_DATABASE_URL: cluster.createDatabase('scoped_outbox_test'),
    SCOPED_START_RECOVERY_TEST_DATABASE_URL: cluster.createDatabase('scoped_start_recovery_test'),
    FIXTURE_OUTBOX_TEST_DATABASE_URL: cluster.createDatabase('fixture_outbox_test'),
    FIXTURE_RUN_TEST_DATABASE_URL: cluster.createDatabase('fixture_test'),
  });
  if (quality) {
    await quality.gradeCapture(process.cwd(), qualityCapture, qualityOut, qualityBefore);
    console.log('Scoped controlled quality gate passed');
  }
} catch (error) {
  if (error instanceof FixtureGroupStopError) groupUnconfirmed = true;
  if (!controller.signal.aborted || error !== controller.signal.reason) throw error;
  process.exitCode = 130;
} finally {
  const failures = [];
  for (const owned of clusters.reverse()) {
    try {
      owned.stop();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, onSignal);
  if (groupUnconfirmed || failures.length)
    throw new AggregateError(failures, 'Private scoped PostgreSQL cleanup unconfirmed: ' + dir);
  rmSync(dir, { recursive: true, force: true });
  if (existsSync(dir)) throw Error('scoped PostgreSQL cleanup unconfirmed');
  console.log('Scoped PostgreSQL and TLS fixture directories cleaned');
  if (quality) {
    if (existsSync(dir)) throw Error('quality fixture cleanup unconfirmed');
    console.log('Scoped quality owned PostgreSQL and observation directory cleaned');
  }
}
