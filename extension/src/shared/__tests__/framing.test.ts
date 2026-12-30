import { describe, expect, it } from "vitest";
import {
  DEFAULT_COMMAND_DEADLINE_MS,
  DEFAULT_MAX_CONCURRENT_SCREENSHOTS,
  DEFAULT_MCP_OUTPUT_BUDGET_BYTES,
  FRAME_HEADER_BYTES,
  FramingError,
  MAX_EXT_TO_NATIVE_BYTES,
  MAX_GLOBAL_QUEUED_BYTES,
  MAX_IPC_FRAME_BYTES,
  MAX_NATIVE_TO_EXT_BYTES,
  MAX_QUEUED_BYTES_PER_CLIENT,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  assertExtToNativeSize,
  assertNativeToExtSize,
  decodeLengthPrefixed,
  encodeLengthPrefixed,
  measureUtf8Bytes,
} from "../framing.js";

describe("framing constants", () => {
  it("matches all 10 frozen protocol limits from Rust", () => {
    expect(PROTOCOL_VERSION_MIN).toBe(1);
    expect(PROTOCOL_VERSION_MAX).toBe(1);
    expect(MAX_NATIVE_TO_EXT_BYTES).toBe(512 * 1024);
    expect(MAX_EXT_TO_NATIVE_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_IPC_FRAME_BYTES).toBe(32 * 1024 * 1024);
    expect(DEFAULT_MCP_OUTPUT_BUDGET_BYTES).toBe(8 * 1024 * 1024);
    expect(DEFAULT_MAX_CONCURRENT_SCREENSHOTS).toBe(2);
    expect(MAX_QUEUED_BYTES_PER_CLIENT).toBe(32 * 1024 * 1024);
    expect(MAX_GLOBAL_QUEUED_BYTES).toBe(96 * 1024 * 1024);
    expect(DEFAULT_COMMAND_DEADLINE_MS).toBe(30_000);
  });
});

describe("measureUtf8Bytes", () => {
  it("counts ASCII and multi-byte UTF-8 accurately", () => {
    expect(measureUtf8Bytes("")).toBe(0);
    expect(measureUtf8Bytes("hello")).toBe(5);
    expect(measureUtf8Bytes("é")).toBe(2);
    expect(measureUtf8Bytes("中")).toBe(3);
    expect(measureUtf8Bytes("🚀")).toBe(4);
  });
});

describe("size assertions", () => {
  it("accepts exact boundaries and rejects invalid sizes", () => {
    expect(() => assertNativeToExtSize(1)).not.toThrow();
    expect(() => assertNativeToExtSize(MAX_NATIVE_TO_EXT_BYTES)).not.toThrow();
    expect(() => assertNativeToExtSize(0)).toThrowError(FramingError);
    expect(() => assertNativeToExtSize(-1)).toThrowError(FramingError);
    expect(() => assertNativeToExtSize(MAX_NATIVE_TO_EXT_BYTES + 1)).toThrowError(
      FramingError,
    );

    expect(() => assertExtToNativeSize(1)).not.toThrow();
    expect(() => assertExtToNativeSize(MAX_EXT_TO_NATIVE_BYTES)).not.toThrow();
    expect(() => assertExtToNativeSize(0)).toThrowError(FramingError);
    expect(() => assertExtToNativeSize(MAX_EXT_TO_NATIVE_BYTES + 1)).toThrowError(
      FramingError,
    );
  });
});

