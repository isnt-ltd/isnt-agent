// Disposable browser fixture ownership and bounded cleanup only.
import { writeSync } from 'node:fs';
const defaultGraceMs = 10_000;
const defaultKillMs = 10_000;
class CleanupTimeout extends Error {}
export class BrowserCleanupError extends Error {
  constructor(message, unconfirmed) {
    super(message);
    this.unconfirmed = unconfirmed;
  }
}
export async function boundedCleanup(action, ms) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(action),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new CleanupTimeout('fixture_cleanup_timed_out')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/** Close a fixture's independently acquired resources in reverse order. A
 * stalled stage is a failure, but the remaining registered cleanup still runs. */
export function createFixtureCleanupStack(
  onFailure,
  { timeoutMs = 20_000, log = console.log } = {},
) {
  const stack = new AsyncDisposableStack();
  return {
    defer(action, stage) {
      stack.defer(async () => {
        log(`Launcher cleanup: ${stage} started`);
        try {
          await boundedCleanup(action, timeoutMs);
        } catch {
          onFailure();
          log(`Launcher cleanup: ${stage} failed`);
          throw new Error('fixture_cleanup_unconfirmed');
        }
        log(`Launcher cleanup: ${stage} finished`);
      });
    },
    disposeAsync() {
      return stack.disposeAsync();
    },
  };
}
// A completed cleanup must allow Node to exit naturally. The unref timer does
// not keep an otherwise idle launcher alive. If another resource does, fail
// this disposable process with only public, allowlisted resource-type counts.
export function armPostCleanupWatchdog({ timeoutMs = 15_000 } = {}) {
  const known = new Set([
    'Timeout',
    'Immediate',
    'TCPWrap',
    'TCPServerWrap',
    'TCPSocketWrap',
    'PipeWrap',
    'PipeServerWrap',
    'TTYWrap',
    'ProcessWrap',
    'FSReqCallback',
    'FSReqPromise',
    'GetAddrInfoReqWrap',
    'GetNameInfoReqWrap',
    'MessagePort',
    'SignalWrap',
    'UDPWrap',
    'ConnectWrap',
    'ShutdownWrap',
    'WriteWrap',
    'ReadStream',
    'WriteStream',
  ]);
  const timer = setTimeout(() => {
    const counts = {};
    for (const resource of process.getActiveResourcesInfo()) {
      const name = known.has(resource) ? resource : 'Other';
      counts[name] = (counts[name] ?? 0) + 1;
    }
    try {
      writeSync(
        2,
        'Launcher cleanup: post-stack liveness timed out ' + JSON.stringify(counts) + '\n',
      );
    } catch {
      /* Diagnostics must not hide a failed qualification. */
    }
    const previous = Number(process.exitCode);
    process.exit(Number.isInteger(previous) && previous > 0 ? previous : 1);
  }, timeoutMs);
  timer.unref();
}
const exited = (child) => child && (child.exitCode != null || child.signalCode != null);
function ownedClose(server, child, { graceMs, killMs, log }) {
  let closing;
  const owned = Number.isInteger(child?.pid) && child.pid > 0;
  return () =>
    (closing ??= (async () => {
      log('Browser cleanup: graceful server close started');
      try {
        await boundedCleanup(async () => {
          await server.close();
          if (!exited(child)) throw new BrowserCleanupError('browser_exit_unconfirmed', true);
        }, graceMs);
        log('Browser cleanup: graceful server close confirmed');
        return;
      } catch (error) {
        log('Browser cleanup: graceful server close failed');
        // BrowserServer owns the child; never signal a PID, process name or other browser.
        // Do not force-close on a generic error or an already exited process.
        if (!(error instanceof CleanupTimeout) || !owned || exited(child))
          throw new BrowserCleanupError('browser_graceful_close_unconfirmed', !exited(child));
      }
      log('Browser cleanup: owned server kill started after timeout');
      try {
        await boundedCleanup(async () => {
          await server.kill();
          if (!exited(child)) throw new Error('browser_exit_unconfirmed');
        }, killMs);
        log('Browser cleanup: owned server kill confirmed');
      } catch {
        log('Browser cleanup: owned server kill unconfirmed');
        throw new BrowserCleanupError('browser_forced_close_unconfirmed', true);
      }
      // A fallback was required. Keep diagnostic evidence, and fail this qualification.
      throw new BrowserCleanupError('browser_graceful_close_timed_out', false);
    })());
}
function loopbackEndpoint(server) {
  try {
    const endpoint = new URL(server.wsEndpoint());
    if (
      endpoint.protocol !== 'ws:' ||
      endpoint.hostname !== '127.0.0.1' ||
      !endpoint.port ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.pathname === '/'
    )
      throw new Error();
    return endpoint.href;
  } catch {
    throw new Error('browser_endpoint_not_private_loopback');
  }
}
/** launchServer owns Chromium, with a loopback-only random port. The WebSocket
 * endpoint is never logged. Server close, unlike browser/context close, waits
 * for the actual process. Late acquired owners are closed after startup abort. */
