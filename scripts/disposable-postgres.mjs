// Fixture-only cluster. Its callers own the new, private parent directory.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdirSync,
  writeFileSync,
  unlinkSync,
  existsSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import { runScopedCommand } from './scoped-command.mjs';

function prepare(dir, port, isolated = false, tls) {
  const env = tls ? { ...process.env, LC_ALL: 'C', LANG: 'C' } : process.env;
  const options = { encoding: 'utf8', env, ...(isolated && { detached: true, timeout: 60_000 }) };
  const bin = execFileSync('pg_config', ['--bindir'], options).trim();
  const pg = (name, args) => execFileSync(join(bin, name), args, options);
  const db = join(dir, 'db');
  const socket = join(dir, 'socket');
  mkdirSync(socket, { mode: 0o700 });
  const password = randomBytes(32).toString('hex');
  const pwfile = join(dir, 'fixture-password');
  writeFileSync(pwfile, password + '\n', { mode: 0o600, flag: 'wx' });
  const owner = tls ? 'tls_fixture_owner' : 'fixture';
  const initArgs = [
    '--no-locale',
    '-E',
    'UTF8',
    '-U',
    owner,
    '-D',
    db,
    '--auth-host=scram-sha-256',
    '--auth-local=trust',
    '--pwfile=' + pwfile,
  ];
  // Keep the Unix socket private. pg_ctl passes its -o value through a shell.
  const quote = (path) => "'" + path.replaceAll("'", "'\\''") + "'";
  const tlsOptions = tls
    ? ' -c ssl=on -c ssl_cert_file=' + quote(tls.cert) + ' -c ssl_key_file=' + quote(tls.key)
    : '';
  const startArgs = [
    '-D',
    db,
    '-l',
    join(dir, 'pg.log'),
    '-o',
    '-h 127.0.0.1 -p ' + port + ' -k ' + quote(socket) + tlsOptions,
    '-w',
    'start',
  ];
  const base =
    'postgres://' + owner + ':' + password + '@' + (tls ? 'localhost' : '127.0.0.1') + ':' + port;
  let started = false;
  const cluster = {
    url: base + '/postgres',
    createDatabase(name) {
      pg('createdb', ['--host', socket, '--port', String(port), '--username', owner, name]);
      return base + '/' + name;
    },
    stop() {
      const pidFile = join(db, 'postmaster.pid');
      if (!existsSync(pidFile)) {
        if (!started) throw new Error('Private PostgreSQL startup ownership unconfirmed');
        return;
      }
      const dataPath = readFileSync(pidFile, 'utf8').split('\n')[1];
      if (!dataPath || realpathSync(dataPath) !== realpathSync(db))
        throw new Error('Private PostgreSQL ownership unconfirmed');
      pg('pg_ctl', ['-D', db, '-m', 'fast', '-t', '60', '-w', 'stop']);
      if (existsSync(pidFile)) throw new Error('Private PostgreSQL shutdown unconfirmed');
    },
  };
  return {
    bin,
    pg,
    pwfile,
    initArgs,
    startArgs,
    cluster,
    env,
    markStarted: () => {
      started = true;
    },
  };
}

export function startDisposablePostgres(dir, port) {
  const { pg, pwfile, initArgs, startArgs, cluster, markStarted } = prepare(dir, port);
  try {
    pg('initdb', initArgs);
  } finally {
    unlinkSync(pwfile);
  }
  pg('pg_ctl', startArgs);
  markStarted();
  return cluster;
}

export async function startScopedPostgres(dir, port, signal, ownCluster, tls) {
  signal.throwIfAborted();
  const { bin, pwfile, initArgs, startArgs, cluster, env, markStarted } = prepare(
    dir,
    port,
    true,
    tls,
  );
  try {
    await runScopedCommand(join(bin, 'initdb'), initArgs, dir, signal, env);
  } catch (error) {
    // A secondary filesystem error must not hide uncertain process ownership.
    try {
      unlinkSync(pwfile);
    } catch (cleanupError) {
      console.error(
        'Could not remove private initialization password file',
        pwfile,
        cleanupError.code,
      );
    }
    throw error;
  }
  unlinkSync(pwfile);
  signal.throwIfAborted();
  // Once pg_ctl spawns it may have launched the database, even if startup fails.
  // Let its bounded start acknowledgement settle before stopping this private -D.
  const ctl = spawn(join(bin, 'pg_ctl'), ['-t', '60', ...startArgs], {
    detached: true,
    stdio: 'inherit',
    env,
  });
  ctl.once('spawn', () => ownCluster(cluster));
  const [code, exitSignal] = await once(ctl, 'close');
  if (code !== 0) throw new Error('Private PostgreSQL start failed (' + (exitSignal || code) + ')');
  markStarted();
  return cluster;
}
