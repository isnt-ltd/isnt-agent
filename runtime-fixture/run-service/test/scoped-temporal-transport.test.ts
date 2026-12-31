import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConnectionOptions } from '@temporalio/client';
import type { NativeConnectionOptions } from '@temporalio/worker';
import {
  runtimeProfile,
  scopedDeploymentTransport,
  scopedTemporalConnection,
  type ScopedDeploymentTransport,
  type ScopedApiDeploymentTransport,
  type ScopedExecutorDeploymentTransport,
  type ScopedTemporalBinding,
  type ScopedTemporalTransport,
} from '../../src/runtime-profile';

const address = 'temporal.deployment.invalid:7233';
const namespace = 'dedicated-test';
const apiKey = 'synthetic-test-key';
const destination = 'http://127.0.0.1:8096';
const env = { RUN_SERVICE_MODE: 'scoped', DESTINATION_URL: destination };
const keyTransport: ScopedTemporalTransport = {
  address,
  namespace,
  authentication: { kind: 'api-key', apiKey },
};
const binding: ScopedTemporalBinding = { address, namespace };
const entries = ['shared-api', 'dispatcher', 'worker'] as const;

test('explicit host transport supplies one exact scheduler identity to both scoped executors', () => {
  const expected = {
    profile: 'scoped',
    address,
    namespace,
    revision: 'v2',
    destination,
    temporalConnection: { address, tls: {}, apiKey },
  };
  for (const entry of ['dispatcher', 'worker'] as const) {
    assert.deepEqual(runtimeProfile(env, entry, keyTransport), expected);
    const matching = { ...env, TEMPORAL_ADDRESS: address, TEMPORAL_NAMESPACE: namespace };
    const profile = runtimeProfile(matching, entry, keyTransport);
    assert.deepEqual(profile, expected);
    // Compile-time compatibility with both SDKs. No SDK client is constructed.
    const client: ConnectionOptions = profile.temporalConnection!;
    const native: NativeConnectionOptions = profile.temporalConnection!;
    assert.deepEqual(client, native);
    assert.throws(
      () =>
        runtimeProfile(
          { ...matching, TEMPORAL_ADDRESS: 'other.deployment.invalid:7233' },
          entry,
          keyTransport,
        ),
      /^Error: scoped_temporal_transport_conflict$/,
    );
    assert.throws(
      () =>
        runtimeProfile(
          { ...matching, TEMPORAL_NAMESPACE: 'another-namespace' },
          entry,
          keyTransport,
        ),
      /^Error: scoped_temporal_transport_conflict$/,
    );
    assert.throws(
      () => runtimeProfile({ ...env, TEMPORAL_ADDRESS: '' }, entry, keyTransport),
      /scoped_temporal_transport_conflict/,
    );
    assert.throws(
      () => runtimeProfile({ ...env, RUNTIME_WORKFLOW_REVISION: 'v1' }, entry, keyTransport),
      /scoped_workflow_revision_required/,
    );
  }
  for (const entry of ['dispatcher', 'worker'] as const)
    assert.throws(
      () =>
        runtimeProfile({ ...env, DESTINATION_URL: 'https://example.invalid' }, entry, keyTransport),
      /controlled_local_destination_required/,
    );
});

test('protected API accepts identity-only binding and rejects scheduler credentials; executors require auth', () => {
  const expected = { profile: 'scoped', address, namespace, revision: 'v2', destination };
  const apiTransport: ScopedApiDeploymentTransport = { temporal: binding };
  const copied = scopedDeploymentTransport(apiTransport);
  const actual = runtimeProfile(env, 'shared-api', copied?.temporal);
  assert.deepEqual(actual, expected);
  assert.equal(Object.hasOwn(actual, 'temporalConnection'), false);
  const matching = { ...env, TEMPORAL_ADDRESS: address, TEMPORAL_NAMESPACE: namespace };
  assert.deepEqual(runtimeProfile(matching, 'shared-api', binding), expected);
  assert.throws(
    () =>
      runtimeProfile(
        { ...matching, TEMPORAL_ADDRESS: 'other.deployment.invalid:7233' },
        'shared-api',
        binding,
      ),
    /scoped_temporal_transport_conflict/,
  );
  assert.throws(
    () =>
      runtimeProfile(
        { ...matching, TEMPORAL_NAMESPACE: 'another-namespace' },
        'shared-api',
        binding,
      ),
    /scoped_temporal_transport_conflict/,
  );
  assert.throws(
    () => runtimeProfile({ ...env, RUNTIME_WORKFLOW_REVISION: 'v1' }, 'shared-api', binding),
    /scoped_workflow_revision_required/,
  );
  for (const supplied of [
    keyTransport,
    { ...binding, authentication: undefined },
    { ...binding, serverRootCACertificate: Uint8Array.of(1) },
    { ...binding, address: '127.0.0.1:7233' },
    { ...binding, namespace: 'default' },
    { ...binding, address: 'x.invalid' },
  ]) {
    assert.throws(
      () => runtimeProfile(env, 'shared-api', supplied as unknown as ScopedTemporalBinding),
      /^Error: scoped_temporal_binding_invalid$/,
    );
  }
  const executorTransport: ScopedExecutorDeploymentTransport = { temporal: keyTransport };
  assert.deepEqual(
    runtimeProfile(env, 'dispatcher', scopedDeploymentTransport(executorTransport)?.temporal)
      .temporalConnection,
    { address, tls: {}, apiKey },
  );
  for (const entry of ['dispatcher', 'worker'] as const) {
    assert.throws(
      () => runtimeProfile(env, entry, binding as unknown as ScopedTemporalTransport),
      /^Error: scoped_temporal_transport_invalid$/,
    );
  }
  assert.throws(() => runtimeProfile(matching, 'shared-api'), /dedicated_local_temporal_required/);
});

