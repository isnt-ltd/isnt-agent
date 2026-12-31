import { z } from 'zod';
import { digest } from '../../../src/contracts';
import { reviewedDestinationBinding } from '../../../src/reviewed-capabilities';
import type { ScopedRunClient, ReportSubmit, ReviewedCapabilitySubmit } from '../../client.mjs';
import { defineApplication, defineReport } from '../application';

const slip = z.strictObject({
  order: z.string().regex(/^BOX-[0-9]{3}$/),
  units: z.number().int().min(1).max(99),
});
const delivery = z.enum(['standard', 'express']);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const sourceId = 'packing-slip';
const source = z.strictObject({ sourceId: z.literal(sourceId), text: z.string().min(1).max(64) });

/** Synthetic example. This host permits only one known order and quantity, even for direct API calls. */
export function createPackingApplication(
  implementationSha256: string,
  permittedTenant: string,
  destination: string,
) {
  const parser = defineReport({
    manifest: { id: 'packing-slip@1', implementationSha256, deadlineMs: 2000 },
    input: source,
    output: slip,
    async run({ source }) {
      const match = /^Order: (BOX-[0-9]{3})\nUnits: ([1-9][0-9]?)$/.exec(source.text);
      if (!match) throw new Error('invalid_packing_slip');
      return { order: match[1]!, units: Number(match[2]) };
    },
  });
  const resource = slip.extend({ reportId: z.uuid(), sourceDigest: sha, outputDigest: sha });
  const args = z.strictObject({ delivery });
  const application = defineApplication({
    reports: { modules: [parser], permits: (tenant) => tenant === permittedTenant },
    reviewed: {
      descriptors: [
        {
          manifest: {
            id: 'packing-label@1',
            implementationSha256,
            deadlineMs: 2000,
            contractSha256: digest(
              'packing-label/1: order,units,reportId,sourceDigest,outputDigest; delivery; order,units,delivery',
            ),
            destinationBindingDigest: reviewedDestinationBinding(destination),
          },
          resource,
          args,
          receipt: slip.extend({ delivery }),
          matchesReceipt: ({ resource, args }, receipt) =>
            receipt.order === resource.order &&
            receipt.units === resource.units &&
            receipt.delivery === args.delivery,
        },
      ],
      permits: (tenant, _pin, target, action) =>
        tenant === permittedTenant &&
        target.order === 'BOX-123' &&
        target.units === 5 &&
        (action.delivery === 'standard' || action.delivery === 'express'),
    },
  });

  return {
    application,
    report(text: string, requestId: string): ReportSubmit {
      return {
        version: 1,
        workflow: 'document-report',
        requestId,
        input: { ...source.parse({ sourceId, text }), module: parser.reference },
      };
    },
    // Explicit client-side mapping only. Calling this never submits or approves a write.
    // A direct submitter can supply advisory IDs and hashes. Require a host evidence
    // catalog for authoritative provenance; never use these fields to grant permission.
    async propose(
      client: Pick<ScopedRunClient, 'get'>,
      reportId: string,
      requestId: string,
    ): Promise<ReviewedCapabilitySubmit> {
      const run = await client.get(reportId);
      if (
        run.version !== 1 ||
        run.id !== reportId ||
        run.definition !== 'document-report@1' ||
        run.terminal !== true ||
        run.status !== 'succeeded' ||
        run.contentRetired ||
        run.outcome?.kind !== 'module-report' ||
        run.outcome.report.status !== 'module_completed' ||
        run.module?.id !== parser.reference.id ||
        run.module.digest !== parser.reference.digest ||
        run.outcome.report.module.id !== parser.reference.id ||
        run.outcome.report.module.digest !== parser.reference.digest
      )
        throw new Error('completed_packing_report_required');
      const { output, outputDigest, sourceDigest } = run.outcome.report;
      const parsed = slip.parse(output);
      if (
        digest(parsed) !== outputDigest ||
        digest({ sourceId, text: `Order: ${parsed.order}\nUnits: ${parsed.units}` }) !==
          sourceDigest
      )
        throw new Error('packing_report_mismatch');
      return {
        version: 1,
        workflow: 'reviewed-capability',
        requestId,
        input: {
          capability: application.pins.reviewed[0]!,
          resource: resource.parse({ ...parsed, reportId, sourceDigest, outputDigest }),
          args: { delivery: 'standard' },
        },
      };
    },
  };
}
