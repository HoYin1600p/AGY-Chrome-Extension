import { PolicyError, makeProtocolError } from "./min-policy.js";

/**
 * Validates an optional boolean command parameter (`undefined` and `null` are
 * treated as omitted; any other non-boolean value fails closed with
 * `INVALID_PARAMS`).
 */
export function validateOptionalBoolean(value: unknown, fieldName: string): void {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value !== "boolean") {
    throw new PolicyError(
      makeProtocolError("INVALID_PARAMS", `${fieldName} must be a boolean.`, "not_started", false),
    );
  }
}

/**
 * Normalizes an optional `includeSnapshot` field so only literal `true` enables
 * inline post-action snapshot capture.
 */
export function normalizeIncludeSnapshot(value: unknown): boolean {
  return value === true;
}
