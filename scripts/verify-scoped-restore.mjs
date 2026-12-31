import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { startScopedPostgres } from './disposable-postgres.mjs';
import { runScopedCommand, FixtureGroupStopError } from './scoped-command.mjs';

const { values } = parseArgs({
  options: { out: { type: 'string' }, retirement: { type: 'boolean' } },
});
if (!values.out || !isAbsolute(values.out) || existsSync(values.out)) {
  throw new Error('Pass --out with a new absolute path for isolated restore evidence');
}
const controller = new AbortController();
const onSignal = () => controller.abort();
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, onSignal);
const root = mkdtempSync(join(tmpdir(), 'isnt-restore-'));
const clusters = [];
let groupUnconfirmed = false;
async function cluster(name) {
  const directory = join(root, name);
  mkdirSync(directory, { mode: 0o700 });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  const instance = await startScopedPostgres(directory, port, controller.signal, (owned) =>
    clusters.push(owned),
  );
  return instance;
}
try {
  symlinkSync(resolve('runtime-fixture/node_modules'), join(root, 'node_modules'), 'dir');
  await runScopedCommand(
    'npm',
    ['--prefix', 'runtime-fixture', 'run', 'build:shared', '--', '--outDir', join(root, 'dist')],
    process.cwd(),
    controller.signal,
  );
  const source = (await cluster('source')).createDatabase('restore_test');
  const target = (await cluster('target')).createDatabase('restore_test');
  const journal = values.retirement ? await cluster('journal') : undefined;
  await runScopedCommand(
    process.execPath,
    [
      '--test',
      ...(values.retirement
        ? [
            join(root, 'dist/run-service/test/report-retirement.qualification.js'),
            join(root, 'dist/run-service/test/postgres-retirement-journal.qualification.js'),
          ]
        : [join(root, 'dist/run-service/test/database-restore.qualification.js')]),
    ],
    process.cwd(),
    controller.signal,
    {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      SCOPED_RESTORE_SOURCE_URL: source,
      SCOPED_RESTORE_TARGET_URL: target,
      ...(journal
        ? {
            SCOPED_RESTORE_JOURNAL_URL: journal.createDatabase('restore_journal'),
            SCOPED_JOURNAL_TEST_DATABASE_URL: journal.createDatabase('journal_adapter_test'),
          }
        : {}),
      SCOPED_RESTORE_REPORT: values.out,
    },
  );
} catch (error) {
  if (error instanceof FixtureGroupStopError) groupUnconfirmed = true;
  if (!controller.signal.aborted || error !== controller.signal.reason) throw error;
  process.exitCode = 130;
} finally {
  const failures = [];
  for (const instance of clusters.reverse()) {
    try {
      instance.stop();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, onSignal);
  if (groupUnconfirmed || failures.length)
    throw new AggregateError(failures, 'Private restore cleanup unconfirmed: ' + root);
  rmSync(root, { recursive: true, force: true });
}
