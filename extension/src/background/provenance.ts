import type { UntrustedPageContent } from "../shared/generated/protocol.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";

const BOUNDARY_PREFIX = "agy-untrusted-";
const LOWER_HEX_16_PATTERN = /^[0-9a-f]{16}$/;

export interface WrapUntrustedContentOptions {
  boundary?: string;
  maxBytes?: number;
  randomHex?: (bytes?: number) => string;
}

export interface WrappedUntrustedContent {
  content: UntrustedPageContent;
  truncated: boolean;
  byteLength: number;
}

function defaultRandomHex(byteLength = 8): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function utf8ByteLengthOfCodePoint(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/**
 * Computes the exact UTF-8 byte length of a well-formed string.
 */
export function utf8ByteLength(input: string): number {
  let bytes = 0;
  for (let i = 0; i < input.length; ) {
    const codePoint = input.codePointAt(i)!;
    bytes += utf8ByteLengthOfCodePoint(codePoint);
    i += codePoint > 0xffff ? 2 : 1;
  }
  return bytes;
}

/**
 * Truncates a sanitized string on Unicode scalar boundaries so UTF-8 encoding
 * never exceeds `maxBytes` and never splits a multi-byte character or surrogate pair.
 */
export function truncateUtf8ScalarSafe(
  sanitized: string,
  maxBytes: number,
): { value: string; byteLength: number; truncated: boolean } {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(`maxBytes must be a non-negative integer (got ${maxBytes}).`);
  }

  let out = "";
  let byteLength = 0;
  let pos = 0;
  const len = sanitized.length;

  while (pos < len) {
    const codePoint = sanitized.codePointAt(pos)!;
    const step = codePoint > 0xffff ? 2 : 1;
    const charBytes = utf8ByteLengthOfCodePoint(codePoint);

    if (byteLength + charBytes > maxBytes) {
      return { value: out, byteLength, truncated: true };
    }

    out += sanitized.slice(pos, pos + step);
    byteLength += charBytes;
    pos += step;
  }

  return { value: out, byteLength, truncated: false };
}

/**
 * Normalizes a page or frame URL/origin into a canonical origin string,
 * falling back to `"opaque"` for empty, malformed, or opaque origins.
 */
export function normalizeContentOrigin(rawOrigin: string): string {
  const sanitized = sanitizeOutgoingString(rawOrigin).trim();
  if (sanitized === "" || sanitized.toLowerCase() === "null") {
    return "opaque";
  }
  try {
    const parsed = new URL(sanitized);
    if (!parsed.origin || parsed.origin === "null") {
      return "opaque";
    }
    return parsed.origin;
  } catch {
    return "opaque";
  }
}

/**
 * Generates a unique provenance boundary formatted as
 * `"agy-untrusted-<16 lowercase hex>"`.
 */
export function createUntrustedBoundary(
  randomHex: (bytes?: number) => string = defaultRandomHex,
): string {
  const raw = randomHex(8).toLowerCase();
  if (LOWER_HEX_16_PATTERN.test(raw)) {
    return `${BOUNDARY_PREFIX}${raw}`;
  }
  const filtered = raw.replace(/[^0-9a-f]/g, "");
  if (filtered.length >= 16) {
    return `${BOUNDARY_PREFIX}${filtered.slice(0, 16)}`;
  }
  const fallback = defaultRandomHex(8).toLowerCase();
  return `${BOUNDARY_PREFIX}${filtered}${fallback}`.slice(0, BOUNDARY_PREFIX.length + 16);
}

/**
 * Wraps raw untrusted web content in an `UntrustedPageContent` envelope with
 * unpaired-surrogate sanitization, optional UTF-8 scalar-safe truncation,
 * normalized origin (`"opaque"` fallback), and a unique provenance boundary.
 */
export function wrapUntrustedContent(
  origin: string,
  rawContent: string,
  options: WrapUntrustedContentOptions = {},
): WrappedUntrustedContent {
  const sanitized = sanitizeOutgoingString(rawContent);
  const boundary =
    typeof options.boundary === "string" && options.boundary.length > 0
      ? sanitizeOutgoingString(options.boundary)
      : createUntrustedBoundary(options.randomHex);
  const normalizedOrigin = normalizeContentOrigin(origin);

  if (options.maxBytes !== undefined) {
    const truncatedResult = truncateUtf8ScalarSafe(sanitized, options.maxBytes);
    return {
      content: {
        origin: normalizedOrigin,
        boundary,
        content: truncatedResult.value,
      },
      truncated: truncatedResult.truncated,
      byteLength: truncatedResult.byteLength,
    };
  }

  return {
    content: {
      origin: normalizedOrigin,
      boundary,
      content: sanitized,
    },
    truncated: false,
    byteLength: utf8ByteLength(sanitized),
  };
}
