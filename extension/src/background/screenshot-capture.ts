import type { ScreenshotFormat } from "../shared/generated/protocol.js";
import { type AnnotationBox, drawAnnotations } from "./screenshot-capture-annotations.js";
import { type ImageDimensions, parseImageDimensions } from "./screenshot-capture-dimensions.js";

export type { AnnotationBox, ImageDimensions };
export { parseImageDimensions };

export const MAX_CONCURRENT_SCREENSHOTS = 2;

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

function buildPassthroughImage(
  cleanBase64: string,
  sourceFormat: ScreenshotFormat,
): ProcessedImage {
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

function computeTargetDimensions(
  origWidth: number,
  origHeight: number,
  maxDimension: number | null | undefined,
): ImageDimensions {
  if (typeof maxDimension !== "number" || maxDimension <= 0) {
    return { width: origWidth, height: origHeight };
  }
  const longest = Math.max(origWidth, origHeight);
  if (longest <= maxDimension) {
    return { width: origWidth, height: origHeight };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(origWidth * scale)),
    height: Math.max(1, Math.round(origHeight * scale)),
  };
}

function hasWorkerCanvasSupport(): boolean {
  return (
    typeof globalThis.OffscreenCanvas === "function" &&
    typeof globalThis.createImageBitmap === "function" &&
    typeof globalThis.Blob === "function"
  );
}

function buildEncodeOptions(
  targetFormat: ScreenshotFormat,
  quality: number | null | undefined,
): { type: string; quality?: number } {
  const encodeOptions: { type: string; quality?: number } = {
    type: formatMimeType(targetFormat),
  };
  if (targetFormat === "jpeg" || targetFormat === "webp") {
    const q = typeof quality === "number" ? quality : 80;
    encodeOptions.quality = Math.min(1, Math.max(0.01, q / 100));
  }
  return encodeOptions;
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

  if (!needsTransform || !hasWorkerCanvasSupport()) {
    return buildPassthroughImage(cleanBase64, sourceFormat);
  }

  const rawBytes = base64ToUint8Array(cleanBase64);
  const blobBuffer = new ArrayBuffer(rawBytes.byteLength);
  new Uint8Array(blobBuffer).set(rawBytes);
  const inputBlob = new Blob([blobBuffer], { type: formatMimeType(sourceFormat) });
  const bitmap = await createImageBitmap(inputBlob);
  try {
    const { width, height } = computeTargetDimensions(
      bitmap.width,
      bitmap.height,
      maxDimension,
    );

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Unable to acquire 2D context on OffscreenCanvas.");
    }
    ctx.drawImage(bitmap, 0, 0, width, height);

    let annotated = false;
    if (hasAnnotations) {
      const resizeX = bitmap.width > 0 ? width / bitmap.width : 1;
      const resizeY = bitmap.height > 0 ? height / bitmap.height : 1;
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

    const encodeOptions = buildEncodeOptions(targetFormat, quality);
    const outBlob = await canvas.convertToBlob(encodeOptions);
    const outBytes = new Uint8Array(await outBlob.arrayBuffer());
    return {
      dataBase64: uint8ArrayToBase64(outBytes),
      byteLength: outBytes.byteLength,
      width,
      height,
      format: targetFormat,
      mimeType: encodeOptions.type,
      annotated,
    };
  } finally {
    bitmap.close?.();
  }
}
