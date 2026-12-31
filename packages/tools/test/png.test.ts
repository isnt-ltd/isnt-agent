import assert from "node:assert/strict";
import test from "node:test";
import { decodePng, decodeSuppliedPng } from "../src/png.ts";
import { TOOL_LIMITS, ToolFault } from "../src/index.ts";
import { chunk, image, independentPng } from "./helpers.ts";

test("decodes all PNG row filters against independent known RGB pixels", () => {
  const original = [10, 20, 30, 40, 50, 60];
  const rowTwo = [20, 30, 40, 80, 90, 100];
  // Predictors for second-row Sub, Up, Average and Paeth are explicitly derived from these pixels.
  const encoded = [rowTwo, [20, 30, 40, 60, 60, 60], [10, 10, 10, 40, 40, 40], [15, 20, 25, 50, 50, 50], [10, 10, 10, 40, 40, 40]];
  for (let filter = 0; filter <= 4; filter++) {
    const bytes = independentPng({ width: 2, height: 2, colorType: 2, raw: Buffer.from([0, ...original, filter, ...encoded[filter]!]) });
    const result = decodePng(bytes);
    assert.deepEqual([...result.rgba], [10, 20, 30, 255, 40, 50, 60, 255, 20, 30, 40, 255, 80, 90, 100, 255]);
  }
});

test("rejects corrupt checksums, truncated PNGs and trailing data", () => {
  const valid = Buffer.from(image().base64, "base64");
  const corrupt = Buffer.from(valid); corrupt[29] = corrupt[29]! ^ 1;
  for (const bytes of [corrupt, valid.subarray(0, -1), Buffer.concat([valid, Buffer.from("secret")])]) {
    assert.throws(() => decodePng(bytes), (error: unknown) => error instanceof ToolFault && error.code === "unsupported_image");
  }
});

test("rejects dimensions before inflate and caps inflated bytes independently of compressed size", () => {
  const oversized = independentPng({ width: TOOL_LIMITS.maxImageSide + 1, height: 1, raw: Buffer.alloc(1) });
  assert.throws(() => decodePng(oversized), (error: unknown) => error instanceof ToolFault && error.code === "resource_limit");
  const bomb = independentPng({ width: 1, height: 1, raw: Buffer.alloc(1_000_000) });
  assert.throws(() => decodePng(bomb), (error: unknown) => error instanceof ToolFault && error.code === "unsupported_image");
});

test("rejects unimplemented PNG formats and invalid filters", () => {
  for (const options of [{ bitDepth: 16 }, { colorType: 3 }, { interlace: 1 }, {}]) {
    const bytes = independentPng({ width: 1, height: 1, raw: Buffer.from([5, 1, 2, 3, 255]), ...options });
    assert.throws(() => decodePng(bytes));
  }
});

test("requires canonical base64 and bounds supplied image bytes", () => {
  const source = image();
  assert.throws(() => decodeSuppliedPng({ ...source, base64: `${source.base64}\n` }));
  assert.throws(() => decodePng(Buffer.alloc(TOOL_LIMITS.maxImageBytes + 1)), (error: unknown) => error instanceof ToolFault && error.code === "resource_limit");
});

test("bounds chunk count before creating an unbounded list of IDAT fragments", () => {
  const valid = Buffer.from(image().base64, "base64");
  const tooMany = Buffer.concat([valid.subarray(0, 33), ...Array.from({ length: TOOL_LIMITS.maxPngChunks }, () => chunk("IDAT", Buffer.alloc(0))), valid.subarray(33)]);
  assert.throws(() => decodePng(tooMany), (error: unknown) => error instanceof ToolFault && error.code === "resource_limit");
});
