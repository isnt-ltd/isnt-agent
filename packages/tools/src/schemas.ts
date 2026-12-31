import { z } from "zod";
import { TOOL_LIMITS } from "./limits.ts";

const maxBase64Chars = Math.ceil(TOOL_LIMITS.maxImageBytes / 3) * 4;
export const suppliedPngSchema = z.strictObject({
  mediaType: z.literal("image/png"),
  base64: z.string().min(4).max(maxBase64Chars)
    .pipe(z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).refine(value => value.length % 4 === 0)),
});

export const compareScreenshotsInputSchema = z.strictObject({
  before: suppliedPngSchema,
  after: suppliedPngSchema,
  channelThreshold: z.number().int().min(0).max(255).default(0),
});

export const ocrDocumentInputSchema = z.strictObject({
  pages: z.array(suppliedPngSchema).min(1).max(TOOL_LIMITS.maxDocumentPages),
  language: z.literal("eng").default("eng"),
});

export const demoLookupInputSchema = z.strictObject({
  table: z.literal("demo_items"),
  filters: z.strictObject({
    id: z.string().regex(/^demo-\d{3}$/).optional(),
    category: z.enum(["design", "engineering", "operations"]).optional(),
    status: z.enum(["draft", "ready", "blocked"]).optional(),
    namePrefix: z.string().min(1).max(80).optional(),
  }).default({}),
  limit: z.number().int().min(1).max(TOOL_LIMITS.maxLookupRows).default(10),
});

export const toolCallSchema = z.discriminatedUnion("name", [
  z.strictObject({ name: z.literal("compare_screenshots"), input: compareScreenshotsInputSchema }),
  z.strictObject({ name: z.literal("ocr_document"), input: ocrDocumentInputSchema }),
  z.strictObject({ name: z.literal("demo_lookup"), input: demoLookupInputSchema }),
]);

export type ToolCall = z.infer<typeof toolCallSchema>;
export type ToolName = ToolCall["name"];
export type SuppliedPng = z.infer<typeof suppliedPngSchema>;
export type DemoLookupInput = z.infer<typeof demoLookupInputSchema>;

export const localToolDefinitions = Object.freeze([
  {
    name: "compare_screenshots",
    description: "Compare two supplied bounded PNG screenshots by RGBA pixel difference; no capture or URLs.",
    inputSchema: z.toJSONSchema(compareScreenshotsInputSchema),
    readOnly: true, localOnly: true, reviewForSuppliedImages: true,
  },
  {
    name: "ocr_document",
    description: "Extract untrusted text from up to five supplied PNG document pages using an offline adapter.",
    inputSchema: z.toJSONSchema(ocrDocumentInputSchema),
    readOnly: true, localOnly: true, reviewForSuppliedImages: true,
  },
  {
    name: "demo_lookup",
    description: "Read seeded synthetic demo_items through allowlisted bound filters, never SQL or connection strings.",
    inputSchema: z.toJSONSchema(demoLookupInputSchema),
    readOnly: true, localOnly: true, reviewForSuppliedImages: false,
  },
]);
