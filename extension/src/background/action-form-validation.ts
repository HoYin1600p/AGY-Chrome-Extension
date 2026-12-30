import type { DialogInfo, FormFieldEntry } from "../shared/generated/protocol.js";
import {
  type ActionDispatchDeps,
  assertExplicitAriaLabelMatches,
  assertRecipientMatchesApprovalBinding,
} from "./action-dispatch.js";
import type {
  FormControlInspection,
  OperationContext,
  SelectOptionInfo,
  ValidatedRecipient,
} from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";

const TEXT_EDITABLE_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
  "date",
  "datetime-local",
  "month",
  "time",
  "week",
]);

export interface InspectedFieldPlan {
  readonly index: number;
  readonly entry: FormFieldEntry;
  readonly labelOwnerBackendNodeId?: number;
  readonly labelBaselineCaptured?: boolean;
  readonly initialExplicitAriaLabel?: string;
}

export function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

export function frameTarget(
  tabId: number,
  recipient: ValidatedRecipient,
): chrome.debugger.DebuggerSession {
  return recipient.sessionId ? { tabId, sessionId: recipient.sessionId } : { tabId };
}

export function isTextEditableControl(control: FormControlInspection): boolean {
  const tag = control.tagName.toLowerCase();
  const inputType = control.inputType.toLowerCase();
  if (tag === "textarea") return true;
  if (tag === "input") return TEXT_EDITABLE_INPUT_TYPES.has(inputType);
  if (tag === "select" || tag === "button") return false;
  return control.contentEditable === true;
}

export function findSelectedOption(control: FormControlInspection): SelectOptionInfo | undefined {
  const idx = control.selectedIndex;
  return typeof idx === "number" && Number.isInteger(idx) && idx >= 0
    ? control.options?.find((opt) => opt.index === idx)
    : undefined;
}

export function didSelectOptionChange(
  after: FormControlInspection,
  baselineIndex: number | undefined,
  baselineOpt: SelectOptionInfo | undefined,
): boolean {
  const afterOpt = after.options?.find((opt) => opt.index === after.selectedIndex);
  return (
    after.selectedIndex !== baselineIndex ||
    afterOpt?.value !== baselineOpt?.value ||
    afterOpt?.text !== baselineOpt?.text
  );
}

export function findSelectOption(
  options: ReadonlyArray<SelectOptionInfo> | undefined,
  requestedValue: string,
  fieldIndex: number,
): SelectOptionInfo {
  if (!options || options.length === 0) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        `fields[${fieldIndex}]: select element has no options.`,
        "not_started",
        false,
      ),
    );
  }
  const byValue = options.find((opt) => opt.value === requestedValue);
  const match = byValue ?? options.find((opt) => opt.text === requestedValue);
  if (!match) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        `fields[${fieldIndex}]: requested select option was not found.`,
        "not_started",
        false,
      ),
    );
  }
  if (match.disabled || match.groupDisabled) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        `fields[${fieldIndex}]: requested select option is disabled.`,
        "not_started",
        false,
      ),
    );
  }
  return match;
}

export function validateControlForField(
  entry: FormFieldEntry,
  control: FormControlInspection,
  fieldIndex: number,
): number | undefined {
  const tag = control.tagName.toLowerCase();
  const inputType = control.inputType.toLowerCase();

  if (control.disabled) {
    throw new PolicyError(
      makeProtocolError("INVALID_PARAMS", `fields[${fieldIndex}]: control is disabled.`, "not_started", false),
    );
  }

  switch (entry.kind) {
    case "select": {
      if (tag !== "select") {
        throw new PolicyError(
          makeProtocolError("INVALID_PARAMS", `fields[${fieldIndex}]: target is not a <select> element.`, "not_started", false),
        );
      }
      if (control.multiple) {
        throw new PolicyError(
          makeProtocolError("INVALID_PARAMS", `fields[${fieldIndex}]: multi-select elements are not supported.`, "not_started", false),
        );
      }
      return findSelectOption(control.options, entry.value, fieldIndex).index;
    }
    case "checkbox":
    case "radio": {
      if (tag !== "input" || inputType !== entry.kind) {
        throw new PolicyError(
          makeProtocolError("INVALID_PARAMS", `fields[${fieldIndex}]: target is not a ${entry.kind} input.`, "not_started", false),
        );
      }
      return undefined;
    }
    case "text": {
      if (control.readOnly === true) {
        throw new PolicyError(
          makeProtocolError("INVALID_PARAMS", `fields[${fieldIndex}]: text control is read-only.`, "not_started", false),
        );
      }
      if (!isTextEditableControl(control)) {
        throw new PolicyError(
          makeProtocolError("INVALID_PARAMS", `fields[${fieldIndex}]: target is not an editable text control.`, "not_started", false),
        );
      }
      return undefined;
    }
  }
}

