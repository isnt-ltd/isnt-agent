import { deflateSync, inflateSync } from "node:zlib";
import { TOOL_LIMITS, ToolFault } from "./limits.ts";
import type { SuppliedPng } from "./schemas.ts";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let crc = n;
  for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}

export interface DecodedPng { width: number; height: number; rgba: Buffer; }

function invalid(): never { throw new ToolFault("unsupported_image", "Use a valid non-interlaced 8-bit RGB or RGBA PNG."); }

export function decodeSuppliedPng(image: SuppliedPng, remainingPixels: number = TOOL_LIMITS.maxImagePixels): DecodedPng {
  const bytes = Buffer.from(image.base64, "base64");
  if (bytes.length > TOOL_LIMITS.maxImageBytes) throw new ToolFault("resource_limit", "PNG byte limit exceeded.");
  // Buffer's decoder is permissive, so require a canonical encoding as well as the schema regex.
  if (bytes.toString("base64") !== image.base64) invalid();
  return decodePng(bytes, remainingPixels);
}

export function decodePng(bytes: Buffer, remainingPixels: number = TOOL_LIMITS.maxImagePixels): DecodedPng {
  if (bytes.length > TOOL_LIMITS.maxImageBytes) throw new ToolFault("resource_limit", "PNG byte limit exceeded.");
  if (!bytes.subarray(0, 8).equals(SIGNATURE)) invalid();
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  let hasHeader = false;
  let hasData = false;
  let endedData = false;
  let hasEnd = false;
  let chunkCount = 0;
  const compressed: Buffer[] = [];
  while (offset < bytes.length) {
    if (++chunkCount > TOOL_LIMITS.maxPngChunks) throw new ToolFault("resource_limit", "PNG chunk limit exceeded.");
    if (offset + 12 > bytes.length) invalid();
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) invalid();
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type)) invalid();
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length)) invalid();
    if (!hasHeader && type !== "IHDR") invalid();
    if (hasData && type !== "IDAT") endedData = true;
    if (type === "IHDR") {
      if (hasHeader || length !== 13) invalid();
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (width === 0 || height === 0) invalid();
      if (width > TOOL_LIMITS.maxImageSide || height > TOOL_LIMITS.maxImageSide || width * height > Math.min(TOOL_LIMITS.maxImagePixels, remainingPixels)) {
        throw new ToolFault("resource_limit", "PNG dimension or pixel limit exceeded.");
      }
      if (data[8] !== 8 || (data[9] !== 2 && data[9] !== 6) || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) invalid();
      channels = data[9] === 6 ? 4 : 3;
      hasHeader = true;
    } else if (type === "IDAT") {
      if (endedData) invalid();
      hasData = true;
      compressed.push(data);
    } else if (type === "IEND") {
      if (length !== 0 || !hasData || end !== bytes.length) invalid();
      hasEnd = true;
      offset = end;
      break;
    } else if (type === "PLTE") {
      // Optional palettes have no effect on truecolor samples.
      if (hasData || length === 0 || length > 768 || length % 3 !== 0) invalid();
    } else if (type === "tRNS" || type === "acTL" || type === "fcTL" || type === "fdAT" || type[0] === type[0]!.toUpperCase()) {
      // Transparency must be explicit RGBA; animation and unknown critical chunks are rejected.
      invalid();
    }
    offset = end;
  }
  if (!hasEnd) invalid();
  const rowBytes = width * channels;
  const expectedBytes = (rowBytes + 1) * height;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expectedBytes });
  } catch { invalid(); }
  if (raw.length !== expectedBytes) invalid();
  const rgba = Buffer.alloc(width * height * 4);
  let previous = Buffer.alloc(rowBytes);
  for (let y = 0; y < height; y++) {
    const row = Buffer.allocUnsafe(rowBytes);
    const filter = raw[y * (rowBytes + 1)]!;
    if (filter > 4) invalid();
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= channels ? row[x - channels]! : 0;
      const up = previous[x]!;
      const upperLeft = x >= channels ? previous[x - channels]! : 0;
      const predictor = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? Math.floor((left + up) / 2) : paeth(left, up, upperLeft);
      row[x] = (raw[y * (rowBytes + 1) + 1 + x]! + predictor) & 255;
    }
    for (let x = 0; x < width; x++) {
      const target = (y * width + x) * 4;
      rgba[target] = row[x * channels]!;
      rgba[target + 1] = row[x * channels + 1]!;
      rgba[target + 2] = row[x * channels + 2]!;
      rgba[target + 3] = channels === 4 ? row[x * channels + 3]! : 255;
    }
    previous = row;
  }
  return { width, height, rgba };
}

function paeth(left: number, up: number, upperLeft: number): number {
  const prediction = left + up - upperLeft;
  const a = Math.abs(prediction - left);
  const b = Math.abs(prediction - up);
  const c = Math.abs(prediction - upperLeft);
  return a <= b && a <= c ? left : b <= c ? up : upperLeft;
}

function chunk(type: string, data: Buffer): Buffer {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  result.write(type, 4, 4, "ascii");
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, data.length + 8)), data.length + 8);
  return result;
}

/** Re-encode decoded pixels without ancillary metadata before giving them to an OCR adapter. */
export function encodePng(image: DecodedPng): Buffer {
  const { width, height, rgba } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > TOOL_LIMITS.maxImageSide || height > TOOL_LIMITS.maxImageSide || width * height > TOOL_LIMITS.maxImagePixels || rgba.length !== width * height * 4) {
    throw new ToolFault("resource_limit", "Invalid image dimensions or pixel buffer.");
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}
