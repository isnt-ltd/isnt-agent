import { z } from 'zod';
import {
  defineApplication,
  defineReport,
} from '../../../runtime-fixture/run-service/src/application.ts';
import type { ModuleHost } from '../../../runtime-fixture/run-service/src/application.ts';
import { analyzePreparedDiscovery, type PreparedDiscovery } from '../server/discovery-data.ts';
import {
  parseDiscoveryResult,
  validateDiscoveryInput,
  type DiscoveryInput,
} from '../src/discovery.ts';

const sourceId = 'pool-shark-area';
const capability = 'pool-imagery-analysis@1';
const referenceSchema = z.strictObject({
  preparationId: z.uuid(),
  imageryDigest: z.string().regex(/^[a-f0-9]{64}$/),
  area: z.strictObject({
    center: z.strictObject({ lat: z.number(), lng: z.number() }),
    radiusMiles: z.number(),
  }),
});

function preparationReference(text: string) {
  const parsed = referenceSchema.parse(JSON.parse(text));
  return { ...parsed, area: validateDiscoveryInput(parsed.area) };
}

export function createPoolSharkApplication(
  implementationSha256: string,
  tenant: string,
  prepared: Map<string, PreparedDiscovery>,
) {
  const report = defineReport({
    manifest: {
      id: 'pool-shark-discovery@1',
      implementationSha256,
      readCapability: capability,
      deadlineMs: 5000,
    },
    input: z.strictObject({
      sourceId: z.literal(sourceId),
      text: z
        .string()
        .max(1024)
        .refine((text) => {
          try {
            preparationReference(text);
            return true;
          } catch {
            return false;
          }
        }),
    }),
    output: z.record(z.string(), z.json()).refine((value) => parseDiscoveryResult(value) !== null),
    async run({ read }) {
      const result = parseDiscoveryResult(await read());
      if (!result) throw new Error('invalid_pool_discovery_result');
      return result;
    },
  });
  const application = defineApplication({
    reports: {
      modules: [report],
      permits: (id, ref) =>
        id === tenant && ref.id === report.reference.id && ref.digest === report.reference.digest,
    },
  });
  const read: NonNullable<ModuleHost['read']> = async (name, invocation) => {
    invocation.signal.throwIfAborted();
    if (
      name !== capability ||
      invocation.tenantId !== tenant ||
      invocation.source.sourceId !== sourceId
    )
      throw new Error('pool_read_denied');
    const ref = preparationReference(invocation.source.text);
    const record = prepared.get(ref.preparationId);
    if (
      !record ||
      record.imageryDigest !== ref.imageryDigest ||
      JSON.stringify(record.input) !== JSON.stringify(ref.area)
    )
      throw new Error('pool_preparation_binding_mismatch');
    return analyzePreparedDiscovery(record, invocation.signal);
  };
  return {
    application,
    read,
    submission(area: DiscoveryInput, requestId: string, imageryDigest: string) {
      return {
        version: 1 as const,
        workflow: 'document-report' as const,
        requestId,
        input: {
          sourceId,
          module: report.reference,
          text: JSON.stringify(
            preparationReference(JSON.stringify({ preparationId: requestId, imageryDigest, area })),
          ),
        },
      };
    },
  };
}
