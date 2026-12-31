import { createHash } from "node:crypto";
import { comparePixels } from "./diff.ts";
import type { PixelDiffResult } from "./diff.ts";
import { createDemoLookup } from "./database.ts";
import type { DemoLookupResult } from "./database.ts";
import { TOOL_LIMITS, ToolFault } from "./limits.ts";
import type { ToolErrorCode } from "./limits.ts";
import { decodeSuppliedPng, encodePng } from "./png.ts";
import type { DecodedPng } from "./png.ts";
import { toolCallSchema } from "./schemas.ts";
import type { ToolCall, ToolName } from "./schemas.ts";
import type { OfflineOcrAdapter } from "./ocr.ts";

export { TOOL_LIMITS, ToolFault } from "./limits.ts";
export type { ToolErrorCode } from "./limits.ts";
export { localToolDefinitions, toolCallSchema, suppliedPngSchema, compareScreenshotsInputSchema, ocrDocumentInputSchema, demoLookupInputSchema } from "./schemas.ts";
export type { ToolCall, ToolName, SuppliedPng } from "./schemas.ts";
export { createTesseractAdapter } from "./ocr.ts";
export type { OfflineOcrAdapter, OcrPageRequest } from "./ocr.ts";
export type { PixelDiffResult } from "./diff.ts";
export type { DemoItem, DemoLookupResult } from "./database.ts";
export { createSyntheticToolCalls, createSyntheticDocumentPng } from "./demo.ts";

export interface ToolContext {
  /** Trusted host policy; never populate from model tool arguments. */
  privacy: { allowLocalProcessing: boolean; dataClass: "synthetic" | "user-supplied" | "restricted" };
  /** Persist host review separately and bind it to this exact inputDigest. */
  review?: { decision: "approved" | "rejected"; inputDigest: string };
  signal?: AbortSignal;
}

export interface ToolPlan {
  name: ToolName;
  inputDigest: string;
  requiresReviewForSuppliedImages: boolean;
  summary: string;
}
export interface ToolAudit { name: ToolName; inputDigest: string; executionKey: string; localOnly: true; readOnly: true; }
export interface OcrDocumentResult {
  kind: "ocr-document";
  pages: { page: number; text: string }[];
  text: string;
  provenance: "untrusted-extracted-text";
  requiresHumanReview: true;
  adapter: string;
}
export type ToolData = PixelDiffResult | OcrDocumentResult | DemoLookupResult;
export type ToolResult =
  | { status: "ok"; data: ToolData; audit: ToolAudit }
  | { status: "error"; error: { code: ToolErrorCode; message: string }; audit?: ToolAudit };
export type ToolPreviewResult = { status: "ok"; plan: ToolPlan } | Extract<ToolResult, { status: "error" }>;

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
}

function makePlan(call: ToolCall): ToolPlan {
  const inputDigest = createHash("sha256").update(canonicalJson(call)).digest("hex");
  return {
    name: call.name, inputDigest, requiresReviewForSuppliedImages: call.name !== "demo_lookup",
    summary: call.name === "compare_screenshots" ? "Compare two supplied PNG screenshots locally." : call.name === "ocr_document" ? `Extract English text from ${call.input.pages.length} supplied PNG page(s) locally.` : "Read filtered rows from the seeded synthetic demo_items table.",
  };
}

function failure(code: ToolErrorCode, message: string, audit?: ToolAudit): Extract<ToolResult, { status: "error" }> {
  return { status: "error", error: { code, message }, ...(audit ? { audit } : {}) };
}

export function previewToolCall(raw: unknown): ToolPreviewResult {
  const parsed = toolCallSchema.safeParse(raw);
  // Do not return caller data or input-bearing schema diagnostics.
  if (!parsed.success) return failure("invalid_input", "Input does not match the tool's strict schema.");
  if (!withinByteBudget(parsed.data)) return failure("resource_limit", "Request image byte limit exceeded.");
  return { status: "ok", plan: makePlan(parsed.data) };
}

function withinByteBudget(call: ToolCall): boolean {
  const images = call.name === "demo_lookup" ? [] : call.name === "ocr_document" ? call.input.pages : [call.input.before, call.input.after];
  return images.reduce((sum, image) => sum + Buffer.byteLength(image.base64, "base64"), 0) <= TOOL_LIMITS.maxRequestImageBytes;
}

function enforceRequestBudget(images: readonly { base64: string }[]): void {
  const bytes = images.reduce((sum, image) => sum + Buffer.byteLength(image.base64, "base64"), 0);
  if (bytes > TOOL_LIMITS.maxRequestImageBytes) throw new ToolFault("resource_limit", "Request image byte limit exceeded.");
}

function enforcePixelBudget(images: readonly DecodedPng[]): void {
  if (images.reduce((sum, image) => sum + image.width * image.height, 0) > TOOL_LIMITS.maxRequestPixels) {
    throw new ToolFault("resource_limit", "Request pixel limit exceeded.");
  }
}

