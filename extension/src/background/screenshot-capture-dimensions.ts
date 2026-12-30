import type { ScreenshotFormat } from "../shared/generated/protocol.js";

export interface ImageDimensions {
  width: number;
  height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_IHDR = [0x49, 0x48, 0x44, 0x52] as const;
const RIFF_MAGIC = [0x52, 0x49, 0x46, 0x46] as const;
const WEBP_MAGIC = [0x57, 0x45, 0x42, 0x50] as const;

function bytesMatchAt(
  bytes: Uint8Array,
  offset: number,
  expected: ReadonlyArray<number>,
): boolean {
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) |
    (bytes[offset + 1]! << 16) |
    (bytes[offset + 2]! << 8) |
    bytes[offset + 3]!
  );
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function positiveDimensions(width: number, height: number): ImageDimensions | null {
  return width > 0 && height > 0 ? { width, height } : null;
}

function parsePngDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 24) return null;
  if (!bytesMatchAt(bytes, 0, PNG_SIGNATURE) || !bytesMatchAt(bytes, 12, PNG_IHDR)) {
    return null;
  }
  return positiveDimensions(readU32BE(bytes, 16), readU32BE(bytes, 20));
}

function isJpegSofMarker(marker: number): boolean {
  if (marker < 0xc0 || marker > 0xcf) return false;
  return marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function skipJpegPadding(bytes: Uint8Array, start: number): number {
  let offset = start;
  while (offset < bytes.length && bytes[offset] === 0xff) {
    offset += 1;
  }
  return offset;
}

function parseJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null;
  }
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    offset = skipJpegPadding(bytes, offset);
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset += 1;

    // Standalone markers without length field.
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const segLen = readU16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.length) break;

    if (isJpegSofMarker(marker) && segLen >= 7 && offset + 7 <= bytes.length) {
      return positiveDimensions(readU16BE(bytes, offset + 5), readU16BE(bytes, offset + 3));
    }
    offset += segLen;
  }
  return null;
}

function parseWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 21) return null;
  if (!bytesMatchAt(bytes, 0, RIFF_MAGIC) || !bytesMatchAt(bytes, 8, WEBP_MAGIC)) {
    return null;
  }
  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunk === "VP8X" && bytes.length >= 30) {
    return positiveDimensions(readU24LE(bytes, 24) + 1, readU24LE(bytes, 27) + 1);
  }
  if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return positiveDimensions(width, height);
  }
  if (
    chunk === "VP8 " &&
    bytes.length >= 30 &&
    bytesMatchAt(bytes, 23, [0x9d, 0x01, 0x2a])
  ) {
    return positiveDimensions(
      readU16LE(bytes, 26) & 0x3fff,
      readU16LE(bytes, 28) & 0x3fff,
    );
  }
  return null;
}

/**
 * Parses pixel dimensions from PNG, JPEG, or WebP binary headers.
 */
export function parseImageDimensions(
  bytes: Uint8Array,
  format: ScreenshotFormat,
): ImageDimensions | null {
  switch (format) {
    case "png":
      return parsePngDimensions(bytes);
    case "jpeg":
      return parseJpegDimensions(bytes);
    case "webp":
      return parseWebpDimensions(bytes);
  }
}