export function verifyPostMutationControl(
  entry: FormFieldEntry,
  after: FormControlInspection,
  fieldIndex: number,
  message: string,
): void {
  const tag = after.tagName.toLowerCase();
  const inputType = after.inputType.toLowerCase();

  switch (entry.kind) {
    case "text": {
      if (
        !isTextEditableControl(after) ||
        normalizeLineEndings(after.value) !== normalizeLineEndings(entry.value)
      ) {
        throw new PolicyError(
          makeProtocolError("CDP_COMMAND_FAILED", `fields[${fieldIndex}]: ${message}`, "unknown", false),
        );
      }
      return;
    }
    case "checkbox":
    case "radio": {
      const desiredChecked = entry.value === "true";
      if (
        tag !== "input" ||
        inputType !== entry.kind ||
        typeof after.checked !== "boolean" ||
        after.checked !== desiredChecked
      ) {
        throw new PolicyError(
          makeProtocolError("CDP_COMMAND_FAILED", `fields[${fieldIndex}]: ${message}`, "unknown", false),
        );
      }
      return;
    }
    case "select": {
      const selectedOpt = findSelectedOption(after);
      let expectedOpt: SelectOptionInfo | undefined;
      try {
        expectedOpt = findSelectOption(after.options, entry.value, fieldIndex);
      } catch {
        expectedOpt = undefined;
      }
      const matchesRequested =
        selectedOpt !== undefined &&
        !selectedOpt.disabled &&
        !selectedOpt.groupDisabled &&
        expectedOpt !== undefined &&
        selectedOpt.index === expectedOpt.index;
      if (tag !== "select" || after.multiple || !matchesRequested) {
        throw new PolicyError(
          makeProtocolError("CDP_COMMAND_FAILED", `fields[${fieldIndex}]: ${message}`, "unknown", false),
        );
      }
      return;
    }
  }
}

export function throwFieldDialogActiveError(
  fieldIndex: number,
  messageSuffix: string,
  dialog: DialogInfo | null,
): never {
  throw new PolicyError(
    makeProtocolError(
      "CDP_COMMAND_FAILED",
      `fields[${fieldIndex}]: a JavaScript dialog opened before ${messageSuffix}.`,
      "unknown",
      false,
      {
        reason: "dialog_active",
        fieldsCompleted: fieldIndex,
        ...(dialog ? { dialogGeneration: dialog.dialogGeneration } : {}),
      },
    ),
  );
}

export async function resolveLabelOwnerExplicitAriaLabel(options: {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly entry: FormFieldEntry;
  readonly recipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly approvalConsumed: boolean;
}): Promise<{ labelOwnerBackendNodeId: number; explicitAriaLabel: string | undefined }> {
  const { ctx, deps, entry, recipient, control, approvedBinding, approvalConsumed } = options;
  if (
    approvalConsumed &&
    approvedBinding &&
    !approvedBinding.sensitive &&
    entry.target.type === "ref" &&
    control.contentEditable &&
    approvedBinding.backendNodeId !== recipient.backendNodeId
  ) {
    const hostControl = await deps.actionTarget.inspectFormControl(
      ctx.tabId,
      { ...recipient, backendNodeId: approvedBinding.backendNodeId },
      ctx,
    );
    return {
      labelOwnerBackendNodeId: approvedBinding.backendNodeId,
      explicitAriaLabel: hostControl.explicitAriaLabel,
    };
  }
  return {
    labelOwnerBackendNodeId: recipient.backendNodeId,
    explicitAriaLabel: control.explicitAriaLabel,
  };
}

export function assertFieldRecipientAndControlPolicy(options: {
  readonly recipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly fieldIndex: number;
  readonly outcome: "not_started" | "unknown";
}): void {
  const { recipient, control, approvedBinding, fieldIndex, outcome } = options;
  if (!approvedBinding) return;
  assertRecipientMatchesApprovalBinding(recipient, approvedBinding, outcome, `fields[${fieldIndex}]`);
  if (control.sensitive === true && !approvedBinding.sensitive) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `fields[${fieldIndex}] became sensitive after approval inspection.`,
        outcome,
        false,
      ),
    );
  }
}

export function assertControlFocusedAndSafe(options: {
  readonly control: FormControlInspection;
  readonly allowedSensitive: boolean;
  readonly sensitiveMessage: string;
  readonly unfocusedMessage: string;
  readonly markMutatingOnSensitive?: () => void;
  readonly approvalCheck?: {
    readonly approvalConsumed: boolean;
    readonly approvedBinding: ResolvedTargetBinding | undefined;
    readonly matchesLabelOwner: boolean;
    readonly baselineExplicitAriaLabel: string | undefined;
    readonly fieldIndex: number;
    readonly stage: string;
  };
}): void {
  const { control, allowedSensitive, sensitiveMessage, unfocusedMessage, markMutatingOnSensitive, approvalCheck } =
    options;
  if (control.sensitive === true && !allowedSensitive) {
    markMutatingOnSensitive?.();
    throw new PolicyError(makeProtocolError("ACTION_DENIED_BY_POLICY", sensitiveMessage, "unknown", false));
  }
  if (control.isFocused === false) {
    throw new PolicyError(makeProtocolError("STALE_ELEMENT_REF", unfocusedMessage, "unknown", false));
  }
  if (
    approvalCheck &&
    approvalCheck.approvalConsumed &&
    approvalCheck.approvedBinding &&
    !approvalCheck.approvedBinding.sensitive &&
    approvalCheck.matchesLabelOwner
  ) {
    assertExplicitAriaLabelMatches(
      true,
      approvalCheck.baselineExplicitAriaLabel,
      control.explicitAriaLabel,
      approvalCheck.approvedBinding,
      `fields[${approvalCheck.fieldIndex}]`,
      approvalCheck.stage,
    );
  }
}

export function assertTextControlStillEditable(
  control: FormControlInspection,
  fieldIndex: number,
  stage: string,
): void {
  if (control.disabled || control.readOnly || !isTextEditableControl(control)) {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `fields[${fieldIndex}]: control is no longer editable ${stage}.`,
        "unknown",
        false,
      ),
    );
  }
}