/** Server-side package entry point. No network, capture, uploads or content logging. */
export function createLocalTools(options: { ocrAdapter?: OfflineOcrAdapter } = {}) {
  const demo = createDemoLookup();
  const lifetime = new AbortController();
  let closed = false;
  let ocrBusy = false;
  let activeAdapterWork: Promise<string> | undefined;
  return {
    preview: previewToolCall,
    async execute(raw: unknown, context: ToolContext): Promise<ToolResult> {
      const parsed = toolCallSchema.safeParse(raw);
      if (!parsed.success) return failure("invalid_input", "Input does not match the tool's strict schema.");
      const call = parsed.data;
      if (!withinByteBudget(call)) return failure("resource_limit", "Request image byte limit exceeded.");
      const plan = makePlan(call);
      const audit: ToolAudit = { name: call.name, inputDigest: plan.inputDigest, executionKey: `${call.name}:${plan.inputDigest}`, localOnly: true, readOnly: true };
      if (closed) return failure("closed", "The local tools instance is closed.", audit);
      if (!context.privacy.allowLocalProcessing || context.privacy.dataClass === "restricted") return failure("privacy_denied", "Host privacy policy does not permit this local processing.", audit);
      if (plan.requiresReviewForSuppliedImages && context.privacy.dataClass === "user-supplied") {
        if (context.review?.inputDigest === plan.inputDigest && context.review.decision === "rejected") return failure("review_rejected", "Host review rejected this exact input.", audit);
        if (context.review?.decision !== "approved" || context.review.inputDigest !== plan.inputDigest) return failure("review_required", "Host approval for this exact input digest is required.", audit);
      }
      if (context.signal?.aborted) return failure("cancelled", "Tool execution was cancelled.", audit);
      try {
        if (call.name === "demo_lookup") return { status: "ok", data: demo.lookup(call.input), audit };
        if (call.name === "compare_screenshots") {
          enforceRequestBudget([call.input.before, call.input.after]);
          const before = decodeSuppliedPng(call.input.before);
          const after = decodeSuppliedPng(call.input.after);
          enforcePixelBudget([before, after]);
          return { status: "ok", data: comparePixels(before, after, call.input.channelThreshold), audit };
        }
        if (!options.ocrAdapter || options.ocrAdapter.offline !== true) return failure("adapter_unavailable", "Configure a trusted offline OCR adapter to enable document extraction.", audit);
        if (ocrBusy || activeAdapterWork) return failure("busy", "Only one OCR document can run at a time per tools instance.", audit);
        ocrBusy = true;
        try {
          enforceRequestBudget(call.input.pages);
          const images: DecodedPng[] = [];
          let remainingPixels = TOOL_LIMITS.maxRequestPixels;
          for (const page of call.input.pages) {
            const image = decodeSuppliedPng(page, remainingPixels);
            remainingPixels -= image.width * image.height;
            images.push(image);
          }
          enforcePixelBudget(images);
          const timeoutSignal = AbortSignal.timeout(TOOL_LIMITS.ocrTimeoutMs);
          const signal = AbortSignal.any([lifetime.signal, timeoutSignal, ...(context.signal ? [context.signal] : [])]);
          const pages: OcrDocumentResult["pages"] = [];
          let textChars = 0;
          for (const [index, image] of images.entries()) {
            if (signal.aborted) throw new ToolFault(timeoutSignal.aborted ? "timeout" : "cancelled", "OCR stopped before completion.");
            // Quarantine an adapter that ignores cancellation: new requests remain busy until it settles.
            const work = Promise.resolve().then(() => options.ocrAdapter!.recognizePng({ png: encodePng(image), language: "eng", signal, maxOutputChars: TOOL_LIMITS.maxOcrChars - textChars })).catch(error => { throw sanitizeAdapterError(error); });
            activeAdapterWork = work;
            const clear = () => { if (activeAdapterWork === work) activeAdapterWork = undefined; };
            void work.then(clear, clear);
            const text = await waitForOcr(work, signal);
            if (typeof text !== "string" || text.length > TOOL_LIMITS.maxOcrChars - textChars) throw new ToolFault("resource_limit", "OCR document text limit exceeded.");
            textChars += text.length + (index === 0 ? 0 : 2);
            if (textChars > TOOL_LIMITS.maxOcrChars) throw new ToolFault("resource_limit", "OCR document text limit exceeded.");
            pages.push({ page: index + 1, text });
          }
          if (signal.aborted) throw new ToolFault(timeoutSignal.aborted ? "timeout" : "cancelled", "OCR stopped before completion.");
          return { status: "ok", data: { kind: "ocr-document", pages, text: pages.map(page => page.text).join("\n\n"), provenance: "untrusted-extracted-text", requiresHumanReview: true, adapter: options.ocrAdapter.id }, audit };
        } finally { ocrBusy = false; }
      } catch (error) {
        if (error instanceof ToolFault) return failure(error.code, error.message, audit);
        return failure("adapter_failed", "Local tool processing failed.", audit);
      }
    },
    close() { if (!closed) { closed = true; lifetime.abort(); demo.close(); } },
  };
}

function sanitizeAdapterError(error: unknown): ToolFault {
  if (error instanceof ToolFault) {
    if (error.code === "adapter_unavailable") return new ToolFault("adapter_unavailable", "Install offline Tesseract with English language data or configure a trusted offline OCR adapter.");
    if (error.code === "resource_limit") return new ToolFault("resource_limit", "OCR output or diagnostic limit exceeded.");
    if (error.code === "timeout" || error.code === "cancelled") return new ToolFault(error.code, "OCR stopped before completion.");
  }
  return new ToolFault("adapter_failed", "Offline OCR processing failed.");
}

function waitForOcr(work: Promise<string>, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); reject(new ToolFault(signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled", "OCR stopped before completion.")); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    void work.then(text => { cleanup(); resolve(text); }, error => { cleanup(); reject(error); });
  });
}