export async function openOwnedBrowser(
  chromium,
  {
    signal,
    executablePath,
    graceMs = defaultGraceMs,
    killMs = defaultKillMs,
    clientMs = graceMs,
    log = console.log,
  } = {},
) {
  signal?.throwIfAborted();
  let server;
  try {
    server = await chromium.launchServer({
      host: '127.0.0.1',
      port: 0,
      headless: true,
      timeout: 30_000,
      ...(executablePath && { executablePath }),
      ...(signal && { handleSIGINT: false, handleSIGTERM: false }),
    });
  } catch {
    throw new BrowserCleanupError('browser_launch_unconfirmed', true);
  }
  let child;
  try {
    child = server.process();
  } catch {
    /* Close the acquired server without killing an unverified child. */
  }
  const closeServer = ownedClose(server, child, { graceMs, killMs, log });
  let browser, disconnecting;
  const disconnectClient = () => {
    // A signal during connect may close the server before the client is
    // returned. A late acquired client still receives its own disconnect.
    if (!browser) return;
    return (disconnecting ??= (async () => {
      log('Browser cleanup: remote client disconnect started');
      try {
        await boundedCleanup(async () => {
          await browser.close();
          if (browser.isConnected()) throw new Error('browser_client_still_connected');
        }, clientMs);
      } catch {
        log('Browser cleanup: remote client disconnect failed');
        throw new BrowserCleanupError('browser_client_disconnect_unconfirmed', true);
      }
      log('Browser cleanup: remote client disconnect confirmed');
    })());
  };
  const interrupted = () => {
    void finish().catch(() => {});
  };
  signal?.addEventListener('abort', interrupted, { once: true });
  const finish = async () => {
    signal?.removeEventListener('abort', interrupted);
    // Independent cleanup phases both run. A later confirmed server kill must
    // not erase an earlier unconfirmed remote client disconnect.
    let clientFailure, serverFailure;
    try {
      await disconnectClient();
    } catch (error) {
      clientFailure = error;
    }
    try {
      await closeServer();
    } catch (error) {
      serverFailure = error;
    }
    const primary = serverFailure?.unconfirmed ? serverFailure : (clientFailure ?? serverFailure);
    if (primary)
      throw new BrowserCleanupError(
        primary.message,
        Boolean(clientFailure?.unconfirmed || serverFailure?.unconfirmed),
      );
  };
  try {
    signal?.throwIfAborted();
    if (!Number.isInteger(child?.pid) || child.pid <= 0)
      throw new Error('browser_owner_unconfirmed');
    const endpoint = loopbackEndpoint(server);
    browser = await chromium.connect(endpoint, { timeout: 30_000 });
    signal?.throwIfAborted();
    return { browser, close: finish };
  } catch (error) {
    await finish();
    if (signal?.aborted) throw signal.reason;
    // Keep failure diagnostics bounded; connection errors could contain the private endpoint.
    throw new Error(
      error.message === 'browser_endpoint_not_private_loopback' ||
        error.message === 'browser_owner_unconfirmed'
        ? error.message
        : 'browser_connection_failed',
    );
  }
}
