import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { startDisposablePostgres } from './disposable-postgres.mjs';

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    access: { type: 'string', default: 'reference' },
    workload: { type: 'string', default: 'mixed' },
  },
});
if (!values.out || !isAbsolute(values.out) || existsSync(values.out)) {
  throw new Error('Pass --out with a new absolute path for the private load evidence JSON');
}
const out = values.out;
if (!['reference', 'tenant-map'].includes(values.access))
  throw new Error('Invalid isolated load access mode');
if (!['mixed', 'reviewed'].includes(values.workload))
  throw new Error('Invalid isolated load workload');
const dir = mkdtempSync(join(tmpdir(), 'isnt-load-'));
const dist = join(dir, 'dist');
let cluster;
try {
  symlinkSync(resolve('runtime-fixture/node_modules'), join(dir, 'node_modules'), 'dir');
  execFileSync(
    'npm',
    ['--prefix', 'runtime-fixture', 'run', 'build:shared', '--', '--outDir', dist],
    { stdio: 'inherit' },
  );
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  cluster = startDisposablePostgres(dir, port);
  execFileSync(
    process.execPath,
    ['--test', join(dist, 'run-service/test/scoped-load.qualification.js')],
    {
      stdio: 'inherit',
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        LANG: process.env.LANG,
        LC_ALL: process.env.LC_ALL,
        SCOPED_LOAD_DATABASE_URL: cluster.createDatabase('scoped_load_test'),
        SCOPED_LOAD_REPORT: out,
        SCOPED_LOAD_ACCESS: values.access,
        SCOPED_LOAD_WORKLOAD: values.workload,
      },
    },
  );
} finally {
  cluster?.stop();
  rmSync(dir, { recursive: true, force: true });
}