test('exact legacy loopback/fixture profile shape and restrictions survive the optional seam', () => {
  const local = { ...env, TEMPORAL_ADDRESS: '127.0.0.1:19723', TEMPORAL_NAMESPACE: namespace };
  for (const entry of entries) {
    const profile = runtimeProfile(local, entry);
    assert.deepEqual(profile, {
      profile: 'scoped',
      address: '127.0.0.1:19723',
      namespace,
      revision: 'v2',
      destination,
    });
    assert.equal(Object.hasOwn(profile, 'temporalConnection'), false);
    assert.throws(
      () => runtimeProfile({ ...local, TEMPORAL_ADDRESS: address }, entry),
      /dedicated_local_temporal_required/,
    );
  }
  assert.deepEqual(runtimeProfile({}, 'worker'), {
    profile: 'fixture',
    address: 'temporal:7233',
    namespace: 'default',
    revision: 'v2',
    destination: 'http://destination:8092',
  });
  assert.throws(
    () => runtimeProfile({}, 'worker', keyTransport),
    /scoped_temporal_transport_requires_scoped_mode/,
  );
  assert.throws(
    () => runtimeProfile({ RUN_SERVICE_MODE: 'synthetic' }, 'shared-api', binding),
    /scoped_temporal_transport_requires_scoped_mode/,
  );
});

test('certificate, key and optional CA bytes are exact copies in mandatory TLS SDK options', () => {
  const crt = Uint8Array.of(1, 2, 3).subarray(1);
  const key = Buffer.from([4, 5]);
  const ca = Uint8Array.of(6, 7);
  const transport: ScopedTemporalTransport = {
    address,
    namespace,
    authentication: { kind: 'mtls', crt, key },
    serverRootCACertificate: ca,
  };
  const connection = scopedTemporalConnection(transport);
  const expected = {
    address,
    tls: {
      serverRootCACertificate: Uint8Array.of(6, 7),
      clientCertPair: { crt: Uint8Array.of(2, 3), key: Uint8Array.of(4, 5) },
    },
  };
  assert.deepEqual(connection, expected);
  assert(!('apiKey' in connection));
  const second = scopedTemporalConnection(transport);
  assert.notEqual(connection.tls.serverRootCACertificate, ca);
  assert.notEqual(connection.tls.serverRootCACertificate, second.tls.serverRootCACertificate);
  assert('clientCertPair' in connection.tls);
  assert.notEqual(connection.tls.clientCertPair.crt, crt);
  assert.notEqual(connection.tls.clientCertPair.key, key);
  crt.fill(9);
  key.fill(9);
  ca.fill(9);
  assert.deepEqual(connection, expected);
  assert.deepEqual(second, expected);
  const root = Uint8Array.of(10);
  const api = scopedTemporalConnection({ ...keyTransport, serverRootCACertificate: root });
  root.fill(11);
  assert.deepEqual(api, { address, tls: { serverRootCACertificate: Uint8Array.of(10) }, apiKey });
  assert.deepEqual(
    scopedTemporalConnection({
      address,
      namespace,
      authentication: { kind: 'mtls', crt: Uint8Array.of(1), key: Uint8Array.of(2) },
    }),
    { address, tls: { clientCertPair: { crt: Uint8Array.of(1), key: Uint8Array.of(2) } } },
  );
});

