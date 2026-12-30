import { MAX_SAFE_INT, MAX_TAB_METADATA_LEN } from "./generated/limits.js";
import type {
  ApprovalPendingDetails,
  ErrorCode,
  ProtocolError,
} from "./generated/protocol.js";

export { MAX_SAFE_INT, MAX_TAB_METADATA_LEN };
export type { ApprovalPendingDetails };

const TOKEN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export interface TruncatedMetadata {
  value: string;
  truncated: boolean;
}

/**
 * Replaces unpaired UTF-16 surrogates with U+FFFD so outgoing JSON strings
 * always decode cleanly as UTF-8 in Rust `serde_json`.
 */
export function sanitizeOutgoingString(input: string): string {
  const maybeWellFormed = (
    input as string & { toWellFormed?: () => string }
  ).toWellFormed;
  if (typeof maybeWellFormed === "function") {
    return maybeWellFormed.call(input);
  }
  let out = "";
  let pos = 0;
  const len = input.length;
  while (pos < len) {
    const code = input.charCodeAt(pos);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = pos + 1 < len ? input.charCodeAt(pos + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input.slice(pos, pos + 2);
        pos += 2;
      } else {
        out += "\uFFFD";
        pos += 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\uFFFD";
      pos += 1;
    } else {
      out += input[pos]!;
      pos += 1;
    }
  }
  return out;
}

/**
 * Truncates metadata strictly by Unicode code points (never splitting a
 * UTF-16 surrogate pair) and replaces any unpaired surrogate with U+FFFD.
 */
export function truncateMetadata(
  input: string,
  maxCodePoints: number = MAX_TAB_METADATA_LEN,
): TruncatedMetadata {
  if (!Number.isInteger(maxCodePoints) || maxCodePoints < 0) {
    throw new RangeError(
      `maxCodePoints must be a non-negative integer (got ${maxCodePoints}).`,
    );
  }

  let out = "";
  let codePoints = 0;
  let pos = 0;
  const len = input.length;

  while (pos < len) {
    if (codePoints >= maxCodePoints) {
      return { value: out, truncated: true };
    }

    const code = input.charCodeAt(pos);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = pos + 1 < len ? input.charCodeAt(pos + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input.slice(pos, pos + 2);
        pos += 2;
      } else {
        // Replace unpaired high surrogate with replacement character.
        out += "\uFFFD";
        pos += 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Replace unpaired low surrogate with replacement character.
      out += "\uFFFD";
      pos += 1;
    } else {
      out += input[pos]!;
      pos += 1;
    }
    codePoints += 1;
  }

  return { value: out, truncated: false };
}

export function isApprovalPendingError(
  error: ProtocolError,
): error is ProtocolError & {
  code: Extract<ErrorCode, "APPROVAL_PENDING">;
  details: ApprovalPendingDetails;
} {
  if (error.code !== "APPROVAL_PENDING") return false;
  const details = error.details;
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return false;
  }

  const record = details as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 3) return false;
  if (
    !("approvalId" in record) ||
    !("operationId" in record) ||
    !("expiresAtMs" in record)
  ) {
    return false;
  }

  return (
    typeof record.approvalId === "string" &&
    TOKEN_ID_PATTERN.test(record.approvalId) &&
    typeof record.operationId === "string" &&
    TOKEN_ID_PATTERN.test(record.operationId) &&
    typeof record.expiresAtMs === "number" &&
    Number.isSafeInteger(record.expiresAtMs) &&
    record.expiresAtMs >= 0 &&
    record.expiresAtMs <= MAX_SAFE_INT
  );
}
