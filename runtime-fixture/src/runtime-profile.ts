import {
  checkedScopedProductionPolicy,
  type ScopedProductionPolicy,
  type ScopedPostgresTransport,
  type StoreProfile,
} from './store';

/** The protected API pins scheduler identity without receiving scheduler credentials. */
export interface ScopedTemporalBinding {
  address: string;
  namespace: string;
  authentication?: never;
  serverRootCACertificate?: never;
}

/** Supplied by trusted deployment composition, never by a request or environment lookup. */
export interface ScopedTemporalTransport {
  address: string;
  namespace: string;
  authentication:
    { kind: 'api-key'; apiKey: string } | { kind: 'mtls'; crt: Uint8Array; key: Uint8Array };
  serverRootCACertificate?: Uint8Array;
}

/** The deliberately narrow intersection of the client and native worker SDK options. */
export type ScopedTemporalConnectionOptions =
  | { address: string; tls: { serverRootCACertificate?: Uint8Array }; apiKey: string }
  | {
      address: string;
      tls: {
        serverRootCACertificate?: Uint8Array;
        clientCertPair: { crt: Uint8Array; key: Uint8Array };
      };
    };

export interface ScopedDeploymentTransport {
  database?: ScopedPostgresTransport;
  policy?: ScopedProductionPolicy;
  temporal?: ScopedTemporalBinding | ScopedTemporalTransport;
}
export interface ScopedApiDeploymentTransport {
  database?: ScopedPostgresTransport;
  policy?: ScopedProductionPolicy;
  temporal?: ScopedTemporalBinding;
}
export interface ScopedExecutorDeploymentTransport {
  database?: ScopedPostgresTransport;
  policy?: ScopedProductionPolicy;
  temporal?: ScopedTemporalTransport;
}

/** Accept only the declared, own data properties and take a shallow snapshot. */
function exactRecord(value: unknown, allowed: readonly string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new Error();
  const result: Record<string, unknown> = Object.create(null);
  for (const name of Reflect.ownKeys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, name);
    if (
      typeof name !== 'string' ||
      !allowed.includes(name) ||
      !property?.enumerable ||
      !('value' in property) ||
      property.value === undefined
    )
      throw new Error();
    result[name] = property.value;
  }
  return result;
}

export function scopedDeploymentTransport<T extends ScopedDeploymentTransport>(
  value?: T,
): T | undefined {
  if (value === undefined) return;
  try {
    const transport = exactRecord(value, ['database', 'temporal', 'policy']);
    if (
      Object.keys(transport).length === 0 ||
      Object.values(transport).some(
        (part) => !part || typeof part !== 'object' || Array.isArray(part),
      )
    )
      throw new Error();
    if (transport.policy !== undefined)
      transport.policy = checkedScopedProductionPolicy(transport.policy);
    // Each component's validator owns its data/credential snapshot.
    return Object.freeze({ ...transport }) as unknown as T;
  } catch {
    throw new Error('scoped_deployment_transport_invalid');
  }
}

/** Higher-level process configuration has no implicit policy or transport fallback. */
export function scopedDeploymentPolicy(
  production: boolean | undefined,
  transport?: ScopedDeploymentTransport,
): { policy?: ScopedProductionPolicy } {
  if (production) {
    if (!transport?.database || !transport.temporal || !transport.policy)
      throw new Error('production_requires_explicit_transport_and_policy');
    return { policy: transport.policy };
  }
  if (transport?.policy) throw new Error('production_policy_requires_production_mode');
  return {};
}

const namespacePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$(?![\s\S])/;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$(?![\s\S])/;
const maxCredentialBytes = 1024 * 1024;

function canonicalTemporalAddress(value: unknown): string {
  if (typeof value !== 'string' || value.length > 259) throw new Error();
  const match = /^([a-z0-9.-]+):([1-9]\d{0,4})$(?![\s\S])/.exec(value);
  if (!match) throw new Error();
  const hostname = match[1]!,
    labels = hostname.split('.');
  if (
    hostname.length > 253 ||
    labels.length < 2 ||
    !labels.every((label) => dnsLabel.test(label)) ||
    !/[a-z]/.test(labels.at(-1)!) ||
    Number(match[2]) > 65535 ||
    new URL('https://' + value).hostname !== hostname
  )
    throw new Error();
  return value;
}

function copiedBytes(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array) || !ArrayBuffer.isView(value)) throw new Error();
  // Use the intrinsic view length, not an override of the instance property.
  const length = Reflect.get(Uint8Array.prototype, 'byteLength', value);
  if (length === 0 || length > maxCredentialBytes) throw new Error();
  const copy = new Uint8Array(length);
  copy.set(value);
  if (Reflect.get(Uint8Array.prototype, 'byteLength', value) !== length) throw new Error();
  return copy;
}

function checkedTemporalIdentity(value: Record<string, unknown>) {
  const address = canonicalTemporalAddress(value.address);
  const namespace = value.namespace;
  if (
    typeof namespace !== 'string' ||
    !namespacePattern.test(namespace) ||
    namespace.toLowerCase() === 'default'
  )
    throw new Error();
  return { address, namespace };
}

function checkedTemporalBinding(value: ScopedTemporalBinding): {
  address: string;
  namespace: string;
  connection?: never;
} {
  try {
    return checkedTemporalIdentity(exactRecord(value, ['address', 'namespace']));
  } catch {
    throw new Error('scoped_temporal_binding_invalid');
  }
}