test('malformed or ambiguous remote target, namespace, credentials and override options fail closed', () => {
  const invalidAddresses = [
    'https://temporal.deployment.invalid:7233',
    'temporal.deployment.invalid',
    'TEMPORAL.deployment.invalid:7233',
    'temporal.deployment.invalid.:7233',
    'temporal.deployment.invalid:07233',
    'temporal.deployment.invalid:0',
    'temporal.deployment.invalid:65536',
    ' temporal.deployment.invalid:7233',
    'temporal.deployment.invalid:7233\n',
    'user@temporal.deployment.invalid:7233',
    'temporal.deployment.invalid:7233/path',
    'temporal.deployment.invalid:7233?query',
    'temporal.deployment.invalid:7233#fragment',
    'temporal..invalid:7233',
    'temporal-.invalid:7233',
    '_temporal.invalid:7233',
    'éxample.invalid:7233',
    'localhost:7233',
    '127.0.0.1:7233',
    '127.0.0.0x1:7233',
    '[::1]:7233',
    'single-label:7233',
    '123.456:7233',
    `${'a'.repeat(64)}.invalid:7233`,
  ];
  const invalidNamespaces = [
    '',
    'default',
    'DEFAULT',
    '.hidden',
    'bad/namespace',
    'bad.namespace',
    ' whitespace',
    'name\n',
    'a'.repeat(129),
  ];
  const malformed = [
    ...invalidAddresses.map((address) => ({ ...keyTransport, address })),
    ...invalidNamespaces.map((namespace) => ({ ...keyTransport, namespace })),
    { ...keyTransport, tls: false },
    { ...keyTransport, proxy: { target: 'never' } },
    { ...keyTransport, metadata: { authorization: 'never' } },
    { ...keyTransport, serverNameOverride: address },
    { ...keyTransport, serverRootCACertificate: undefined },
    { ...keyTransport, serverRootCACertificate: new Uint8Array() },
    { ...keyTransport, serverRootCACertificate: new Uint8Array(1024 * 1024 + 1) },
    { ...keyTransport, authentication: { kind: 'api-key', apiKey, crt: Uint8Array.of(1) } },
    {
      ...keyTransport,
      authentication: { kind: 'mtls', crt: Uint8Array.of(1), key: Uint8Array.of(2), apiKey },
    },
    ...['', ' ', 'with space', 'x\ny', 'abc\0def', 'é', 'a'.repeat(8193)].map((apiKey) => ({
      ...keyTransport,
      authentication: { kind: 'api-key', apiKey },
    })),
    { ...keyTransport, authentication: { kind: 'mtls', crt: Uint8Array.of(1) } },
    { ...keyTransport, authentication: { kind: 'mtls', crt: Uint8Array.of(1), key: [] } },
    {
      ...keyTransport,
      authentication: { kind: 'mtls', crt: new Uint8Array(), key: Uint8Array.of(2) },
    },
    {
      ...keyTransport,
      authentication: { kind: 'mtls', crt: Uint8Array.of(1), key: new Uint8Array(1024 * 1024 + 1) },
    },
    { ...keyTransport, authentication: { kind: 'unauthenticated' } },
    { ...keyTransport, authentication: null },
    null,
    [],
    'unexpected',
    {},
    Object.assign(Object.create({ extra: true }), keyTransport),
    { ...keyTransport, [Symbol('unknown')]: true },
  ];
  for (const item of malformed) {
    assert.throws(
      () => runtimeProfile(env, 'worker', item as unknown as ScopedTemporalTransport),
      /^Error: scoped_temporal_transport_invalid$/,
    );
    assert.throws(
      () => scopedTemporalConnection(item as unknown as ScopedTemporalTransport),
      /^Error: scoped_temporal_transport_invalid$/,
    );
  }
  // Validated configuration is a data-only snapshot; no property getters execute.
  let reads = 0;
  const accessor = {
    ...keyTransport,
    get authentication(): never {
      reads++;
      throw Error('private');
    },
  };
  assert.throws(
    () => scopedTemporalConnection(accessor),
    /^Error: scoped_temporal_transport_invalid$/,
  );
  assert.equal(reads, 0);
  const disguisedEmpty = new Uint8Array();
  Object.defineProperty(disguisedEmpty, 'byteLength', { value: 1 });
  assert.throws(
    () => scopedTemporalConnection({ ...keyTransport, serverRootCACertificate: disguisedEmpty }),
    /^Error: scoped_temporal_transport_invalid$/,
  );
});

test('deployment transport accepts only explicit own component keys and snapshots the wrapper', () => {
  assert.equal(scopedDeploymentTransport(), undefined);
  const original = { temporal: keyTransport };
  const result = scopedDeploymentTransport(original);
  assert.notEqual(result, original);
  assert.equal(result?.temporal, keyTransport);
  original.temporal = { ...keyTransport, namespace: 'new-namespace' };
  assert.equal(result?.temporal?.namespace, namespace);
  const database = { url: 'synthetic placeholder' } as unknown as NonNullable<
    ScopedDeploymentTransport['database']
  >;
  assert.deepEqual(scopedDeploymentTransport({ database, temporal: keyTransport }), {
    database,
    temporal: keyTransport,
  });
  for (const value of [
    null,
    {},
    [],
    'invalid',
    { temporal: undefined },
    { database: undefined },
    { temporal: null },
    { database: 0 },
    { temporal: keyTransport, other: true },
    Object.assign(Object.create({ database }), { temporal: keyTransport }),
    { temporal: keyTransport, [Symbol('other')]: true },
  ])
    assert.throws(
      () => scopedDeploymentTransport(value as ScopedDeploymentTransport),
      /^Error: scoped_deployment_transport_invalid$/,
    );
});
