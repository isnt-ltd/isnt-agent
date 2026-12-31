import assert from "node:assert/strict";
import test from "node:test";
import { createLocalTools, createSyntheticToolCalls, createTesseractAdapter } from "../src/index.ts";

test("preinstalled Tesseract reads generated synthetic document through public entry point", { skip: process.env.ISNT_TEST_TESSERACT !== "1" }, async () => {
  const tools = createLocalTools({ ocrAdapter: createTesseractAdapter() });
  try {
    const result = await tools.execute(createSyntheticToolCalls().ocr, { privacy: { allowLocalProcessing: true, dataClass: "synthetic" } });
    assert.equal(result.status, "ok", JSON.stringify(result));
    if (result.status === "ok" && result.data.kind === "ocr-document") {
      assert.equal(result.data.text, "LOCAL DEMO");
    } else assert.fail("Expected OCR document");
  } finally { tools.close(); }
});