describe("encodeLengthPrefixed / decodeLengthPrefixed", () => {
  it("round-trips JSON messages with 4-byte LE prefix", () => {
    const message = { v: 1, kind: "ping", text: "café 🚀" };
    const frame = encodeLengthPrefixed(message, MAX_NATIVE_TO_EXT_BYTES);

    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const declared = view.getUint32(0, true);
    expect(declared).toBe(frame.byteLength - FRAME_HEADER_BYTES);

    const decoded = decodeLengthPrefixed(frame, MAX_NATIVE_TO_EXT_BYTES);
    expect(decoded).toEqual(message);
  });

  it("rejects invalid maxBytes bounds", () => {
    const frame = encodeLengthPrefixed({ ok: true });
    for (const bad of [0, -1, 1.5, Number.NaN, 0x1_0000_0000]) {
      expect(() => encodeLengthPrefixed({ ok: true }, bad)).toThrowError(
        expect.objectContaining({ code: "INVALID_LIMIT" }),
      );
      expect(() => decodeLengthPrefixed(frame, bad)).toThrowError(
        expect.objectContaining({ code: "INVALID_LIMIT" }),
      );
    }
  });

  it("rejects zero-length declared frame", () => {
    const bytes = new Uint8Array([0, 0, 0, 0]);
    expect(() => decodeLengthPrefixed(bytes)).toThrowError(
      expect.objectContaining({ code: "EMPTY_FRAME" }),
    );
  });

  it("rejects oversized declared frame before decoding payload", () => {
    const headerOnly = new Uint8Array(4);
    new DataView(headerOnly.buffer).setUint32(0, MAX_NATIVE_TO_EXT_BYTES + 1, true);
    expect(() => decodeLengthPrefixed(headerOnly, MAX_NATIVE_TO_EXT_BYTES)).toThrowError(
      expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
    );
  });

  it("rejects empty buffer and truncated header/payload", () => {
    expect(() => decodeLengthPrefixed(new Uint8Array(0))).toThrowError(
      expect.objectContaining({ code: "TRUNCATED_FRAME" }),
    );
    expect(() => decodeLengthPrefixed(new Uint8Array([1, 2, 3]))).toThrowError(
      expect.objectContaining({ code: "TRUNCATED_FRAME" }),
    );

    const partial = new Uint8Array([10, 0, 0, 0, 0x7b, 0x7d]);
    expect(() => decodeLengthPrefixed(partial)).toThrowError(
      expect.objectContaining({ code: "TRUNCATED_FRAME" }),
    );
  });

  it("rejects trailing bytes", () => {
    const frame = encodeLengthPrefixed({ ok: true });
    const withExtra = new Uint8Array(frame.byteLength + 1);
    withExtra.set(frame, 0);
    withExtra[frame.byteLength] = 0x20;
    expect(() => decodeLengthPrefixed(withExtra)).toThrowError(
      expect.objectContaining({ code: "TRAILING_BYTES" }),
    );
  });

  it("rejects UTF-8 BOM for strict parity with Rust serde_json", () => {
    const body = new TextEncoder().encode('{"ok":true}');
    const payload = new Uint8Array(3 + body.byteLength);
    payload.set([0xef, 0xbb, 0xbf], 0);
    payload.set(body, 3);
    const frame = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
    new DataView(frame.buffer).setUint32(0, payload.byteLength, true);
    frame.set(payload, FRAME_HEADER_BYTES);

    expect(() => decodeLengthPrefixed(frame)).toThrowError(
      expect.objectContaining({ code: "INVALID_JSON" }),
    );
  });

  it("rejects invalid UTF-8", () => {
    const invalid = new Uint8Array([2, 0, 0, 0, 0xff, 0xfe]);
    expect(() => decodeLengthPrefixed(invalid)).toThrowError(
      expect.objectContaining({ code: "INVALID_UTF8" }),
    );
  });

  it("rejects invalid JSON", () => {
    const badJson = new Uint8Array([3, 0, 0, 0, 0x7b, 0x61, 0x7d]); // "{a}"
    expect(() => decodeLengthPrefixed(badJson)).toThrowError(
      expect.objectContaining({ code: "INVALID_JSON" }),
    );
  });

  it("rejects encoding values over maxBytes", () => {
    expect(() => encodeLengthPrefixed({ data: "x".repeat(64) }, 32)).toThrowError(
      expect.objectContaining({ code: "PAYLOAD_TOO_LARGE" }),
    );
  });

  it("supports exact boundary payload size", () => {
    // '{"a":"' + payload + '"}' is 8 bytes overhead
    const maxBytes = 64;
    const msg = { a: "x".repeat(maxBytes - 8) };
    const encoded = encodeLengthPrefixed(msg, maxBytes);
    expect(encoded.byteLength).toBe(FRAME_HEADER_BYTES + maxBytes);
    expect(decodeLengthPrefixed(encoded, maxBytes)).toEqual(msg);
  });
});
