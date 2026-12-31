// npm and initdb spawn helpers. Run each short-lived command in a private POSIX group.
import { spawn } from 'node:child_process';
import { once } from 'node:events';

export class FixtureGroupStopError extends Error {}

export async function runScopedCommand(command, args, cwd, signal, env = process.env) {
  signal.throwIfAborted();
  const child = spawn(command, args, { cwd, env, stdio: 'inherit', detached: true });
  let started = false;
  let stopped = false;
  let stopError;
  const failure = Promise.withResolvers();
  function stop() {
    if (!started || stopped) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') {
        stopError = new FixtureGroupStopError('Could not stop private process group ' + child.pid, {
          cause: error,
        });
        // An event listener must not throw past the launcher's cleanup.
        child.unref();
        failure.resolve();
      }
    }
    stopped = true;
  }
  // Abort can precede 'spawn'. An executable lookup failure never owns a group.
  child.once('spawn', () => {
    started = true;
    if (signal.aborted) stop();
  });
  signal.addEventListener('abort', stop, { once: true });
  try {
    const exit = await Promise.race([once(child, 'close'), failure.promise]);
    if (stopError) throw stopError;
    signal.throwIfAborted();
    const [code, exitSignal] = exit;
    if (code !== 0) throw new Error('Fixture command failed (' + (exitSignal || code) + ')');
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    if (stopError) throw stopError;
  }
}
