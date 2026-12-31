import type {
  ApprovalStatus,
  DownloadState,
  WaitInput,
} from "../shared/generated/protocol.js";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  ELEMENT_REF_PATTERN,
  MAX_TYPING_TEXT_BYTES,
  MAX_WAIT_TIMEOUT_MS,
  MIN_WAIT_TIMEOUT_MS,
  SAFE_TOKEN_ID_PATTERN,
  byteLength,
  invalidParams,
} from "./action-dispatch-types.js";
import { validateCanonicalU64 } from "./action-dispatch-validate.js";
import { validateOptionalBoolean } from "./post-action-snapshot-validate.js";

const VALID_LOAD_STATES = new Set(["commit", "dom_content_loaded", "load", "network_idle"]);
const VALID_ELEMENT_WAIT_STATES = new Set(["visible", "hidden", "attached", "detached", "enabled"]);
const VALID_DOWNLOAD_STATES = new Set<DownloadState>(["in_progress", "complete", "interrupted"]);
const VALID_APPROVAL_STATUSES = new Set<ApprovalStatus>([
  "pending",
  "approved",
  "rejected",
  "consumed",
  "expired",
  "invalidated",
]);

export function validateWaitInput(params: WaitInput): number {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  const timeoutMs = params.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MIN_WAIT_TIMEOUT_MS ||
    timeoutMs > MAX_WAIT_TIMEOUT_MS
  ) {
    throw invalidParams(
      `timeoutMs must be an integer between ${MIN_WAIT_TIMEOUT_MS} and ${MAX_WAIT_TIMEOUT_MS}.`,
    );
  }
  const condition = params.condition;
  if (!condition || typeof condition !== "object") {
    throw invalidParams("condition is required.");
  }
  switch (condition.kind) {
    case "download":
      if (!VALID_DOWNLOAD_STATES.has(condition.state)) {
        throw invalidParams(`Invalid wait download state "${String(condition.state)}".`);
      }
      if (
        condition.filenameContains !== undefined &&
        condition.filenameContains !== null
      ) {
        if (typeof condition.filenameContains !== "string") {
          throw invalidParams(
            'Wait condition "download" field "filenameContains" must be a string.',
          );
        }
        if (byteLength(condition.filenameContains) > MAX_TYPING_TEXT_BYTES) {
          throw invalidParams(
            `condition.filenameContains exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`,
          );
        }
      }
      break;
    case "approval":
      if (
        typeof condition.approvalId !== "string" ||
        !SAFE_TOKEN_ID_PATTERN.test(condition.approvalId)
      ) {
        throw invalidParams(
          'Wait condition "approval" requires a valid "approvalId".',
        );
      }
      if (condition.targetStatus !== undefined && condition.targetStatus !== null) {
        if (!VALID_APPROVAL_STATUSES.has(condition.targetStatus)) {
          throw invalidParams(
            `Invalid wait approval targetStatus "${String(condition.targetStatus)}".`,
          );
        }
      }
      break;
    case "dialog":
      if (typeof condition.active !== "boolean") {
        throw invalidParams('Wait condition "dialog" requires a boolean "active" field.');
      }
      break;
    case "url":
      if (typeof condition.pattern !== "string" || condition.pattern.length === 0) {
        throw invalidParams('Wait condition "url" requires a non-empty "pattern".');
      }
      if (byteLength(condition.pattern) > MAX_TYPING_TEXT_BYTES) {
        throw invalidParams(
          `condition.pattern exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`,
        );
      }
      break;
    case "load_state":
      if (!VALID_LOAD_STATES.has(condition.state)) {
        throw invalidParams(`Invalid wait load_state "${String(condition.state)}".`);
      }
      break;
    case "text":
      if (typeof condition.text !== "string" || condition.text.length === 0) {
        throw invalidParams('Wait condition "text" requires a non-empty "text".');
      }
      if (byteLength(condition.text) > MAX_TYPING_TEXT_BYTES) {
        throw invalidParams(
          `condition.text exceeds maximum size of ${MAX_TYPING_TEXT_BYTES} UTF-8 bytes.`,
        );
      }
      if (typeof condition.present !== "boolean") {
        throw invalidParams('Wait condition "text" requires a boolean "present" field.');
      }
      break;
    case "ref_state":
      if (typeof condition.ref !== "string" || !ELEMENT_REF_PATTERN.test(condition.ref)) {
        throw invalidParams('condition.ref must match @e<N> (N >= 1).');
      }
      if (!VALID_ELEMENT_WAIT_STATES.has(condition.state)) {
        throw invalidParams(`Invalid element wait state "${String(condition.state)}".`);
      }
      validateCanonicalU64(
        condition.expectedAttachmentGeneration,
        "condition.expectedAttachmentGeneration",
      );
      break;
    default:
      throw invalidParams(
        `Unsupported wait condition kind "${String((condition as { kind?: unknown }).kind)}".`,
      );
  }
  return timeoutMs;
}
