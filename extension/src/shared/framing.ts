import {
  DEFAULT_COMMAND_DEADLINE_MS,
  DEFAULT_MAX_CONCURRENT_SCREENSHOTS,
  DEFAULT_MCP_OUTPUT_BUDGET_BYTES,
  MAX_EXT_TO_NATIVE_BYTES,
  MAX_GLOBAL_QUEUED_BYTES,
  MAX_IPC_FRAME_BYTES,
  MAX_NATIVE_TO_EXT_BYTES,
  MAX_QUEUED_BYTES_PER_CLIENT,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
} from "./generated/limits.js";

export {
  DEFAULT_COMMAND_DEADLINE_MS,
  DEFAULT_MAX_CONCURRENT_SCREENSHOTS,
  DEFAULT_MCP_OUTPUT_BUDGET_BYTES,
  MAX_EXT_TO_NATIVE_BYTES,
  MAX_GLOBAL_QUEUED_BYTES,
  MAX_IPC_FRAME_BYTES,
  MAX_NATIVE_TO_EXT_BYTES,
  MAX_QUEUED_BYTES_PER_CLIENT,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
};

export const FRAME_HEADER_BYTES = 4;
const MAX_UINT32 = 0xffff_ffff;

export type FramingErrorCode =
  | "EMPTY_FRAME"
  | "INVALID_LIMIT"
  | "PAYLOAD_TOO_LARGE"
  | "TRUNCATED_FRAME"
  | "TRAILING_BYTES"
  | "INVALID_UTF8"
  | "INVALID_JSON";

export class FramingError extends Error {
  public readonly code: FramingErrorCode;
  public readonly byteLength?: number;
  public readonly maxBytes?: number;

