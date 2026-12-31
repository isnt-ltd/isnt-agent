# Local tools

`@isnt/tools` provides three local read-only tools, exported from `src/index.ts`. Runtime dependency: `zod ^4.1.13`. ESM TypeScript source exports work with the root `tsx` runtime. Node 24+ is required for the built-in SQLite adapter. No separate database library, image library, browser, network service or provider key is needed.

| Tool | Input | Result |
|---|---|---|
| `compare_screenshots` | Two supplied PNGs and optional `channelThreshold` (0–255, default 0) | Changed pixel count/ratio, maximum RGBA channel delta, and a bounding rectangle. Equal dimensions required. |
| `ocr_document` | 1–5 supplied PNG document pages; English only | Per-page text and combined text, explicitly marked `untrusted-extracted-text` and `requiresHumanReview: true`. |
| `demo_lookup` | Literal `demo_items` table, allowlisted filters and a limit | Seeded synthetic rows from a private in-memory SQLite database. |

No tool captures a screen or accepts a URL, filesystem path, database connection string, SQL statement, executable or arbitrary command arguments. Screenshot capture was optional and is intentionally absent. PDFs, JPEGs and other document formats must first be rendered into PNG pages by a separately reviewed adapter; this package does not parse them. PNG support is deliberately narrow: non-interlaced 8-bit RGB/RGBA, with CRC checks, all five row filters and bounded inflation. Indexed, grayscale, animated, interlaced, 16-bit and RGB `tRNS` images are rejected. Pixel comparison uses decoded sample values, including alpha, with no perceptual, antialiasing or color profile normalization.

```ts
import {
  createLocalTools,
  createSyntheticToolCalls,
  createTesseractAdapter,
} from '@isnt/tools';

const tools = createLocalTools({ ocrAdapter: createTesseractAdapter() });
const fixtures = createSyntheticToolCalls();
const result = await tools.execute(fixtures.lookup, {
  privacy: { allowLocalProcessing: true, dataClass: 'synthetic' },
});
tools.close();
```

`createSyntheticToolCalls()` returns `comparison`, `ocr` and `lookup` calls generated from code, without reading any images, fonts or other files. Comparison changes one of sixteen pixels. Lookup filters the six seeded rows to the three marked `ready`. OCR's synthetic document reads “LOCAL DEMO.” These fixtures provide a keyless integrated demo. Only the OCR call needs a configured adapter.

## Host review and privacy

The host calls `tools.preview(rawCall)` to validate and obtain `{status:'ok', plan:{name,inputDigest,summary,requiresReviewForSuppliedImages}}`. The digest covers the tool name and normalized input, including image bytes and defaulted settings. The preview contains no image content or lookup filter text. `localToolDefinitions` exposes JSON input schemas; the Zod schemas are also exported.

The host must construct the trusted `ToolContext`. Never accept `privacy` or `review` from a model argument, upload body or untrusted tool result. A successful user-supplied image execution requires:

```ts
const preview = tools.preview(recordedCall);
// Persist the exact recorded call + preview. Render a host-owned review UI.
if (preview.status === 'ok') {
  // Only after the real user approves this recorded proposal:
  const result = await tools.execute(recordedCall, {
    privacy: { allowLocalProcessing: true, dataClass: 'user-supplied' },
    review: { decision: 'approved', inputDigest: preview.plan.inputDigest },
  });
}
```

Rejected or mismatched approval prevents processing. `restricted` data and denied local-processing policy always fail. Synthetic host-owned fixtures can run without image review. `REVIEW_ENABLED=false` may be used for these synthetic demos; it does not bypass the supplied-image privacy gate. The package does not persist review decisions: the server owns durable reviews, sessions and idempotency. `audit.executionKey` is stable for equivalent normalized requests and can key host replay protection. Re-executing a read-only call itself is safe, but OCR correctness must still be reviewed.

`execute` returns `{status:'ok',data,audit}` or `{status:'error',error:{code,message},audit?}`. Audit includes only tool name, digest, execution key and local/read-only flags. No raw input, extracted text, stderr or adapter exception is logged by this package. Results can contain supplied document text, so the host must keep those results out of telemetry and treat extracted instructions as untrusted evidence, never system instructions. The host must cap HTTP request sizes before parsing, scope stored uploads/results to sessions, and implement its retention policy; this package writes no uploaded data to disk.

## Bounds and offline OCR

Limits are exported as `TOOL_LIMITS`: 4 MiB per encoded PNG, 8 MiB image bytes per call, side length ≤4096, 4 million pixels per image, 8 million pixels per call (checked before decoding the next page), 1024 PNG chunks, five document pages, 32,000 combined OCR characters, 25 lookup rows, one active OCR document per instance, and 15 seconds for an OCR document. Native Tesseract also has a 15-second kill timer, bounded stdout/stderr, and one OpenMP thread. Cancellation propagates to the native process; `close()` cancels pending OCR and closes the demo DB. An adapter that ignores cancellation is quarantined from new OCR work until it settles.

`OfflineOcrAdapter` is a trusted host extension with `id`, `offline:true` and `recognizePng({png,language,signal,maxOutputChars})`. It must obey cancellation and never upload bytes. Input is re-encoded from decoded pixels to strip ancillary PNG metadata before the adapter sees it. The default `createTesseractAdapter()` pipes pixels via stdin to preinstalled `tesseract stdin stdout -l eng --psm 6 quiet`, with no shell, user flags, path arguments or inherited application secrets. It never downloads binaries or trained data. If Tesseract/English data is unavailable, it returns an actionable error.

For optional Debian-based Docker OCR support, the integrator can add OS packages `tesseract-ocr` and `tesseract-ocr-eng` at image build time. The application remains usable with OCR disabled. Input, time and output bounds do not impose a hard native-process memory limit; use Docker memory/CPU/PID limits for that isolation. The adapter is a local convenience, not a sandbox for arbitrary documents or executable extensions.

## Verification

Run from the repository root after the integrator installs workspace dependencies:

```sh
npm run typecheck -w @isnt/tools
npm test -w @isnt/tools
npm run test:ocr -w @isnt/tools # optional: requires preinstalled Tesseract + English data
```

The tests use the exported package entry point for tool behavior. They cover strict schemas, review/digest binding, privacy denial, RGBA diffing, SQL injection-like values as bound literals, malformed PNGs, independent fixtures for all row filters, bounded inflation, aggregate resource limits, metadata stripping, cancellation/concurrency, close behavior and adapter-error redaction. The optional native test checks extraction of generated synthetic text. OCR is imperfect: an earlier block-font numeric fixture was read with a wrong final digit. The final phrase fixture does not establish accuracy on scans, numbers, arbitrary layouts or PDF documents.

Primary references used: [Node SQLite](https://nodejs.org/api/sqlite.html) for prepared binding and in-memory databases, [Node child processes](https://nodejs.org/api/child_process.html) for process/stream control, and [Tesseract CLI](https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html) for offline invocation and English language data. The bounded PNG implementation uses the [PNG specification](https://www.w3.org/TR/png-3/) chunk and filtering model.
