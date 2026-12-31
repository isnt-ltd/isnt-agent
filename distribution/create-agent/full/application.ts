import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineApplication, defineReport } from '@isntltd/runtime';
import { ReportRegistry } from '@isntltd/runtime/reports';
import { z } from 'zod';

// This example is one source file. A deployed host should pin the reviewed build artifact.
const implementationSha256 = createHash('sha256')
  .update(readFileSync(new URL(import.meta.url)))
  .digest('hex');
export const report = defineReport({
  manifest: { id: 'stock-count@1', implementationSha256, deadlineMs: 1000 },
  input: z.strictObject({ sourceId: z.literal('stock'), text: z.string().regex(/^\d{1,6}$/) }),
  output: z.strictObject({ order: z.number().int().nonnegative() }),
  async run({ source }) {
    return { order: Math.max(0, 20 - Number(source.text)) };
  },
});

// Keep the authenticated tenant on the host. Never accept it from the submitted report.
const permits = (tenant: string, pin: { digest: string }) =>
  tenant === 'sample-shop' && pin.digest === report.reference.digest;
export const application = defineApplication({ reports: { modules: [report], permits } });
export const registry = new ReportRegistry([report], { permits });
