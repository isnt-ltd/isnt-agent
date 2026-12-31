# Host database isolation for shared runs

The shared API accepts one trusted host identity resolver and a map of tenant services. Each service uses an independently authenticated PostgreSQL login and its own pool. The dispatcher and worker use a dedicated executor login. A separate authority login can record role withdrawals. The migration owner stays outside all three runtime paths.

## Verify with disposable roles

With the existing root and runtime dependencies, local PostgreSQL utilities and system OpenSSL, run `npm run test:scoped-runs` from the repository root. The verifier creates a separate loopback cluster and a database for the [boundary test](test/database-boundary.test.ts). It generates independent ephemeral login credentials for two tenant pools, one executor and one authority. The test deliberately changes policy bodies, mapping protections, column, table and sequence grants to check startup refusal. Use the verifier to own the entire database lifecycle. Each ordinary run additionally provisions two private loopback TLS PostgreSQL clusters with one-day synthetic certificates. The authenticated-transport test verifies actual TLS sessions, scope and executor binding, denies an untrusted CA and wrong DNS certificate, and denies a plaintext connection. The verifier removes the synthetic certificate material and all its owned clusters on completion. This is controlled local transport evidence and does not certify an installed production endpoint.

The test covers real role grants, missing and spoofed transaction context, backend reuse after commit and rollback, wrong-route rejection, cross-tenant child records and outbox inserts, review and worker claims, role withdrawal and rejection of a changed policy set. It exercises the store and HTTP adapter directly. It does not start Temporal.

## Install once in a dedicated database

Use a new scoped database and a separate migration login. Have the host provision dedicated PostgreSQL login roles with no inherited memberships or prior table grants, no schema or database creation rights, and no role administration, replication, superuser or RLS bypass privileges. Restrict database connections at the host boundary. Supply connection URLs through host-owned configuration. The default scoped PostgreSQL transport accepts numeric loopback addresses and remains suitable for isolated fixtures.

A trusted host can explicitly bind authenticated PostgreSQL transport through `ScopedPostgresTransport` from `src/database-config.ts` or `src/store.ts`. Supply the canonical lowercase ASCII DNS host (without a trailing dot or numeric IP literal), explicit port and exact database name. The connection URL must match all three values and supply its own login credentials; no query-string transport settings are accepted. The programmatic transport enables TLS with required certificate verification and the DNS server name. Optionally supply a PEM CA bundle (string or UTF-8 bytes); the framework validates, copies and normalizes CA certificates. Without this value the Node runtime's default trust store applies. The adapter cannot disable verification or fall back to an unencrypted connection after a TLS failure.

`runtimeDatabaseConfig(env, 'scoped', entry, transport)` validates and returns the copied transport for the protected tenant-map or executor configuration. Pass that result to `openScopedDatabase(url, access, config.transport)` or `openScopedExecutor(url, expected, config.transport)`; a direct scoped migration Store can take the same explicit fourth argument. A local or fixture database-access mode rejects an explicit transport. Tenant URL maps still require distinct logins at the same exact database target, and existing startup verification checks the mapped role, forced RLS and catalog fingerprints after connecting. The default package commands do not enable authenticated network database transport by environment alone. The trusted application builder supplies this configuration without placing the CA, credentials or URLs in telemetry.

Host deployment still owns network policy, DNS, trust and certificate lifecycle, credential rotation, server-side TLS requirements and qualifying every production endpoint. The explicit transport is independent of the scheduler and destination transports.

The following examples use source module names relative to `runtime-fixture`. The host supplies the URLs, identity resolver and verified executor settings. Run the migration before admitting work.

```ts
import { Store } from './src/store';
import { RunService } from './run-service/src/service';
import { installScopedDatabaseBoundary } from './src/database-boundary';

const owner = new Store(migrationUrl, 'scoped');
try {
  await new RunService(owner).init();
  await owner.bindExecutor(address, namespace, destination);
  await installScopedDatabaseBoundary(owner, {
    tenants: [
      { tenantId: 'north-division_17', role: 'north_api' },
      { tenantId: 'east-region_22', role: 'east_api' },
    ],
    executorRole: 'execution_worker',
    authorityRole: 'identity_host',
  });
} finally {
  await owner.close();
}
```

The [installation helper](../src/database-boundary.ts) applies grants and policies in a transaction. It rejects an existing policy set or privileged runtime roles. Installation is one-time. A later tenant addition or schema upgrade needs its own reviewed migration. The ordinary fixture initializer does not install roles or policies.

## Serve requests and dispatch work

The compiled shared package has three standalone entry points for the protected reference topology. Supply your own verified settings in each process's private environment after the one-time migration; the example variable names describe the contract and contain no login values.

| Process    | Database access and configuration                                                                                                                                                                                                         | Start command in `runtime-fixture` |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Shared API | `RUNTIME_DATABASE_ACCESS=tenant-map`, `RUNTIME_DATABASE_TENANT_URLS` as a JSON array of `{tenantId,url}` entries with unique tenant/logins and a common database target, `RUN_SERVICE_AUTH_TOKENS` for the fixture host identity resolver | `npm run start:shared`             |
| Dispatcher | `RUNTIME_DATABASE_ACCESS=executor`, `RUNTIME_DATABASE_URL` for the verified executor login, exact `DESTINATION_URL` used during installation                                                                                              | `npm run start:shared-dispatcher`  |
| Worker     | The same executor mode and dedicated executor database URL, plus the deployment-bound destination                                                                                                                                         | `npm run start:shared-worker`      |

