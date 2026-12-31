import { encodePng } from "./png.ts";
import type { SuppliedPng, ToolCall } from "./schemas.ts";

/** Generated pixels only: no external font, image, file, URL or personal data. */
export function createSyntheticDocumentPng(): SuppliedPng {
  const font: Record<string, readonly string[]> = {
    L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
    A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["01110", "10001", "00001", "00110", "00001", "10001", "01110"],
  };
  const text = "LOCAL DEMO";
  const scale = 8;
  const margin = 32;
  const width = text.length * 6 * scale + margin * 2;
  const height = 7 * scale + margin * 2;
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (const [index, char] of [...text].entries()) {
    const glyph = font[char];
    if (!glyph) continue;
    for (let y = 0; y < 7; y++) for (let x = 0; x < 5; x++) {
      if (glyph[y]![x] !== "1") continue;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const offset = ((margin + y * scale + dy) * width + margin + index * 6 * scale + x * scale + dx) * 4;
        rgba[offset] = 0; rgba[offset + 1] = 0; rgba[offset + 2] = 0;
      }
    }
  }
  return { mediaType: "image/png", base64: encodePng({ width, height, rgba }).toString("base64") };
}

export function createSyntheticToolCalls(): { comparison: ToolCall; ocr: ToolCall; lookup: ToolCall } {
  const before = Buffer.alloc(4 * 4 * 4, 255);
  const after = Buffer.from(before);
  after[20] = 0; after[21] = 0; after[22] = 0;
  const image = (rgba: Buffer): SuppliedPng => ({ mediaType: "image/png", base64: encodePng({ width: 4, height: 4, rgba }).toString("base64") });
  return {
    comparison: { name: "compare_screenshots", input: { before: image(before), after: image(after), channelThreshold: 0 } },
    ocr: { name: "ocr_document", input: { pages: [createSyntheticDocumentPng()], language: "eng" } },
    lookup: { name: "demo_lookup", input: { table: "demo_items", filters: { status: "ready" }, limit: 10 } },
  };
}
