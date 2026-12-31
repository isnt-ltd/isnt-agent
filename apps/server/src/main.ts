import { createTelemetry } from '@isnt/telemetry';
import { createLocalJsonlSink } from '@isnt/telemetry/node';
import { loadFeatures } from './config.js';
import { createApi } from './http.js';
import { localDatabaseUrl, migrate } from './migrate.js';
import { PostgresStore } from './postgres-store.js';
import { TurnRunner } from './runner.js';
import {bindPublicProfile,loadPublicModelProfile,publicDatabaseUrl,publicModelRunner} from './public-model-profile.js';
import {publicAdmissionOptions,PUBLIC_MAX_CONCURRENT} from './admission.js';

const log = (data: Record<string, unknown>) => console.log(JSON.stringify({time: new Date().toISOString(), ...data}));
const publicModelProfile = loadPublicModelProfile();
const host = process.env.HOST ?? '127.0.0.1';
if (publicModelProfile && !['127.0.0.1', '::1'].includes(host)) throw new Error('Public model mode requires a literal loopback bind.');
if (!['127.0.0.1', '::1', 'localhost', '0.0.0.0'].includes(host)) throw new Error('HOST must be loopback, or 0.0.0.0 within local Docker.');
const port = Number(process.env.PORT ?? 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 through 65535.');
const databaseUrl = publicModelProfile
  ? publicDatabaseUrl(process.env.DATABASE_URL ?? '')
  : localDatabaseUrl(process.env.DATABASE_URL);
const store = new PostgresStore(databaseUrl, publicModelProfile ? publicAdmissionOptions() : {});
const features = await loadFeatures();
const toolsEnabled = !publicModelProfile && features.toolsEnabled;
const reviewEnabled = !publicModelProfile && features.reviewEnabled;
const telemetryEnabled = process.env.TELEMETRY_ENABLED === 'true';
const traceFile = telemetryEnabled && process.env.TRACE_PATH ? createLocalJsonlSink({path: process.env.TRACE_PATH}) : undefined;
const telemetry = telemetryEnabled ? createTelemetry({sink: traceFile ?? {write: record => log({event: 'trace', record})}}) : createTelemetry();
const runner = new TurnRunner(store, {
  telemetry, toolsEnabled, reviewEnabled, log,
  requireReview: reviewEnabled && process.env.REQUIRE_REVIEW === 'true',
  ...(publicModelProfile && {
    routedRun: publicModelRunner(publicModelProfile, log),
    skipSyntheticTools: true,
    maxConcurrent: PUBLIC_MAX_CONCURRENT
  })
});
const server = createApi({
  store, runner, toolsEnabled, reviewEnabled, log, publicModelProfile,
  chatEnabled: features.chatEnabled,
  allowedOrigins: process.env.ALLOWED_ORIGINS?.split(',').map(s => s.trim())
});
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  await runner.shutdown();
  server.closeAllConnections();
  await closed;
  await store.close();
  telemetry.flush(); traceFile?.close();
}
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
try {
  await store.acquireOwnership(() => { void stop().finally(() => {process.exitCode = 1;}); });
  if (publicModelProfile) await bindPublicProfile(store.pool, publicModelProfile);
  await migrate(store.pool);
  for (const id of await store.recover()) runner.schedule(id);
  runner.startQueueRecovery();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  log({event: 'server_listening', host, port, reviewEnabled, runner: publicModelProfile ? 'public-local-model' : 'deterministic-local', persistence: 'postgres'});
} catch {
  log({event: 'startup_failed', message: 'Could not start the local server. Check local database availability, migration state, host and port. No credentials are logged.'});
  await stop();
  process.exitCode = 1;
}