All three processes use `RUN_SERVICE_MODE=scoped` and the same dedicated `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE`. In tenant-map mode the API rejects `RUNTIME_DATABASE_URL`, opens only verified tenant services and does not connect to the scheduler. The dispatcher and worker reject tenant-map configuration and never initialize schema or grant access in executor mode. The API readiness response is based on its verified stores and listener; it does not attest the independent dispatcher's health. Track the dispatcher and worker separately. The current protected reference transport retains its loopback-only settings.

For a compiled application host, the API exports `runSharedApi({identity, service})`, the dispatcher exports `runDispatcherProcess(serviceFactory)`, and the worker exports `runSharedWorker(activityFactory)`. Their default arguments reproduce the standalone commands. The trusted factories receive the exact store opened by the runtime and use its startup and cleanup lifecycle. API and dispatcher factories must return a service bound to that same store; a mismatch or factory failure closes the owned store before readiness. Supply descriptor-only validation to the API and dispatcher and executor capabilities to the worker.

Application hosts that use another identity provider can compose the same boundaries directly instead of selecting the standalone fixture resolver:

A trusted `HostIdentityResolver.resolve(request, signal?)` resolves current host membership on every scoped request. Initial lookups have a three-second server deadline. Long-lived scoped event streams also resolve the same request against current host authority on a separate 30-second cadence (a server-owned composition setting is bounded to 100–45,000 ms). Each refresh, including the database role check, has a three-second deadline. Refreshes cannot switch tenant, actor or role, or extend the stream beyond its original or subsequently shortened expiration. The event loop waits for a due refresh before sending more events; a denied, expired, changed or unavailable session closes the stream. The independent timer also closes a blocked drain, and connection closure cancels an outstanding lookup. The database role withdrawal check remains active on each event page and after drain. Previously delivered events cannot be withdrawn.

Async host adapters should honor the optional abort signal to cancel their own I/O and resolve current server-side membership rather than reuse a stale authority cache. The runtime bounds the wait and disregards late results even if an adapter ignores cancellation; it cannot preempt synchronous blocking host code. The fixture bearer registry remains supported and does not acquire an identity-provider dependency.

```ts
import { openScopedDatabase, openScopedExecutor } from './src/database-boundary';
import { createRunApi } from './run-service/src/api';
import { RunService } from './run-service/src/service';
import { dispatcher } from './run-service/src/dispatch';

const tenantServices = new Map<string, RunService>();
for (const { tenantId, url } of tenantConnections) {
  if (tenantServices.has(tenantId)) throw new Error('duplicate tenant');
  const db = await openScopedDatabase(url, { kind: 'tenant', tenantId });
  tenantServices.set(tenantId, new RunService(db));
}
const api = createRunApi(tenantServices, { auth: hostIdentityResolver });
const executor = await openScopedExecutor(executorUrl, { address, namespace, destination });
const dispatch = dispatcher(new RunService(executor), temporalClient);
```

Use the existing [startup lifecycle](src/main.ts) to own the server, readiness and shutdown. Verify every tenant store with `store.checkReady({address, namespace})`. Begin invoking `dispatch()` only after listener and client readiness. Stop scheduling, drain the active delivery, close the server and client, then call `store.close()` on every opened store. Include partial initialization in host cleanup. For stricter process isolation, run the dispatcher in its own trusted process using only the executor URL. The request host needs only tenant URLs. Never call schema initialization on a restricted store.

A current installation fingerprints normalized grant role names and policy definitions, allowing a trusted logical backup to restore across clusters with different role OIDs. The earlier development-only numeric OID fingerprint remains valid in its original catalog. Cross-cluster restore of that older format requires a reviewed policy migration. Use the isolated `npm run test:scoped-restore -- --out /path/to/new/private/restore-evidence.json` gate to check database and destination recovery before adopting a topology.

The worker opens its executor connection with `openScopedExecutor(executorUrl, {address, namespace, destination})` before registering the [scoped workflow module](../src/scoped-workflows.ts) and [activities](../src/activities.ts). Supply the same address, namespace and exact destination origin used during installation. Open the authority store separately with `openScopedDatabase(authorityUrl, {kind:'authority'})` and call `await authority.revokeRole(principal)` for a permanent tenant, actor and role withdrawal. This store cannot issue grants or read run data.

## Trust and policy boundaries

- Tenant policies require both the bound login and a transaction-local tenant setting. Missing or changed context denies rows. A tenant can only set a context that exposes its own rows. Use `store.db.query` for standalone application reads and `store.tx` for multi-statement work. A raw pool query has no automatic tenant context.
- The API chooses the tenant service only after the host resolves the current session. Unknown tenants and mismatched or unverified stores fail closed. The host still owns identity verification and timely role withdrawal. Actor ownership, reviewer separation and proposal binding remain service-level controls.
- Tenant-bearing child rows use composite tenant and run foreign keys. Events, audit, proposals and shared metadata derive scope through the parent run. Outbox policies follow each supported command kind to its protected reference. Unsupported references have no tenant-visible path.
- The executor has explicit cross-tenant processing rights and cannot change the recorded principal, grant itself a role or mutate the database role map. Treat its process and the migration owner as trusted. Existing grants and policy drift require operational monitoring. On installation, the migration owner records a SHA-256 digest of PostgreSQL’s normalized policies and sorted relation, column and sequence grants, bound to each login, role kind and tenant. Opening a store checks that digest and the enabled and forced RLS flags, including the login mapping. Replacing an expression under the same policy name fails the check. PostgreSQL upgrades or authorized policy and grant changes may require a reviewed migration to establish a new baseline. Runtime logins cannot rewrite that baseline. Privileged administrators and installed host code remain trusted.
