import { z } from 'zod';
import { defineApplication, defineReport, type ModuleHost } from '../application';

/**
 * A small application-owned agent built solely from the report extension.
 * A deployment supplies its reviewed implementation digest and tenant policy.
 */
export function createRegionApplication(implementationSha256: string, permittedTenant: string) {
  const region = z.string().min(1).max(32);
  const report = defineReport({
    manifest: {
      id: 'region-check@1',
      implementationSha256,
      readCapability: 'region@1',
      deadlineMs: 2000,
    },
    input: z.strictObject({ sourceId: z.literal('region'), text: region }),
    output: z.strictObject({ matched: z.boolean() }),
    async run({ source, read }) {
      const record = z.strictObject({ region }).parse(await read());
      return { matched: source.text === record.region };
    },
  });
  const application = defineApplication({
    reports: {
      modules: [report],
      permits: (tenant, ref) =>
        tenant === permittedTenant &&
        ref.id === report.reference.id &&
        ref.digest === report.reference.digest,
    },
  });
  return {
    application,
    submission(text: string, requestId: string) {
      return {
        version: 1 as const,
        workflow: 'document-report' as const,
        requestId,
        input: { sourceId: 'region', text: region.parse(text), module: report.reference },
      };
    },
  };
}

/** Local synthetic adapter. An application supplies its own authorized read. */
export function regionFixtureReader(
  permittedTenant: string,
  expectedRegion: string,
): NonNullable<ModuleHost['read']> {
  const record = z
    .strictObject({ region: z.string().min(1).max(32) })
    .parse({ region: expectedRegion });
  return async (name, invocation) => {
    invocation.signal.throwIfAborted();
    if (name !== 'region@1' || invocation.tenantId !== permittedTenant)
      throw new Error('region_read_denied');
    return record;
  };
}
