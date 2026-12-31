export const TOOL_LIMITS = Object.freeze({
  maxImageBytes: 4 * 1024 * 1024,
  maxRequestImageBytes: 8 * 1024 * 1024,
  maxImageSide: 4096,
  maxImagePixels: 4_000_000,
  maxPngChunks: 1024,
  maxRequestPixels: 8_000_000,
  maxDocumentPages: 5,
  maxOcrChars: 32_000,
  ocrTimeoutMs: 15_000,
  maxOcrStderrBytes: 8192,
  maxLookupRows: 25,
});

export class ToolFault extends Error {
  readonly code: ToolErrorCode;
  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.name = "ToolFault";
    this.code = code;
  }
}

export type ToolErrorCode =
  | "invalid_input"
  | "resource_limit"
  | "unsupported_image"
  | "dimension_mismatch"
  | "privacy_denied"
  | "review_required"
  | "review_rejected"
  | "adapter_unavailable"
  | "adapter_failed"
  | "busy"
  | "cancelled"
  | "timeout"
  | "closed";
