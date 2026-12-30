import type {
  ApprovalId,
  ApprovalStatus,
  ApprovalSummary,
  OperationId,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";
import { APPROVAL_SUMMARY_MAX_CHARS } from "./m4-constants.js";
import type {
  ApprovalBindingTuple,
  ApprovalHumanDetails,
  CreateApprovalGrantInput,
  RedactorPort,
  ResolvedTargetBinding,
} from "./m4-ports.js";
import {
  SENSITIVE_VALUE_MASK,
  type StoredApprovalRecord,
} from "./approval-store-types.js";

export function defaultRandomHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function truncateChars(input: string, maxChars: number): string {
  const sanitized = sanitizeOutgoingString(input);
  const codePoints = Array.from(sanitized);
  if (codePoints.length <= maxChars) return sanitized;
  return codePoints.slice(0, maxChars).join("");
}

export function cloneSummary(summary: ApprovalSummary): ApprovalSummary {
  return { ...summary };
}

export function cloneHumanDetails(details: ApprovalHumanDetails): ApprovalHumanDetails {
  return {
    ...details,
    targetOrigins: [...details.targetOrigins],
    ...(details.maskedFields ? { maskedFields: { ...details.maskedFields } } : {}),
    ...(details.fileNames ? { fileNames: [...details.fileNames] } : {}),
  };
}

function cloneTargetBinding(target: ResolvedTargetBinding): ResolvedTargetBinding {
  return {
    ...target,
    ancestorFrameDeps: target.ancestorFrameDeps.map((dep) => ({ ...dep })),
  };
}

export function cloneBinding(binding: ApprovalBindingTuple): ApprovalBindingTuple {
  return {
    ...binding,
    origins: [...binding.origins],
    resolvedTargets: binding.resolvedTargets.map(cloneTargetBinding),
  };
}

export function isHiddenRecord(record: StoredApprovalRecord): boolean {
  return record.unpublished === true || record.publishPending === true;
}

export function isValidAuthorityEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function cloneRecord(record: StoredApprovalRecord): StoredApprovalRecord {
  const copy: StoredApprovalRecord = {
    ...record,
    binding: cloneBinding(record.binding),
    humanDetails: cloneHumanDetails(record.humanDetails),
    summary: cloneSummary(record.summary),
  };
  if (copy.publishPending === true) {
    copy.publishPending = true;
  } else if (copy.publishPending !== undefined) {
    delete copy.publishPending;
  }
  if (copy.createdAuthorityEpoch !== undefined && !isValidAuthorityEpoch(copy.createdAuthorityEpoch)) {
    delete copy.createdAuthorityEpoch;
  }
  return copy;
}

export function isTerminalStatus(status: ApprovalStatus): boolean {
  return (
    status === "rejected" ||
    status === "consumed" ||
    status === "expired" ||
    status === "invalidated"
  );
}

export function isActiveStatus(status: ApprovalStatus): boolean {
  return status === "pending" || status === "approved";
}

export function isSupersededByLiveAuthorityEpoch(
  record: StoredApprovalRecord,
  getCurrentAuthorityEpoch?: () => number,
): boolean {
  if (!getCurrentAuthorityEpoch) return false;
  if (record.createdAuthorityEpoch === undefined) return false;
  const currentEpoch = getCurrentAuthorityEpoch();
  return isValidAuthorityEpoch(currentEpoch) && record.createdAuthorityEpoch < currentEpoch;
}

export function buildMaskedHumanDetails(
  input: CreateApprovalGrantInput["humanDetails"],
  approvalId: ApprovalId,
  operationId: OperationId,
  expiresAtMs: number,
  redactor: RedactorPort,
): ApprovalHumanDetails {
  let maskedFields: Record<string, string> | undefined;
  if (input.maskedFields) {
    maskedFields = {};
    for (const [key, value] of Object.entries(input.maskedFields)) {
      maskedFields[key] =
        input.sensitiveField === true ? SENSITIVE_VALUE_MASK : redactor.redactText(value);
    }
  }

  const origin = input.origin === "opaque" ? "opaque" : redactor.redactUrl(input.origin);
  return {
    ...input,
    approvalId,
    operationId,
    expiresAtMs,
    origin,
    targetOrigins: input.targetOrigins.map((o) => (o === "opaque" ? "opaque" : redactor.redactUrl(o))),
    summary: truncateChars(redactor.redactText(input.summary), APPROVAL_SUMMARY_MAX_CHARS),
    actionDescription: redactor.redactText(input.actionDescription),
    ...(maskedFields ? { maskedFields } : {}),
    ...(input.fileNames ? { fileNames: [...input.fileNames] } : {}),
    ...(input.expressionPreview !== undefined
      ? { expressionPreview: redactor.redactText(input.expressionPreview) }
      : {}),
    ...(input.handoffReason !== undefined
      ? { handoffReason: redactor.redactText(input.handoffReason) }
      : {}),
    ...(input.handoffPrompt !== undefined
      ? { handoffPrompt: redactor.redactText(input.handoffPrompt) }
      : {}),
  };
}

export function isValidStoredRecord(value: unknown): value is StoredApprovalRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r.approvalId === "string" &&
    typeof r.operationId === "string" &&
    typeof r.status === "string" &&
    typeof r.createdAtMs === "number" &&
    typeof r.expiresAtMs === "number" &&
    typeof r.updatedAtMs === "number" &&
    typeof r.binding === "object" &&
    r.binding !== null &&
    typeof r.humanDetails === "object" &&
    r.humanDetails !== null &&
    typeof r.summary === "object" &&
    r.summary !== null
  );
}
