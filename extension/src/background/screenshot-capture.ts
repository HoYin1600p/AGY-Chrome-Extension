import type { ScreenshotFormat } from "../shared/generated/protocol.js";

export const MAX_CONCURRENT_SCREENSHOTS = 2;

export interface ImageDimensions {
  width: number;
  height: number;
}

export interface AnnotationBox {
  ref: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ProcessScreenshotOptions {
  annotations?: ReadonlyArray<AnnotationBox>;
  devicePixelRatio?: number;
  clipOrigin?: { x: number; y: number };
}

export interface ProcessedImage {
  dataBase64: string;
  byteLength: number;
  width: number;
  height: number;
  format: ScreenshotFormat;
  mimeType: string;
  annotated: boolean;
}

const SOM_PALETTE = [
  "#e11d48",
  "#2563eb",
  "#059669",
  "#d97706",
  "#7c3aed",
  "#0891b2",
] as const;

function drawAnnotations(
  ctx: OffscreenCanvasRenderingContext2D,
  annotations: ReadonlyArray<AnnotationBox>,
  canvasWidth: number,
  canvasHeight: number,
  dpr: number,
  resizeX: number,
  resizeY: number,
  originX: number,
  originY: number,
): number {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const scaleX = safeDpr * resizeX;
  const scaleY = safeDpr * resizeY;
  const avgScale = (scaleX + scaleY) / 2;
  const strokeWidth = Math.max(1.5, Math.min(4, 2 * Math.max(0.75, avgScale * 0.75)));
  const fontSize = Math.max(10, Math.min(22, Math.round(11 * avgScale)));
  const padX = Math.max(3, Math.round(fontSize * 0.35));
  const padY = Math.max(2, Math.round(fontSize * 0.2));

  let drawn = 0;
  ctx.save();
  try {
    ctx.font = `bold ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    ctx.textBaseline = "top";

    for (let i = 0; i < annotations.length; i++) {
      const box = annotations[i]!;
      if (
        !Number.isFinite(box.x) ||
        !Number.isFinite(box.y) ||
        !Number.isFinite(box.width) ||
        !Number.isFinite(box.height) ||
        box.width <= 0 ||
        box.height <= 0
      ) {
        continue;
      }

      const rx = (box.x - originX) * scaleX;
      const ry = (box.y - originY) * scaleY;
      const rw = box.width * scaleX;
      const rh = box.height * scaleY;

      if (rx + rw <= 0 || ry + rh <= 0 || rx >= canvasWidth || ry >= canvasHeight) {
        continue;
      }

      const color = SOM_PALETTE[i % SOM_PALETTE.length]!;

      // Subtle interior tint so overlays remain legible on busy pages.
      ctx.save();
      ctx.globalAlpha = 0.08;
      ctx.fillStyle = color;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.restore();

      // White halo + high-contrast colored border.
      ctx.lineWidth = strokeWidth + 2;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
      ctx.strokeRect(rx, ry, rw, rh);

      ctx.lineWidth = strokeWidth;
      ctx.strokeStyle = color;
      ctx.strokeRect(rx, ry, rw, rh);

      // Numbered @eN badge clamped inside the canvas bounds.
      const label = box.ref;
      const textWidth =
        typeof ctx.measureText === "function"
          ? ctx.measureText(label).width
          : label.length * fontSize * 0.62;
      const badgeW = Math.ceil(textWidth + padX * 2);
      const badgeH = Math.ceil(fontSize + padY * 2);
      const rawBx = rx;
      const rawBy = ry >= badgeH ? ry - badgeH : ry;
      const bx = Math.max(0, Math.min(canvasWidth - badgeW, Math.round(rawBx)));
      const by = Math.max(0, Math.min(canvasHeight - badgeH, Math.round(rawBy)));

      ctx.fillStyle = color;
      ctx.fillRect(bx, by, badgeW, badgeH);

      ctx.lineWidth = 1;
      ctx.strokeStyle = "#ffffff";
      ctx.strokeRect(bx, by, badgeW, badgeH);

      ctx.fillStyle = "#ffffff";
      ctx.fillText(label, bx + padX, by + padY);

      drawn += 1;
    }
  } finally {
    ctx.restore();
  }
  return drawn;
}

export function formatMimeType(format: ScreenshotFormat): string {
  switch (format) {
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "png":
    default:
      return "image/png";
  }
}

export function stripDataUrlPrefix(dataUrl: string): string {
  const idx = dataUrl.indexOf(",");
  if (idx >= 0 && dataUrl.slice(0, idx).includes(";base64")) {
    return dataUrl.slice(idx + 1);
  }
  return dataUrl;
}

export function estimateBase64Bytes(base64: string): number {
  const clean = base64.replace(/\s+/g, "");
  if (clean.length === 0) return 0;
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64.replace(/\s+/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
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

function parsePngDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 24) return null;
  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  // IHDR chunk follows at offset 8; width/height at 16 and 20.
  if (
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const width = readU32BE(bytes, 16);
  const height = readU32BE(bytes, 20);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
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
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset += 1;
    }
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

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7 && offset + 7 <= bytes.length) {
      const height = readU16BE(bytes, offset + 3);
      const width = readU16BE(bytes, offset + 5);
      if (width > 0 && height > 0) {
        return { width, height };
      }
      return null;
    }
    offset += segLen;
  }
  return null;
}

function parseWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 21) return null;
  // RIFF....WEBP
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return null;
  }
  const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunk === "VP8X" && bytes.length >= 30) {
    const width = readU24LE(bytes, 24) + 1;
    const height = readU24LE(bytes, 27) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8 " && bytes.length >= 30) {
    if (bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = readU16LE(bytes, 26) & 0x3fff;
      const height = readU16LE(bytes, 28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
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

export async function processScreenshotImage(
  rawBase64: string,
  sourceFormat: ScreenshotFormat,
  targetFormat: ScreenshotFormat,
  maxDimension: number | null | undefined,
  quality: number | null | undefined,
  options?: ProcessScreenshotOptions,
): Promise<ProcessedImage> {
  const cleanBase64 = rawBase64.replace(/\s+/g, "");
  const annotations = options?.annotations ?? [];
  const hasAnnotations = annotations.length > 0;
  const needsTransform =
    (typeof maxDimension === "number" && maxDimension > 0) ||
    sourceFormat !== targetFormat ||
    hasAnnotations;

  const hasWorkerCanvas =
    typeof globalThis.OffscreenCanvas === "function" &&
    typeof globalThis.createImageBitmap === "function" &&
    typeof globalThis.Blob === "function";

  if (!needsTransform || !hasWorkerCanvas) {
    let rawBytes: Uint8Array | null;
    try {
      rawBytes = base64ToUint8Array(cleanBase64);
    } catch {
      rawBytes = null;
    }
    const dims = rawBytes ? parseImageDimensions(rawBytes, sourceFormat) : null;
    return {
      dataBase64: cleanBase64,
      byteLength: rawBytes ? rawBytes.byteLength : estimateBase64Bytes(cleanBase64),
      width: dims?.width ?? 0,
      height: dims?.height ?? 0,
      format: sourceFormat,
      mimeType: formatMimeType(sourceFormat),
      annotated: false,
    };
  }

  const rawBytes = base64ToUint8Array(cleanBase64);
  const blobBuffer = new ArrayBuffer(rawBytes.byteLength);
  new Uint8Array(blobBuffer).set(rawBytes);
  const inputBlob = new Blob([blobBuffer], { type: formatMimeType(sourceFormat) });
  const bitmap = await createImageBitmap(inputBlob);
  try {
    const origWidth = bitmap.width;
    const origHeight = bitmap.height;
    let width = origWidth;
    let height = origHeight;
    if (typeof maxDimension === "number" && maxDimension > 0) {
      const longest = Math.max(width, height);
      if (longest > maxDimension) {
        const scale = maxDimension / longest;
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
      }
    }

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Unable to acquire 2D context on OffscreenCanvas.");
    }
    ctx.drawImage(bitmap, 0, 0, width, height);

    let annotated = false;
    if (hasAnnotations) {
      const resizeX = origWidth > 0 ? width / origWidth : 1;
      const resizeY = origHeight > 0 ? height / origHeight : 1;
      const drawn = drawAnnotations(
        ctx,
        annotations,
        width,
        height,
        options?.devicePixelRatio ?? 1,
        resizeX,
        resizeY,
        options?.clipOrigin?.x ?? 0,
        options?.clipOrigin?.y ?? 0,
      );
      annotated = drawn > 0;
    }

    const mimeType = formatMimeType(targetFormat);
    const encodeOptions: { type: string; quality?: number } = { type: mimeType };
    if (targetFormat === "jpeg" || targetFormat === "webp") {
      const q = typeof quality === "number" ? quality : 80;
      encodeOptions.quality = Math.min(1, Math.max(0.01, q / 100));
    }

    const outBlob = await canvas.convertToBlob(encodeOptions);
    const outBytes = new Uint8Array(await outBlob.arrayBuffer());
    return {
      dataBase64: uint8ArrayToBase64(outBytes),
      byteLength: outBytes.byteLength,
      width,
      height,
      format: targetFormat,
      mimeType,
      annotated,
    };
  } finally {
    bitmap.close?.();
  }
}
