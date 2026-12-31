import { ToolFault } from "./limits.ts";
import type { DecodedPng } from "./png.ts";

export interface PixelDiffResult {
  kind: "pixel-diff";
  width: number;
  height: number;
  totalPixels: number;
  changedPixels: number;
  changedRatio: number;
  maxChannelDelta: number;
  channelThreshold: number;
  bounds: { x: number; y: number; width: number; height: number } | null;
}

export function comparePixels(before: DecodedPng, after: DecodedPng, channelThreshold: number): PixelDiffResult {
  if (before.width !== after.width || before.height !== after.height) {
    throw new ToolFault("dimension_mismatch", "Screenshots must have identical dimensions; resize explicitly before comparing.");
  }
  let changedPixels = 0;
  let maxChannelDelta = 0;
  let minX = before.width;
  let minY = before.height;
  let maxX = -1;
  let maxY = -1;
  const totalPixels = before.width * before.height;
  for (let pixel = 0; pixel < totalPixels; pixel++) {
    let delta = 0;
    for (let channel = 0; channel < 4; channel++) {
      delta = Math.max(delta, Math.abs(before.rgba[pixel * 4 + channel]! - after.rgba[pixel * 4 + channel]!));
    }
    maxChannelDelta = Math.max(maxChannelDelta, delta);
    if (delta > channelThreshold) {
      changedPixels++;
      const x = pixel % before.width;
      const y = Math.floor(pixel / before.width);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  return {
    kind: "pixel-diff", width: before.width, height: before.height, totalPixels,
    changedPixels, changedRatio: changedPixels / totalPixels, maxChannelDelta, channelThreshold,
    bounds: changedPixels === 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
  };
}