function checkedTemporalTransport(value: ScopedTemporalTransport) {
  try {
    const transport = exactRecord(value, [
      'address',
      'namespace',
      'authentication',
      'serverRootCACertificate',
    ]);
    const { address, namespace } = checkedTemporalIdentity(transport);
    const authentication = exactRecord(transport.authentication, ['kind', 'apiKey', 'crt', 'key']);
    const tls = Object.hasOwn(transport, 'serverRootCACertificate')
      ? { serverRootCACertificate: copiedBytes(transport.serverRootCACertificate) }
      : {};
    let connection: ScopedTemporalConnectionOptions;
    if (
      authentication.kind === 'api-key' &&
      Object.keys(authentication).length === 2 &&
      typeof authentication.apiKey === 'string' &&
      /^[!-~]{1,8192}$(?![\s\S])/.test(authentication.apiKey)
    ) {
      connection = { address, tls: Object.freeze(tls), apiKey: authentication.apiKey };
    } else if (authentication.kind === 'mtls' && Object.keys(authentication).length === 3) {
      const clientCertPair = Object.freeze({
        crt: copiedBytes(authentication.crt),
        key: copiedBytes(authentication.key),
      });
      connection = { address, tls: Object.freeze({ ...tls, clientCertPair }) };
    } else throw new Error();
    return { address, namespace, connection: Object.freeze(connection) };
  } catch {
    // Never include URLs, API keys, certificate bytes or a foreign exception in errors.
    throw new Error('scoped_temporal_transport_invalid');
  }
}

/** Construct SDK options without connecting or loading credentials from ambient sources. */
export function scopedTemporalConnection(
  transport: ScopedTemporalTransport,
): ScopedTemporalConnectionOptions {
  return checkedTemporalTransport(transport).connection;
}

type RuntimeEntry = 'shared-api' | 'worker' | 'dispatcher';
interface RuntimeProfile {
  profile: StoreProfile;
  production?: true;
  address: string;
  namespace: string;
  revision: string;
  destination: string;
  temporalConnection?: ScopedTemporalConnectionOptions;
}

export function runtimeProfile(env: NodeJS.ProcessEnv, entry: RuntimeEntry): RuntimeProfile;
export function runtimeProfile(
  env: NodeJS.ProcessEnv,
  entry: 'shared-api',
  transport?: ScopedTemporalBinding,
): RuntimeProfile;
export function runtimeProfile(
  env: NodeJS.ProcessEnv,
  entry: 'worker' | 'dispatcher',
  transport?: ScopedTemporalTransport,
): RuntimeProfile;
export function runtimeProfile(
  env: NodeJS.ProcessEnv,
  entry: RuntimeEntry,
  transport?: ScopedTemporalBinding | ScopedTemporalTransport,
): RuntimeProfile {
  const mode = env.RUN_SERVICE_MODE;
  const production = mode === 'production';
  if (
    !production &&
    mode !== 'scoped' &&
    mode !== 'synthetic' &&
    !(entry === 'worker' && mode === undefined)
  ) {
    throw new Error('run_service_mode_required');
  }
  const profile: StoreProfile = production || mode === 'scoped' ? 'scoped' : 'fixture';
  if (production && transport === undefined)
    throw new Error('production_requires_explicit_transport_and_policy');
  if (entry === 'dispatcher' && profile !== 'scoped') throw new Error('scoped_dispatcher_required');
  if (transport !== undefined && profile !== 'scoped')
    throw new Error('scoped_temporal_transport_requires_scoped_mode');
  const temporal =
    transport === undefined
      ? undefined
      : entry === 'shared-api'
        ? checkedTemporalBinding(transport as ScopedTemporalBinding)
        : checkedTemporalTransport(transport as ScopedTemporalTransport);
  if (
    temporal &&
    ((env.TEMPORAL_ADDRESS !== undefined && env.TEMPORAL_ADDRESS !== temporal.address) ||
      (env.TEMPORAL_NAMESPACE !== undefined && env.TEMPORAL_NAMESPACE !== temporal.namespace))
  )
    throw new Error('scoped_temporal_transport_conflict');
  const address = temporal?.address ?? env.TEMPORAL_ADDRESS ?? 'temporal:7233';
  const namespace =
    profile === 'scoped' ? (temporal?.namespace ?? env.TEMPORAL_NAMESPACE) : 'default';
  const revision = env.RUNTIME_WORKFLOW_REVISION ?? 'v2';
  let destination = env.DESTINATION_URL ?? 'http://destination:8092';
  if (!['v1', 'v2'].includes(revision)) throw new Error('unknown_workflow_revision');
  if (profile === 'scoped') {
    const port = /^(?:127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})$/.exec(address)?.[1];
    if (
      !temporal &&
      (!port ||
        Number(port) > 65535 ||
        !namespace ||
        namespace === 'default' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(namespace))
    )
      throw new Error('dedicated_local_temporal_required');
    if (revision !== 'v2') throw new Error('scoped_workflow_revision_required');
    if (entry === 'worker' || entry === 'dispatcher') {
      const url = new URL(destination);
      if (
        url.protocol !== 'http:' ||
        !['127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.username ||
        url.password ||
        url.pathname !== '/' ||
        url.search ||
        url.hash
      ) {
        throw new Error('controlled_local_destination_required');
      }
      destination = url.origin;
    }
  }
  return {
    profile,
    ...(production ? { production: true as const } : {}),
    address,
    namespace: namespace!,
    revision,
    destination,
    ...(temporal?.connection ? { temporalConnection: temporal.connection } : {}),
  };
}
