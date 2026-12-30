import { describe, expect, it } from "vitest";
import type { ProtocolError } from "../generated/protocol.js";
import {
  MAX_SAFE_INT,
  MAX_TAB_METADATA_LEN,
  isApprovalPendingError,
  sanitizeOutgoingString,
  truncateMetadata,
} from "../metadata.js";

describe("truncateMetadata", () => {
  it("preserves strings at or below the code-point limit", () => {
    expect(truncateMetadata("hello", 5)).toEqual({ value: "hello", truncated: false });
    const exactEmoji = "🚀".repeat(MAX_TAB_METADATA_LEN);
    const res = truncateMetadata(exactEmoji);
    expect(res.truncated).toBe(false);
    expect(res.value).toBe(exactEmoji);
  });

  it("truncates by Unicode code points without splitting surrogate pairs", () => {
    const input = "a🚀b🎯c";
    expect(truncateMetadata(input, 2)).toEqual({ value: "a🚀", truncated: true });
    expect(truncateMetadata(input, 3)).toEqual({ value: "a🚀b", truncated: true });
    expect(truncateMetadata(input, 4)).toEqual({ value: "a🚀b🎯", truncated: true });
    expect(truncateMetadata(input, 5)).toEqual({ value: input, truncated: false });
  });

  it("replaces unpaired UTF-16 surrogates with U+FFFD", () => {
    expect(truncateMetadata("x\uD800y", 10)).toEqual({
      value: "x\uFFFDy",
      truncated: false,
    });
    expect(truncateMetadata("\uDC00z", 10)).toEqual({
      value: "\uFFFDz",
      truncated: false,
    });
    expect(truncateMetadata("a\uD83D", 10)).toEqual({
      value: "a\uFFFD",
      truncated: false,
    });
  });

  it("handles zero limit and rejects invalid limits", () => {
    expect(truncateMetadata("", 0)).toEqual({ value: "", truncated: false });
    expect(truncateMetadata("a", 0)).toEqual({ value: "", truncated: true });
    expect(() => truncateMetadata("a", -1)).toThrow(RangeError);
    expect(() => truncateMetadata("a", 1.5)).toThrow(RangeError);
  });
});

describe("isApprovalPendingError", () => {
  it("accepts valid APPROVAL_PENDING object details", () => {
    const err: ProtocolError = {
      code: "APPROVAL_PENDING",
      message: "Approval required",
      retryable: false,
      outcome: "not_started",
      details: {
        approvalId: "appr_1",
        operationId: "op_1",
        expiresAtMs: MAX_SAFE_INT,
      },
    };
    expect(isApprovalPendingError(err)).toBe(true);
  });

  it("rejects non-APPROVAL_PENDING codes, arrays, missing keys, extra keys, and overflow", () => {
    const base: Omit<ProtocolError, "details"> = {
      code: "APPROVAL_PENDING",
      message: "Approval required",
      retryable: false,
      outcome: "not_started",
    };

    expect(
      isApprovalPendingError({ ...base, code: "TAB_NOT_FOUND", details: { approvalId: "a", operationId: "o", expiresAtMs: 1 } }),
    ).toBe(false);
    expect(isApprovalPendingError({ ...base, details: ["appr_1", "op_1", 123] })).toBe(false);
    expect(isApprovalPendingError({ ...base, details: null })).toBe(false);
    expect(isApprovalPendingError({ ...base, details: { approvalId: "a", operationId: "o" } })).toBe(false);
    expect(
      isApprovalPendingError({
        ...base,
        details: { approvalId: "a", operationId: "o", expiresAtMs: 123, extra: true },
      }),
    ).toBe(false);
    expect(
      isApprovalPendingError({
        ...base,
        details: { approvalId: "a", operationId: "o", expiresAtMs: MAX_SAFE_INT + 1 },
      }),
    ).toBe(false);
    // Strict token regex parity with Rust IDs:
    expect(
      isApprovalPendingError({
        ...base,
        details: { approvalId: "!", operationId: "o", expiresAtMs: 1 },
      }),
    ).toBe(false);
    expect(
      isApprovalPendingError({
        ...base,
        details: { approvalId: "a b", operationId: "o", expiresAtMs: 1 },
      }),
    ).toBe(false);
    expect(
      isApprovalPendingError({
        ...base,
        details: { approvalId: "a".repeat(129), operationId: "o", expiresAtMs: 1 },
      }),
    ).toBe(false);
  });
});

describe("sanitizeOutgoingString", () => {
  it("replaces unpaired surrogates without altering valid emoji", () => {
    expect(sanitizeOutgoingString("ok 🚀")).toBe("ok 🚀");
    expect(sanitizeOutgoingString("a\uD800b\uDC00c")).toBe("a\uFFFDb\uFFFDc");
  });
});