  constructor(
    code: FramingErrorCode,
    message: string,
    opts?: { byteLength?: number; maxBytes?: number; cause?: unknown },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "FramingError";
    this.code = code;
    this.byteLength = opts?.byteLength;
    this.maxBytes = opts?.maxBytes;
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function assertValidMaxBytes(maxBytes: number): void {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_UINT32) {
    throw new FramingError(
      "INVALID_LIMIT",
      `maxBytes must be an integer in 1..=${MAX_UINT32} (got ${maxBytes}).`,
      { maxBytes },
    );
  }
}

function hasUtf8Bom(payload: Uint8Array): boolean {
  return (
    payload.byteLength >= 3 &&
    payload[0] === 0xef &&
    payload[1] === 0xbb &&
    payload[2] === 0xbf
  );
}

export function measureUtf8Bytes(input: string): number {
  return textEncoder.encode(input).byteLength;
}

export function assertNativeToExtSize(byteLength: number): void {
  if (!Number.isInteger(byteLength) || byteLength <= 0) {
    throw new FramingError(
      "EMPTY_FRAME",
      `Native-to-extension frame must be a positive integer byte length (got ${byteLength}).`,
      { byteLength, maxBytes: MAX_NATIVE_TO_EXT_BYTES },
    );
  }
  if (byteLength > MAX_NATIVE_TO_EXT_BYTES) {
    throw new FramingError(
      "PAYLOAD_TOO_LARGE",
      `Native-to-extension frame (${byteLength} bytes) exceeds limit (${MAX_NATIVE_TO_EXT_BYTES} bytes).`,
      { byteLength, maxBytes: MAX_NATIVE_TO_EXT_BYTES },
    );
  }
}

export function assertExtToNativeSize(byteLength: number): void {
  if (!Number.isInteger(byteLength) || byteLength <= 0) {
    throw new FramingError(
      "EMPTY_FRAME",
      `Extension-to-native frame must be a positive integer byte length (got ${byteLength}).`,
      { byteLength, maxBytes: MAX_EXT_TO_NATIVE_BYTES },
    );
  }
  if (byteLength > MAX_EXT_TO_NATIVE_BYTES) {
    throw new FramingError(
      "PAYLOAD_TOO_LARGE",
      `Extension-to-native frame (${byteLength} bytes) exceeds limit (${MAX_EXT_TO_NATIVE_BYTES} bytes).`,
      { byteLength, maxBytes: MAX_EXT_TO_NATIVE_BYTES },
    );
  }
}

export function encodeLengthPrefixed(
  value: unknown,
  maxBytes: number = MAX_EXT_TO_NATIVE_BYTES,
): Uint8Array {
  assertValidMaxBytes(maxBytes);

  const json = JSON.stringify(value);
  if (json === undefined) {
    throw new FramingError("INVALID_JSON", "Value cannot be serialized to JSON.");
  }
  const payload = textEncoder.encode(json);
  if (payload.byteLength === 0) {
    throw new FramingError("EMPTY_FRAME", "Serialized frame payload is empty.", {
      byteLength: 0,
      maxBytes,
    });
  }
  if (payload.byteLength > maxBytes) {
    throw new FramingError(
      "PAYLOAD_TOO_LARGE",
      `Encoded frame (${payload.byteLength} bytes) exceeds limit (${maxBytes} bytes).`,
      { byteLength: payload.byteLength, maxBytes },
    );
  }

  const frame = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(0, payload.byteLength, true);
  frame.set(payload, FRAME_HEADER_BYTES);
  return frame;
}

/**
 * Decodes a single complete length-prefixed UTF-8 JSON frame.
 *
 * Unlike Rust's streaming `read_frame` / `read_frame_async` helpers (which
 * return `Ok(None)` on clean EOF at a frame boundary), this single-frame
 * decoder expects a complete frame buffer and throws `TRUNCATED_FRAME` on an
 * empty buffer (`byteLength === 0`).
 *
 * Rejects UTF-8 BOM (`0xEF 0xBB 0xBF` / leading `\uFEFF`) for strict parity
 * with Rust `serde_json`.
 */
export function decodeLengthPrefixed(
  bytes: Uint8Array,
  maxBytes: number = MAX_NATIVE_TO_EXT_BYTES,
): unknown {
  assertValidMaxBytes(maxBytes);

  if (bytes.byteLength < FRAME_HEADER_BYTES) {
    throw new FramingError(
      "TRUNCATED_FRAME",
      `Frame header truncated: expected ${FRAME_HEADER_BYTES} bytes, got ${bytes.byteLength}.`,
      { byteLength: bytes.byteLength, maxBytes },
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(0, true);

  // Validate declared length before slicing or decoding payload.
  if (length === 0) {
    throw new FramingError("EMPTY_FRAME", "Frame declares zero payload length.", {
      byteLength: 0,
      maxBytes,
    });
  }
  if (length > maxBytes) {
    throw new FramingError(
      "PAYLOAD_TOO_LARGE",
      `Frame declares ${length} bytes, exceeding limit (${maxBytes} bytes).`,
      { byteLength: length, maxBytes },
    );
  }

  const available = bytes.byteLength - FRAME_HEADER_BYTES;
  if (available < length) {
    throw new FramingError(
      "TRUNCATED_FRAME",
      `Frame payload truncated: declared ${length} bytes, available ${available}.`,
      { byteLength: available, maxBytes },
    );
  }
  if (available > length) {
    throw new FramingError(
      "TRAILING_BYTES",
      `Frame contains ${available - length} trailing byte(s) after declared payload.`,
      { byteLength: available, maxBytes },
    );
  }

  const payload = bytes.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + length);
  if (hasUtf8Bom(payload)) {
    throw new FramingError("INVALID_JSON", "UTF-8 BOM is not permitted in JSON frames.", {
      byteLength: length,
      maxBytes,
    });
  }

  let text: string;
  try {
    text = textDecoder.decode(payload);
  } catch (err) {
    throw new FramingError("INVALID_UTF8", "Frame payload is not valid UTF-8.", {
      byteLength: length,
      maxBytes,
      cause: err,
    });
  }

  if (text.startsWith("\uFEFF")) {
    throw new FramingError("INVALID_JSON", "UTF-8 BOM is not permitted in JSON frames.", {
      byteLength: length,
      maxBytes,
    });
  }

  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new FramingError("INVALID_JSON", "Frame payload is not valid JSON.", {
      byteLength: length,
      maxBytes,
      cause: err,
    });
  }
}
