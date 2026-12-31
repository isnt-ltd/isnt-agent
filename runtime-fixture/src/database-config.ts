import { tenantIdSchema } from './contracts';
import {
  checkedScopedPostgresTransport,
  scopedDatabaseOptions,
  type ScopedPostgresTransport,
  type StoreProfile,
} from './store';
export type { ScopedPostgresTransport } from './store';

type Entry = 'shared-api' | 'dispatcher' | 'worker';
export interface TenantDatabase {
  tenantId: string;
  url: string;
}
export type RuntimeDatabaseConfig =
  | { kind: 'local'; url: string }
  | {
      kind: 'tenant-map';
      tenants: readonly TenantDatabase[];
      transport?: Readonly<ScopedPostgresTransport>;
    }
  | { kind: 'executor'; url: string; transport?: Readonly<ScopedPostgresTransport> };

/** Select exactly one database access model before reading or opening a login. */
export function runtimeDatabaseConfig(
  env: NodeJS.ProcessEnv,
  profile: StoreProfile,
  entry: Entry,
  transport?: ScopedPostgresTransport,
): RuntimeDatabaseConfig {
  const mode = env.RUNTIME_DATABASE_ACCESS;
  const url = env.RUNTIME_DATABASE_URL;
  const map = env.RUNTIME_DATABASE_TENANT_URLS;
  if (mode === undefined) {
    if (transport !== undefined || map !== undefined || entry === 'dispatcher')
      throw new Error('runtime_database_access_invalid');
    return { kind: 'local', url: url! };
  }
  if (profile !== 'scoped') throw new Error('runtime_database_access_invalid');
  const checked = transport === undefined ? undefined : checkedScopedPostgresTransport(transport);
  if (mode === 'executor' && entry !== 'shared-api' && map === undefined && url) {
    scopedDatabaseOptions(url, checked);
    return { kind: 'executor', url, ...(checked ? { transport: checked } : {}) };
  }
  if (mode !== 'tenant-map' || entry !== 'shared-api' || url !== undefined || !map)
    throw new Error('runtime_database_access_invalid');
  try {
    const parsed: unknown = JSON.parse(map);
    if (!Array.isArray(parsed) || !parsed.length || parsed.length > 64) throw new Error();
    const targets = new Set<string>(),
      users = new Set<string>(),
      ids = new Set<string>();
    const tenants: TenantDatabase[] = parsed.map((item: unknown) => {
      if (
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        Object.keys(item).length !== 2 ||
        !('tenantId' in item) ||
        !('url' in item) ||
        typeof item.url !== 'string' ||
        item.url.length > 4096
      )
        throw new Error();
      const tenantId = tenantIdSchema.parse(item.tenantId);
      const database = scopedDatabaseOptions(item.url, checked);
      if (ids.has(tenantId) || !database.user || users.has(database.user)) throw new Error();
      ids.add(tenantId);
      users.add(database.user);
      targets.add(JSON.stringify([database.host, database.port, database.database]));
      return { tenantId, url: item.url };
    });
    // One dispatcher observes one admission/outbox database. Multiple tenant
    // logins are required, but a tenant map spanning physical targets is not.
    if (targets.size !== 1) throw new Error();
    return { kind: 'tenant-map', tenants, ...(checked ? { transport: checked } : {}) };
  } catch {
    throw new Error('runtime_database_tenant_map_invalid');
  }
}
