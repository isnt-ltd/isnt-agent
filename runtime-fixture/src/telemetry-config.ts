import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export interface ExporterConfig {
  endpoint: string;
  diagnosticsPath: string;
}

export function exporterConfig(env: NodeJS.ProcessEnv): ExporterConfig {
  const scoped = env.RUN_SERVICE_MODE === 'scoped';
  const endpoint = env.RUNTIME_TELEMETRY_ENDPOINT ?? (scoped ? '' : 'http://ingress:4318');
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(endpoint)?.[1];
  if (!(port && Number(port) <= 65535) && !(!scoped && endpoint === 'http://ingress:4318')) {
    throw new Error('invalid_runtime_telemetry_endpoint');
  }
  const configuredDir = env.RUNTIME_TELEMETRY_DIAGNOSTICS_DIR;
  if (!configuredDir && !scoped)
    return { endpoint, diagnosticsPath: '/tmp/isnt-runtime-telemetry.json' };
  if (!configuredDir || !isAbsolute(configuredDir))
    throw new Error('private_telemetry_directory_required');
  const info = lstatSync(configuredDir);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (info.mode & 0o777) !== 0o700 ||
    (typeof process.getuid === 'function' && info.uid !== process.getuid())
  ) {
    throw new Error('private_telemetry_directory_required');
  }
  return {
    endpoint,
    diagnosticsPath: join(
      realpathSync(configuredDir),
      `runtime-${process.pid}-${randomUUID()}.json`,
    ),
  };
}
