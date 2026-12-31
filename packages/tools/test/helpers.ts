import { crc32, deflateSync } from "node:zlib";
import { encodePng } from "../src/png.ts";
import type { SuppliedPng } from "../src/index.ts";

export function image(width = 2, height = 2, rgba = Buffer.alloc(width * height * 4, 255)): SuppliedPng {
  return { mediaType: "image/png", base64: encodePng({ width, height, rgba }).toString("base64") };
}

export function chunk(type: string, data: Buffer): Buffer {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length, 0);
  result.write(type, 4, 4, "ascii");
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, data.length + 8)), data.length + 8);
  return result;
}

export function independentPng(options: { width: number; height: number; raw: Buffer; colorType?: number; bitDepth?: number; interlace?: number; metadata?: string }): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(options.width, 0); header.writeUInt32BE(options.height, 4);
  header[8] = options.bitDepth ?? 8; header[9] = options.colorType ?? 6; header[12] = options.interlace ?? 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    ...(options.metadata ? [chunk("tEXt", Buffer.from(`Comment\0${options.metadata}`))] : []),
    chunk("IDAT", deflateSync(options.raw)), chunk("IEND", Buffer.alloc(0)),
  ]);
}
