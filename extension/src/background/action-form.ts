import type {
  DialogInfo,
  FillFormInput,
  FormFieldEntry,
} from "../shared/generated/protocol.js";
import { summarizeFillForm } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  assertApprovalLabelUnchanged,
  assertExplicitAriaLabelMatches,
  assertRecipientIdentityAndPolicy,
  assertRecipientMatchesApprovalBinding,
  buildPostActionDelta,
  dispatchWithDialogWitness,
  inspectApprovalTarget,
  normalizeApprovalLabelForComparison,
  resolveLiveDocGen,
  runActionM4Gate,
} from "./action-dispatch.js";
import { performClearFirst } from "./action-keyboard.js";
import { performVerifiedClick } from "./action-pointer.js";
import {
  buildKeyChordSequence,
  detectPlatformIsMac,
} from "./key-definitions.js";
import type {
  FormControlInspection,
  OperationContext,
  RequesterContext,
  SelectOptionInfo,
  ValidatedRecipient,
} from "./m3-ports.js";
import { REDACTED_MASK } from "./m4-constants.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";

export interface FillFormExecutionResult {
  readonly filledCount: number;
}

interface InspectedFieldPlan {
  readonly index: number;
  readonly entry: FormFieldEntry;
  readonly labelOwnerBackendNodeId?: number;
  readonly labelBaselineCaptured?: boolean;
  readonly initialExplicitAriaLabel?: string;
}

function findSelectOption(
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

function isTextEditableControl(control: FormControlInspection): boolean {
  const tag = control.tagName.toLowerCase();
  const inputType = control.inputType.toLowerCase();
  if (tag === "textarea") return true;
  if (tag === "input") return TEXT_EDITABLE_INPUT_TYPES.has(inputType);
  if (tag === "select" || tag === "button") return false;
  return control.contentEditable === true;
}

function validateControlForField(
  entry: FormFieldEntry,
  control: FormControlInspection,
  fieldIndex: number,
): number | undefined {
  const tag = control.tagName.toLowerCase();
  const inputType = control.inputType.toLowerCase();

  if (control.disabled) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        `fields[${fieldIndex}]: control is disabled.`,
        "not_started",
        false,
      ),
    );
  }

  switch (entry.kind) {
    case "select": {
      if (tag !== "select") {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `fields[${fieldIndex}]: target is not a <select> element.`,
            "not_started",
            false,
          ),
        );
      }
      if (control.multiple) {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `fields[${fieldIndex}]: multi-select elements are not supported.`,
            "not_started",
            false,
          ),
        );
      }
      const option = findSelectOption(control.options, entry.value, fieldIndex);
      return option.index;
    }
    case "checkbox": {
      if (tag !== "input" || inputType !== "checkbox") {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `fields[${fieldIndex}]: target is not a checkbox input.`,
            "not_started",
            false,
          ),
        );
      }
      return undefined;
    }
    case "radio": {
      if (tag !== "input" || inputType !== "radio") {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `fields[${fieldIndex}]: target is not a radio input.`,
            "not_started",
            false,
          ),
        );
      }
      return undefined;
    }
    case "text": {
      if (control.readOnly === true) {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `fields[${fieldIndex}]: text control is read-only.`,
            "not_started",
            false,
          ),
        );
      }
      if (!isTextEditableControl(control)) {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `fields[${fieldIndex}]: target is not an editable text control.`,
            "not_started",
            false,
          ),
        );
      }
      return undefined;
    }
  }
}

function normalizeLineEndings(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

function verifyPostMutationControl(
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
      const selectedIndex = after.selectedIndex;
      const selectedOpt =
        typeof selectedIndex === "number" && Number.isInteger(selectedIndex) && selectedIndex >= 0
          ? after.options?.find((opt) => opt.index === selectedIndex)
          : undefined;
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

function frameTarget(tabId: number, recipient: ValidatedRecipient): chrome.debugger.DebuggerSession {
  return recipient.sessionId ? { tabId, sessionId: recipient.sessionId } : { tabId };
}

const SCRIPTED_SELECT_DECLARATION =
  'function(requestedValue, allowSensitive) {' +
  ' if (!this || !this.isConnected || typeof this.tagName !== "string" || this.tagName.toLowerCase() !== "select" || this.multiple) {' +
  ' return { ok: false, code: "CDP_COMMAND_FAILED", reason: "ineligible_select" };' +
  ' }' +
  ' var isAriaDisabled = typeof this.getAttribute === "function" && this.getAttribute("aria-disabled") === "true";' +
  ' var isMatchesDisabled = typeof this.matches === "function" && this.matches(":disabled");' +
  ' if (Boolean(this.disabled) || isAriaDisabled || isMatchesDisabled) {' +
  ' return { ok: false, code: "CDP_COMMAND_FAILED", reason: "ineligible_select" };' +
  ' }' +
  ' var rawAc = typeof this.getAttribute === "function" ? this.getAttribute("autocomplete") : this.autocomplete;' +
  ' if (rawAc == null && this.autocomplete != null) rawAc = this.autocomplete;' +
  ' var ac = String(rawAc || "").toLowerCase().trim();' +
  ' var tokens = ac ? ac.split(/\\s+/) : [];' +
  ' var isSensitive = tokens.some(function(t) {' +
  ' return t === "current-password" || t === "new-password" || t === "one-time-code" || t.indexOf("cc-") === 0;' +
  ' });' +
  ' if (!allowSensitive && isSensitive) {' +
  ' return { ok: false, code: "ACTION_DENIED_BY_POLICY", reason: "sensitive_select" };' +
  ' }' +
  ' var optText = function(o) { return String(o.text !== undefined ? o.text : (o.textContent || "")); };' +
  ' var opts = Array.from(this.options || []);' +
  ' var byValue = opts.find(function(o) { return o.value === requestedValue; });' +
  ' var match = byValue !== undefined ? byValue : opts.find(function(o) { return optText(o) === requestedValue; });' +
  ' if (!match) {' +
  ' return { ok: false, code: "CDP_COMMAND_FAILED", reason: "option_not_found" };' +
  ' }' +
  ' var parent = match.parentElement || match.parentNode;' +
  ' var groupDisabled = Boolean(parent && typeof parent.tagName === "string" && parent.tagName.toLowerCase() === "optgroup" && parent.disabled);' +
  ' if (match.disabled || groupDisabled) {' +
  ' return { ok: false, code: "CDP_COMMAND_FAILED", reason: "option_disabled" };' +
  ' }' +
  ' var matchIndex = typeof match.index === "number" ? match.index : opts.indexOf(match);' +
  ' if (this.selectedIndex === matchIndex) {' +
  ' return { ok: true, changed: false, selectedIndex: this.selectedIndex };' +
  ' }' +
  ' this.selectedIndex = matchIndex;' +
  ' this.dispatchEvent(new Event("input", { bubbles: true }));' +
  ' this.dispatchEvent(new Event("change", { bubbles: true }));' +
  ' return { ok: true, changed: true, selectedIndex: this.selectedIndex };' +
  '}';

async function applyScriptedSelect(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  requester: RequesterContext,
  recipient: ValidatedRecipient,
  requestedValue: string,
  allowSensitive: boolean,
  markDecisive: boolean,
  fieldIndex: number,
): Promise<{ dialog: DialogInfo | null; dialogOpened: boolean; changed: boolean }> {
  const target = frameTarget(ctx.tabId, recipient);
  const attGen = ctx.getAttachmentGeneration();

  const world = await ctx.scopedCdp.sendCommand<{ executionContextId: number }>(
    target,
    "Page.createIsolatedWorld",
    {
      frameId: recipient.frameId,
      worldName: "agy-form-select",
    },
    attGen,
    ctx.signal,
  );

  const resolved = await ctx.scopedCdp.sendCommand<{ object?: { objectId?: string } }>(
    target,
    "DOM.resolveNode",
    {
      backendNodeId: recipient.backendNodeId,
      executionContextId: world.executionContextId,
    },
    attGen,
    ctx.signal,
  );
  const objectId = resolved.object?.objectId;
  if (!objectId) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        "Failed to resolve select element inside isolated world.",
        "not_started",
        true,
      ),
    );
  }

  try {
    assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
    const witness = await dispatchWithDialogWitness(
      ctx,
      deps.dialogCoordinator,
      requester,
      () =>
        ctx.scopedCdp.sendCommand<{ result?: { value?: unknown }; exceptionDetails?: unknown }>(
          target,
          "Runtime.callFunctionOn",
          {
            objectId,
            functionDeclaration: SCRIPTED_SELECT_DECLARATION,
            arguments: [{ value: requestedValue }, { value: allowSensitive }],
            returnByValue: true,
          },
          attGen,
          ctx.signal,
        ),
      { markDecisive },
    );
    if (witness.dialogOpened) {
      return { dialog: witness.dialog, dialogOpened: true, changed: false };
    }
    const evalRes = witness.value;
    if (evalRes?.exceptionDetails !== undefined) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `fields[${fieldIndex}]: scripted select threw an exception.`,
          "unknown",
          false,
        ),
      );
    }
    const rawVal = evalRes?.result?.value;
    if (typeof rawVal !== "object" || rawVal === null || Array.isArray(rawVal)) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `fields[${fieldIndex}]: scripted select returned a malformed result.`,
          "unknown",
          false,
        ),
      );
    }
    const res = rawVal as {
      ok?: unknown;
      code?: unknown;
      reason?: unknown;
      changed?: unknown;
    };
    if (typeof res.ok !== "boolean") {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `fields[${fieldIndex}]: scripted select returned a malformed result.`,
          "unknown",
          false,
        ),
      );
    }
    if (res.ok === false) {
      const reason = typeof res.reason === "string" ? res.reason : "scripted_select_rejected";
      const code =
        res.code === "ACTION_DENIED_BY_POLICY"
          ? "ACTION_DENIED_BY_POLICY"
          : "CDP_COMMAND_FAILED";
      throw new PolicyError(
        makeProtocolError(
          code,
          `fields[${fieldIndex}]: scripted select rejected (${reason}).`,
          "unknown",
          false,
        ),
      );
    }
    if (typeof res.changed !== "boolean") {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `fields[${fieldIndex}]: scripted select returned a malformed result.`,
          "unknown",
          false,
        ),
      );
    }
    return { dialog: witness.dialog, dialogOpened: false, changed: res.changed };
  } finally {
    if (!deps.dialogCoordinator.hasActiveDialog(ctx.tabId) && !ctx.isTerminated()) {
      try {
        await ctx.scopedCdp.sendCommand(
          target,
          "Runtime.releaseObject",
          { objectId },
          attGen,
          ctx.signal,
        );
      } catch {
        // Best-effort remote object release.
      }
    }
  }
}

interface SelectFieldExecutionOutcome {
  readonly dialog: DialogInfo | null;
  readonly dialogOpened: boolean;
  readonly scriptedSelectFallback: boolean;
  readonly changed: boolean;
}

interface ExecuteSelectFieldParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly recipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly entry: FormFieldEntry;
  readonly index: number;
  readonly targetIndex: number;
  readonly fieldDocGen: string;
  readonly isMac: boolean;
  readonly isFinalField: boolean;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly approvalConsumed: boolean;
  readonly baselineExplicitAriaLabel: string | undefined;
}

async function executeSelectField(
  params: ExecuteSelectFieldParams,
): Promise<SelectFieldExecutionOutcome> {
  const {
    ctx,
    deps,
    helpers,
    recipient,
    control,
    entry,
    index,
    targetIndex,
    fieldDocGen,
    isMac,
    isFinalField,
    approvedBinding,
    approvalConsumed,
    baselineExplicitAriaLabel,
  } = params;
  const currentIndex = control.selectedIndex;
  const beforeSelectedOpt =
    typeof currentIndex === "number" && Number.isInteger(currentIndex) && currentIndex >= 0
      ? control.options?.find((opt) => opt.index === currentIndex)
      : undefined;
  const allowedSensitive = approvedBinding?.sensitive ?? recipient.sensitive === true;

  let dialog: DialogInfo | null = null;
  let dialogOpened = false;
  let scriptedSelectFallback = false;
  let changed = false;

  const runScriptedSelect = async (
    baselineIndex: number | undefined,
    baselineOpt: SelectOptionInfo | undefined,
  ): Promise<void> => {
    scriptedSelectFallback = true;
    const scripted = await applyScriptedSelect(
      ctx,
      deps,
      helpers.requester,
      recipient,
      entry.value,
      allowedSensitive,
      isFinalField,
      index,
    );
    dialog = scripted.dialog;
    dialogOpened = scripted.dialogOpened;
    if (dialogOpened) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `fields[${index}]: a JavaScript dialog opened before scripted select verification completed.`,
          "unknown",
          false,
          {
            reason: "dialog_active",
            fieldsCompleted: index,
            ...(dialog ? { dialogGeneration: dialog.dialogGeneration } : {}),
          },
        ),
      );
    }

    const after = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
    verifyPostMutationControl(
      entry,
      after,
      index,
      "select option verification failed after scripted selection.",
    );
    const afterSelectedOpt = after.options?.find((opt) => opt.index === after.selectedIndex);
    if (
      scripted.changed &&
      (after.selectedIndex !== baselineIndex ||
        afterSelectedOpt?.value !== baselineOpt?.value ||
        afterSelectedOpt?.text !== baselineOpt?.text)
    ) {
      changed = true;
    }
  };

  if (currentIndex !== targetIndex) {
    const stepDelta =
      currentIndex !== undefined && currentIndex >= 0 ? targetIndex - currentIndex : Number.NaN;
    const canUseTrustedArrow = !isMac && !control.multiple && Math.abs(stepDelta) === 1;

    if (canUseTrustedArrow) {
      // Focus via DOM.focus so native popup menu does not swallow keys.
      // Mark mutatingDispatched BEFORE DOM.focus so an interrupted focus handler
      // (e.g. dialog opening after mutating selection) never reports not_started/retryable.
      assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
      ctx.progress.mutatingDispatched = true;
      await ctx.scopedCdp.sendCommand(
        frameTarget(ctx.tabId, recipient),
        "DOM.focus",
        { backendNodeId: recipient.backendNodeId },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );

      const focusedSelect = await deps.actionTarget.resolveFocusedRecipient(
        ctx.tabId,
        fieldDocGen,
        {
          requireEditable: false,
          expectedRecipient: recipient,
        },
        ctx,
      );
      if (focusedSelect.sensitive === true && !allowedSensitive) {
        throw new PolicyError(
          makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            `fields[${index}] became sensitive on focus.`,
            "unknown",
            false,
          ),
        );
      }
      if (approvedBinding) {
        assertRecipientMatchesApprovalBinding(
          focusedSelect,
          approvedBinding,
          "unknown",
          `fields[${index}]`,
        );
      }

      // Single atomic snapshot before dispatching trusted arrow key (no intervening async calls).
      const postFocusSelect = await deps.actionTarget.inspectFormControl(
        ctx.tabId,
        recipient,
        ctx,
        { deferRelease: true },
      );
      if (postFocusSelect.sensitive === true && !allowedSensitive) {
        throw new PolicyError(
          makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            `fields[${index}] became an unapproved sensitive select control on focus.`,
            "unknown",
            false,
          ),
        );
      }
      if (postFocusSelect.isFocused === false) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `fields[${index}] lost focus before select input.`,
            "unknown",
            false,
          ),
        );
      }
      if (
        approvalConsumed &&
        approvedBinding &&
        !approvedBinding.sensitive &&
        focusedSelect.backendNodeId === recipient.backendNodeId
      ) {
        assertExplicitAriaLabelMatches(
          true,
          baselineExplicitAriaLabel,
          postFocusSelect.explicitAriaLabel,
          approvedBinding,
          `fields[${index}]`,
          "on focus",
        );
      }
      if (
        postFocusSelect.tagName.toLowerCase() !== "select" ||
        postFocusSelect.multiple ||
        postFocusSelect.disabled
      ) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            `fields[${index}]: select control is no longer editable after focus.`,
            "unknown",
            false,
          ),
        );
      }
      let postFocusTargetOpt: SelectOptionInfo;
      try {
        postFocusTargetOpt = findSelectOption(postFocusSelect.options, entry.value, index);
      } catch (err) {
        const detail =
          err instanceof PolicyError
            ? err.protocolError.message
            : `fields[${index}]: requested select option is no longer valid after focus.`;
        throw new PolicyError(
          makeProtocolError("CDP_COMMAND_FAILED", detail, "unknown", false),
        );
      }

      const postFocusIndex = postFocusSelect.selectedIndex;
      const postFocusSelectedOpt =
        typeof postFocusIndex === "number" &&
        Number.isInteger(postFocusIndex) &&
        postFocusIndex >= 0
          ? postFocusSelect.options?.find((opt) => opt.index === postFocusIndex)
          : undefined;

      if (postFocusIndex === postFocusTargetOpt.index) {
        // Selection already moved to the target option on focus; verify and skip arrow key
        // while keeping anyFieldChanged unchanged.
        verifyPostMutationControl(
          entry,
          postFocusSelect,
          index,
          "select option verification failed after focus.",
        );
        return { dialog, dialogOpened, scriptedSelectFallback, changed: false };
      }

      const freshStepDelta =
        postFocusIndex !== undefined && postFocusIndex >= 0
          ? postFocusTargetOpt.index - postFocusIndex
          : Number.NaN;
      if (!isMac && !postFocusSelect.multiple && Math.abs(freshStepDelta) === 1) {
        const arrowKey = freshStepDelta === 1 ? "ArrowDown" : "ArrowUp";
        const arrowSteps = buildKeyChordSequence(arrowKey, []);
        const arrowDown = arrowSteps[0]!;
        const arrowUp = arrowSteps[1]!;

        assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
        const releaseArrow = helpers.heldInputs.trackKeyDown(ctx, arrowDown.payload, false);
        ctx.progress.mutatingDispatched = true;
        ctx.progress.phase = "dispatched";

        // Dispatch ONE trusted arrow key immediately after postFocusSelect; NEVER fall back to scripted selectedIndex after this!
        const witness = await dispatchWithDialogWitness(
          ctx,
          deps.dialogCoordinator,
          helpers.requester,
          () =>
            ctx.scopedCdp.sendCommand(
              { tabId: ctx.tabId },
              "Input.dispatchKeyEvent",
              arrowDown.payload as unknown as Record<string, unknown>,
              ctx.getAttachmentGeneration(),
              ctx.signal,
            ),
          { markDecisive: isFinalField },
        );
        dialog = witness.dialog;
        dialogOpened = witness.dialogOpened;

        if (!dialogOpened && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
          await ctx.scopedCdp.sendCommand(
            { tabId: ctx.tabId },
            "Input.dispatchKeyEvent",
            arrowUp.payload as unknown as Record<string, unknown>,
            ctx.getAttachmentGeneration(),
            ctx.signal,
          );
          releaseArrow();
        }

        if (dialogOpened) {
          throw new PolicyError(
            makeProtocolError(
              "CDP_COMMAND_FAILED",
              `fields[${index}]: a JavaScript dialog opened before select ${arrowKey} verification completed.`,
              "unknown",
              false,
              {
                reason: "dialog_active",
                fieldsCompleted: index,
                ...(dialog ? { dialogGeneration: dialog.dialogGeneration } : {}),
              },
            ),
          );
        }

        const after = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
        verifyPostMutationControl(
          entry,
          after,
          index,
          `select option verification failed after trusted ${arrowKey} (no scripted fallback after dispatch).`,
        );
        const afterSelectedOpt = after.options?.find((opt) => opt.index === after.selectedIndex);
        if (
          after.selectedIndex !== postFocusIndex ||
          afterSelectedOpt?.value !== postFocusSelectedOpt?.value ||
          afterSelectedOpt?.text !== postFocusSelectedOpt?.text
        ) {
          changed = true;
        }
      } else {
        await runScriptedSelect(postFocusIndex, postFocusSelectedOpt);
      }
    } else {
      await runScriptedSelect(currentIndex, beforeSelectedOpt);
    }
  }

  return { dialog, dialogOpened, scriptedSelectFallback, changed };
}

interface FillFormApprovalState {
  readonly fieldBindings: ResolvedTargetBinding[];
  readonly submitBinding: ResolvedTargetBinding | null;
  readonly approvalConsumed: boolean;
}

interface InspectFillFormFieldsParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly params: FillFormInput;
  readonly liveDocGen: string;
  readonly fieldBindings: readonly ResolvedTargetBinding[];
  readonly approvalConsumed: boolean;
}

interface PrepareFieldForExecutionParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly plan: InspectedFieldPlan;
  readonly fieldDocGen: string;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly approvalConsumed: boolean;
}

interface PreparedFieldExecution {
  readonly recipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly targetOptionIndex: number | undefined;
  readonly labelBackendNodeId: number;
  readonly baselineExplicitAriaLabel: string | undefined;
}

interface ExecuteTextFieldParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly lease: LeaseRecord;
  readonly fieldDocGen: string;
  readonly entry: FormFieldEntry;
  readonly index: number;
  readonly isFinalField: boolean;
  readonly recipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly approvalConsumed: boolean;
  readonly labelBackendNodeId: number;
  readonly baselineExplicitAriaLabel: string | undefined;
}

interface TextFieldExecutionOutcome {
  readonly dialog: DialogInfo | null;
  readonly dialogOpened: boolean;
  readonly changed: boolean;
}

interface ExecuteToggleFieldParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly lease: LeaseRecord;
  readonly entry: FormFieldEntry;
  readonly index: number;
  readonly isFinalField: boolean;
  readonly recipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly approvalConsumed: boolean;
}

interface SubmitFillFormParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly lease: LeaseRecord;
  readonly liveDocGen: string;
  readonly submitTarget: NonNullable<FillFormInput["submitTarget"]>;
  readonly submitBinding: ResolvedTargetBinding | null;
  readonly approvalConsumed: boolean;
  readonly anyFieldChanged: boolean;
}

async function prepareFillFormApproval(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: FillFormInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<FillFormApprovalState> {
  const fieldBindings: ResolvedTargetBinding[] = [];
  let submitBinding: ResolvedTargetBinding | null = null;
  if (!helpers.m4Gate) {
    return { fieldBindings, submitBinding, approvalConsumed: false };
  }
  const maskedFields: Record<string, string> = {};
  const assignedKeys = new Set<string>();
  const labelCounts = new Map<string, number>();
  for (let i = 0; i < params.fields.length; i++) {
    ctx.assertActive();
    const entry = params.fields[i]!;
    const binding = await inspectApprovalTarget(ctx, deps, entry.target);
    fieldBindings.push(binding);
    const baseKey = binding.label ?? `field_${i}`;
    let seenCount = (labelCounts.get(baseKey) ?? 0) + 1;
    let key = seenCount === 1 ? baseKey : `${baseKey} (#${seenCount})`;
    while (assignedKeys.has(key)) {
      seenCount += 1;
      key = `${baseKey} (#${seenCount})`;
    }
    labelCounts.set(baseKey, seenCount);
    assignedKeys.add(key);
    maskedFields[key] = binding.sensitive
      ? REDACTED_MASK
      : entry.kind === "text"
        ? `[${Array.from(entry.value).length} chars]`
        : entry.value;
  }
  const allBindings = [...fieldBindings];
  if (params.submitTarget) {
    submitBinding = await inspectApprovalTarget(ctx, deps, params.submitTarget);
    allBindings.push(submitBinding);
  }
  const anySensitive = fieldBindings.some((b) => b.sensitive);
  const approvalConsumed = await runActionM4Gate(ctx, deps, lease, helpers, {
    commandName: "browser_fill_form",
    params,
    resolvedTargets: allBindings,
    sensitive: anySensitive,
    summary: summarizeFillForm(params.fields.length, {
      submitted: Boolean(params.submitTarget),
    }),
    actionDescription: anySensitive
      ? `Fill ${params.fields.length} form field(s) including sensitive input(s)`
      : `Fill ${params.fields.length} form field(s)`,
    maskedFields,
  });
  return { fieldBindings, submitBinding, approvalConsumed };
}

async function inspectFillFormFields(
  options: InspectFillFormFieldsParams,
): Promise<InspectedFieldPlan[]> {
  const { ctx, deps, params, liveDocGen, fieldBindings, approvalConsumed } = options;
  const plans: InspectedFieldPlan[] = [];
  for (let i = 0; i < params.fields.length; i++) {
    ctx.assertActive();
    const entry = params.fields[i]!;
    const recipient = await deps.actionTarget.resolvePointerTarget(
      ctx.tabId,
      liveDocGen,
      entry.target,
      {
        force: false,
        allowScroll: entry.target.type === "ref",
        allowLabelHit: entry.kind === "checkbox" || entry.kind === "radio",
      },
      ctx,
    );
    const control = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
    const approvedBinding = fieldBindings[i];
    if (approvedBinding) {
      assertRecipientMatchesApprovalBinding(
        recipient,
        approvedBinding,
        "not_started",
        `fields[${i}]`,
      );
      if (control.sensitive === true && !approvedBinding.sensitive) {
        throw new PolicyError(
          makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            `fields[${i}] became sensitive after approval inspection.`,
            "not_started",
            false,
          ),
        );
      }
    }
    validateControlForField(entry, control, i);
    let labelOwnerBackendNodeId = recipient.backendNodeId;
    let initialExplicitAriaLabel = control.explicitAriaLabel;
    if (
      approvalConsumed &&
      approvedBinding &&
      !approvedBinding.sensitive &&
      entry.target.type === "ref" &&
      control.contentEditable &&
      approvedBinding.backendNodeId !== recipient.backendNodeId
    ) {
      labelOwnerBackendNodeId = approvedBinding.backendNodeId;
      const hostControl = await deps.actionTarget.inspectFormControl(
        ctx.tabId,
        { ...recipient, backendNodeId: approvedBinding.backendNodeId },
        ctx,
      );
      initialExplicitAriaLabel = hostControl.explicitAriaLabel;
    }
    plans.push({
      index: i,
      entry,
      labelOwnerBackendNodeId,
      labelBaselineCaptured: true,
      initialExplicitAriaLabel,
    });
  }
  return plans;
}

async function prepareFieldForExecution(
  options: PrepareFieldForExecutionParams,
): Promise<PreparedFieldExecution> {
  const { ctx, deps, plan, fieldDocGen, approvedBinding, approvalConsumed } = options;
  const { entry, index } = plan;
  const recipient = await deps.actionTarget.resolvePointerTarget(
    ctx.tabId,
    fieldDocGen,
    entry.target,
    {
      force: false,
      allowScroll: entry.target.type === "ref",
      allowLabelHit: entry.kind === "checkbox" || entry.kind === "radio",
    },
    ctx,
  );
  const control = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
  if (approvedBinding) {
    assertRecipientMatchesApprovalBinding(
      recipient,
      approvedBinding,
      ctx.progress.mutatingDispatched ? "unknown" : "not_started",
      `fields[${index}]`,
    );
    if (control.sensitive === true && !approvedBinding.sensitive) {
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          `fields[${index}] became sensitive after approval inspection.`,
          ctx.progress.mutatingDispatched ? "unknown" : "not_started",
          false,
        ),
      );
    }
    if (approvalConsumed) {
      await assertApprovalLabelUnchanged(
        ctx,
        recipient,
        approvedBinding,
        ctx.progress.mutatingDispatched ? "unknown" : "not_started",
        `fields[${index}]`,
      );
    }
  }
  let labelBackendNodeId = recipient.backendNodeId;
  let currentOwnerExplicitAriaLabel = control.explicitAriaLabel;
  if (
    approvalConsumed &&
    approvedBinding &&
    !approvedBinding.sensitive &&
    entry.target.type === "ref" &&
    control.contentEditable &&
    approvedBinding.backendNodeId !== recipient.backendNodeId
  ) {
    labelBackendNodeId = approvedBinding.backendNodeId;
    const hostControl = await deps.actionTarget.inspectFormControl(
      ctx.tabId,
      { ...recipient, backendNodeId: approvedBinding.backendNodeId },
      ctx,
    );
    currentOwnerExplicitAriaLabel = hostControl.explicitAriaLabel;
  }
  if (
    approvalConsumed &&
    approvedBinding &&
    !approvedBinding.sensitive &&
    plan.labelBaselineCaptured &&
    labelBackendNodeId === plan.labelOwnerBackendNodeId
  ) {
    assertExplicitAriaLabelMatches(
      true,
      plan.initialExplicitAriaLabel,
      currentOwnerExplicitAriaLabel,
      approvedBinding,
      `fields[${index}]`,
      "between upfront inspection and execution",
      ctx.progress.mutatingDispatched ? "unknown" : "not_started",
    );
  }
  const baselineExplicitAriaLabel =
    plan.labelBaselineCaptured && labelBackendNodeId === plan.labelOwnerBackendNodeId
      ? plan.initialExplicitAriaLabel
      : currentOwnerExplicitAriaLabel;
  const targetOptionIndex = validateControlForField(entry, control, index);
  return {
    recipient,
    control,
    targetOptionIndex,
    labelBackendNodeId,
    baselineExplicitAriaLabel,
  };
}

interface ResolveFocusedTextTargetParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly fieldDocGen: string;
  readonly entry: FormFieldEntry;
  readonly index: number;
  readonly recipient: ValidatedRecipient;
  readonly focusClickRecipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly approvalConsumed: boolean;
  readonly labelBackendNodeId: number;
  readonly baselineExplicitAriaLabel: string | undefined;
}

interface FocusedTextTargetState {
  readonly focused: ValidatedRecipient;
  readonly focusedBinding: ResolvedTargetBinding | undefined;
  readonly postFocusControl: FormControlInspection;
  readonly allowedSensitive: boolean;
}

async function resolveAndValidateFocusedTextTarget(
  params: ResolveFocusedTextTargetParams,
): Promise<FocusedTextTargetState> {
  const {
    ctx,
    deps,
    fieldDocGen,
    entry,
    index,
    recipient,
    focusClickRecipient,
    control,
    approvedBinding,
    approvalConsumed,
    labelBackendNodeId,
    baselineExplicitAriaLabel,
  } = params;
  const focused = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    fieldDocGen,
    entry.target.type === "ref"
      ? {
          requireEditable: true,
          expectedTarget: entry.target,
          expectedRecipient: null,
        }
      : {
          requireEditable: true,
          expectedRecipient: focusClickRecipient,
          allowAncestorMatch: true,
          expectedTarget: null,
        },
    ctx,
  );

  // When clicking a coordinate leaf inside a contentEditable ancestor, derive focusedBinding
  // from the verified editable ancestor while keeping approved sensitivity strict.
  let focusedBinding: ResolvedTargetBinding | undefined = approvedBinding;
  if (
    approvedBinding &&
    entry.target.type === "coords" &&
    focused.backendNodeId !== focusClickRecipient.backendNodeId
  ) {
    if (focused.sensitive === true && !approvedBinding.sensitive) {
      ctx.progress.mutatingDispatched = true;
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          `fields[${index}] focused an unapproved sensitive ancestor.`,
          "unknown",
          false,
        ),
      );
    }
    focusedBinding = {
      ...approvedBinding,
      backendNodeId: focused.backendNodeId,
      origin: focused.origin,
    };
  }

  // Unconditionally validate freshly focused recipient BEFORE performClearFirst (even when value === "").
  if (focusedBinding) {
    assertRecipientMatchesApprovalBinding(
      focused,
      focusedBinding,
      "unknown",
      `fields[${index}]`,
    );
  } else if (focused.sensitive === true && recipient.sensitive !== true) {
    ctx.progress.mutatingDispatched = true;
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `fields[${index}] became sensitive on focus.`,
        "unknown",
        false,
      ),
    );
  }

  const effectiveTarget = control.contentEditable ? focused : recipient;
  const postFocusControl = await deps.actionTarget.inspectFormControl(
    ctx.tabId,
    effectiveTarget,
    ctx,
    { deferRelease: true },
  );
  const allowedSensitive =
    focusedBinding?.sensitive ?? approvedBinding?.sensitive ?? recipient.sensitive === true;
  if (postFocusControl.sensitive === true && !allowedSensitive) {
    ctx.progress.mutatingDispatched = true;
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `fields[${index}] became an unapproved sensitive control on focus.`,
        "unknown",
        false,
      ),
    );
  }
  if (postFocusControl.isFocused === false) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `fields[${index}] lost focus before text editing.`,
        "unknown",
        false,
      ),
    );
  }
  if (
    approvalConsumed &&
    approvedBinding &&
    !approvedBinding.sensitive &&
    focused.backendNodeId === labelBackendNodeId
  ) {
    assertExplicitAriaLabelMatches(
      true,
      baselineExplicitAriaLabel,
      postFocusControl.explicitAriaLabel,
      approvedBinding,
      `fields[${index}]`,
      "on focus",
    );
  }
  if (
    postFocusControl.disabled ||
    postFocusControl.readOnly ||
    !isTextEditableControl(postFocusControl)
  ) {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `fields[${index}]: control is no longer editable after focus.`,
        "unknown",
        false,
      ),
    );
  }
  return { focused, focusedBinding, postFocusControl, allowedSensitive };
}

async function executeTextField(
  params: ExecuteTextFieldParams,
): Promise<TextFieldExecutionOutcome> {
  const {
    ctx,
    deps,
    helpers,
    lease,
    fieldDocGen,
    entry,
    index,
    isFinalField,
    recipient,
    control,
    approvedBinding,
    approvalConsumed,
    labelBackendNodeId,
    baselineExplicitAriaLabel,
  } = params;

  const focusClick = await performVerifiedClick(
    ctx,
    deps,
    helpers.heldInputs,
    helpers.requester,
    lease,
    entry.target,
    {
      button: "left",
      clickCount: 1,
      force: false,
      allowLabelHit: true,
      decisiveWitness: false,
      preResolvedRecipient: recipient,
      approvedBinding,
      checkApprovalLabel: approvalConsumed,
    },
  );
  if (focusClick.dialogOpened) {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `fields[${index}]: a JavaScript dialog opened while focusing text field.`,
        "unknown",
        false,
        focusClick.dialog ? { dialogGeneration: focusClick.dialog.dialogGeneration } : undefined,
      ),
    );
  }

  const { focused, focusedBinding, postFocusControl, allowedSensitive } =
    await resolveAndValidateFocusedTextTarget({
      ctx,
      deps,
      fieldDocGen,
      entry,
      index,
      recipient,
      focusClickRecipient: focusClick.recipient,
      control,
      approvedBinding,
      approvalConsumed,
      labelBackendNodeId,
      baselineExplicitAriaLabel,
    });
  const beforeValue = postFocusControl.value;
  const willClear = postFocusControl.contentEditable || postFocusControl.value !== "";
  const expectedExplicitAriaLabel =
    approvalConsumed &&
    approvedBinding &&
    !approvedBinding.sensitive &&
    focused.backendNodeId === labelBackendNodeId
      ? {
          ...(baselineExplicitAriaLabel !== undefined
            ? { initial: baselineExplicitAriaLabel }
            : {}),
          ...(approvedBinding.label !== undefined
            ? { approvedLabel: normalizeApprovalLabelForComparison(approvedBinding.label) }
            : {}),
        }
      : undefined;
  await performClearFirst(ctx, deps, helpers.heldInputs, focused, {
    currentValue: postFocusControl.contentEditable ? undefined : postFocusControl.value,
    allowedSensitive,
    expectedExplicitAriaLabel,
  });

  const activeFocused = willClear
    ? await revalidateTextFieldAfterClear({
        ctx,
        deps,
        fieldDocGen,
        entry,
        index,
        recipient,
        control,
        focused,
        focusedBinding,
        approvedBinding,
        approvalConsumed,
        allowedSensitive,
        labelBackendNodeId,
        baselineExplicitAriaLabel,
      })
    : focused;

  let dialog: DialogInfo | null = null;
  let dialogOpened = false;

  if (entry.value.length > 0) {
    assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, activeFocused);
    ctx.progress.mutatingDispatched = true;
    ctx.progress.phase = "dispatched";
    if (isFinalField) {
      const witness = await dispatchWithDialogWitness(
        ctx,
        deps.dialogCoordinator,
        helpers.requester,
        () =>
          ctx.scopedCdp.sendCommand(
            { tabId: ctx.tabId },
            "Input.insertText",
            { text: entry.value },
            ctx.getAttachmentGeneration(),
            ctx.signal,
          ),
        { markDecisive: true },
      );
      dialog = witness.dialog;
      dialogOpened = witness.dialogOpened;
    } else {
      await ctx.scopedCdp.sendCommand(
        { tabId: ctx.tabId },
        "Input.insertText",
        { text: entry.value },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );
    }
  }

  if (dialogOpened) {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `fields[${index}]: a JavaScript dialog opened before text field value verification completed.`,
        "unknown",
        false,
        {
          reason: "dialog_active",
          fieldsCompleted: index,
          ...(dialog ? { dialogGeneration: dialog.dialogGeneration } : {}),
        },
      ),
    );
  }

  const after = await deps.actionTarget.inspectFormControl(
    ctx.tabId,
    control.contentEditable ? activeFocused : recipient,
    ctx,
  );
  verifyPostMutationControl(
    entry,
    after,
    index,
    "text field value verification failed after input.",
  );
  return {
    dialog,
    dialogOpened,
    changed: normalizeLineEndings(after.value) !== normalizeLineEndings(beforeValue),
  };
}

interface RevalidateTextAfterClearParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly fieldDocGen: string;
  readonly entry: FormFieldEntry;
  readonly index: number;
  readonly recipient: ValidatedRecipient;
  readonly control: FormControlInspection;
  readonly focused: ValidatedRecipient;
  readonly focusedBinding: ResolvedTargetBinding | undefined;
  readonly approvedBinding: ResolvedTargetBinding | undefined;
  readonly approvalConsumed: boolean;
  readonly allowedSensitive: boolean;
  readonly labelBackendNodeId: number;
  readonly baselineExplicitAriaLabel: string | undefined;
}

async function revalidateTextFieldAfterClear(
  params: RevalidateTextAfterClearParams,
): Promise<ValidatedRecipient> {
  const {
    ctx,
    deps,
    fieldDocGen,
    entry,
    index,
    recipient,
    control,
    focused,
    focusedBinding,
    approvedBinding,
    approvalConsumed,
    allowedSensitive,
    labelBackendNodeId,
    baselineExplicitAriaLabel,
  } = params;
  const activeFocused = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    fieldDocGen,
    {
      requireEditable: true,
      expectedRecipient: focused,
    },
    ctx,
  );
  if (focusedBinding) {
    assertRecipientMatchesApprovalBinding(
      activeFocused,
      focusedBinding,
      "unknown",
      `fields[${index}]`,
    );
  } else if (activeFocused.sensitive === true && focused.sensitive !== true) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `fields[${index}] became sensitive after clearFirst.`,
        "unknown",
        false,
      ),
    );
  } else if (
    activeFocused.frameId !== focused.frameId ||
    activeFocused.sessionId !== focused.sessionId ||
    activeFocused.sessionIncarnation !== focused.sessionIncarnation ||
    activeFocused.childDocRevision !== focused.childDocRevision ||
    activeFocused.backendNodeId !== focused.backendNodeId
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `fields[${index}] focus changed after clearFirst.`,
        "unknown",
        false,
      ),
    );
  }
  if (entry.value.length > 0) {
    const postClearControl = await deps.actionTarget.inspectFormControl(
      ctx.tabId,
      control.contentEditable ? activeFocused : recipient,
      ctx,
      { deferRelease: true },
    );
    if (postClearControl.sensitive === true && !allowedSensitive) {
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          `fields[${index}] became an unapproved sensitive control after clearFirst.`,
          "unknown",
          false,
        ),
      );
    }
    if (postClearControl.isFocused === false) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `fields[${index}] lost focus before text insertion.`,
          "unknown",
          false,
        ),
      );
    }
    if (
      approvalConsumed &&
      approvedBinding &&
      !approvedBinding.sensitive &&
      activeFocused.backendNodeId === labelBackendNodeId
    ) {
      assertExplicitAriaLabelMatches(
        true,
        baselineExplicitAriaLabel,
        postClearControl.explicitAriaLabel,
        approvedBinding,
        `fields[${index}]`,
        "after clearFirst",
      );
    }
    if (
      postClearControl.disabled ||
      postClearControl.readOnly ||
      !isTextEditableControl(postClearControl)
    ) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `fields[${index}]: control is no longer editable after clearFirst.`,
          "unknown",
          false,
        ),
      );
    }
  }
  return activeFocused;
}

async function executeToggleField(
  params: ExecuteToggleFieldParams,
): Promise<boolean> {
  const {
    ctx,
    deps,
    helpers,
    lease,
    entry,
    index,
    isFinalField,
    recipient,
    control,
    approvedBinding,
    approvalConsumed,
  } = params;
  const desiredChecked = entry.value === "true";
  if (Boolean(control.checked) === desiredChecked) {
    return false;
  }
  const clickRes = await performVerifiedClick(
    ctx,
    deps,
    helpers.heldInputs,
    helpers.requester,
    lease,
    entry.target,
    {
      button: "left",
      clickCount: 1,
      force: false,
      allowLabelHit: true,
      decisiveWitness: isFinalField,
      preResolvedRecipient: recipient,
      approvedBinding,
      checkApprovalLabel: approvalConsumed,
    },
  );
  if (clickRes.dialogOpened) {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `fields[${index}]: a JavaScript dialog opened before ${entry.kind} verification completed.`,
        "unknown",
        false,
        {
          reason: "dialog_active",
          fieldsCompleted: index,
          ...(clickRes.dialog ? { dialogGeneration: clickRes.dialog.dialogGeneration } : {}),
        },
      ),
    );
  }
  const after = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
  verifyPostMutationControl(
    entry,
    after,
    index,
    `${entry.kind} checked state verification failed after click.`,
  );
  return true;
}

async function submitFillForm(
  params: SubmitFillFormParams,
): Promise<{ dialog: DialogInfo | null; dialogOpened: boolean }> {
  const {
    ctx,
    deps,
    helpers,
    lease,
    liveDocGen,
    submitTarget,
    submitBinding,
    approvalConsumed,
    anyFieldChanged,
  } = params;
  let preResolvedSubmit: ValidatedRecipient | undefined;
  if (submitBinding) {
    const resolvedSubmit = await deps.actionTarget.resolvePointerTarget(
      ctx.tabId,
      resolveLiveDocGen(deps.policy, ctx.tabId, liveDocGen),
      submitTarget,
      {
        force: false,
        allowScroll: submitTarget.type === "ref",
        allowLabelHit: true,
      },
      ctx,
    );
    assertRecipientMatchesApprovalBinding(
      resolvedSubmit,
      submitBinding,
      ctx.progress.mutatingDispatched ? "unknown" : "not_started",
      "submitTarget",
    );
    preResolvedSubmit = resolvedSubmit;
  }
  const submitRes = await performVerifiedClick(
    ctx,
    deps,
    helpers.heldInputs,
    helpers.requester,
    lease,
    submitTarget,
    {
      button: "left",
      clickCount: 1,
      force: false,
      allowLabelHit: true,
      decisiveWitness: true,
      preResolvedRecipient: preResolvedSubmit,
      approvedBinding: submitBinding ?? undefined,
      checkApprovalLabel: approvalConsumed && !anyFieldChanged,
    },
  );
  return { dialog: submitRes.dialog, dialogOpened: submitRes.dialogOpened };
}

/**
 * Executes `browser_fill_form`:
 * - Phase 1: Upfront inspection of ALL fields (disabled, `multiple`, missing or
 *   disabled options) BEFORE mutating field 1!
 * - Phase 2: Sequential execution tracking `fieldsCompleted` with post-action
 *   value verification.
 * - `select`: already-selected no-op; 1-step non-macOS single `<select>` uses
 *   ONE trusted `ArrowDown`/`ArrowUp` + verify (never falling back after a
 *   potentially effective dispatch!); multi-step or macOS uses isolated-world
 *   `selectedIndex` + ONE `input`/`change` under dialog race + summary tag.
 */
export async function executeFillForm(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: FillFormInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<FillFormExecutionResult>> {
  const isMac = deps.isMac ?? detectPlatformIsMac();
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);

  // Stage 1 (M4): Side-effect-free inspection of ALL fields + optional submitTarget
  // BEFORE ANY scrolling, viewport check, focus, or mutation. Runs m4Gate ONCE.
  const { fieldBindings, submitBinding, approvalConsumed } = await prepareFillFormApproval(
    ctx,
    deps,
    params,
    lease,
    helpers,
  );

  // Phase 1 (positioning + control validation): Upfront inspection of ALL fields before ANY mutation.
  const plans = await inspectFillFormFields({
    ctx,
    deps,
    params,
    liveDocGen,
    fieldBindings,
    approvalConsumed,
  });

  // Phase 2: Sequential mutation tracking `fieldsCompleted`.
  ctx.progress.fieldsCompleted = 0;
  await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
  ctx.assertActive();

  let scriptedSelectFallback = false;
  let anyFieldChanged = false;
  let dialog: DialogInfo | null = null;
  let dialogOpened = false;
  let submitted = false;

  for (const plan of plans) {
    ctx.assertActive();
    const { entry, index } = plan;
    const isFinalField = index === plans.length - 1 && !params.submitTarget;
    const fieldDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, liveDocGen);
    const approvedBinding = fieldBindings[index];

    const prepared = await prepareFieldForExecution({
      ctx,
      deps,
      plan,
      fieldDocGen,
      approvedBinding,
      approvalConsumed,
    });
    const { recipient, control, targetOptionIndex, labelBackendNodeId, baselineExplicitAriaLabel } =
      prepared;

    if (entry.kind === "text") {
      const textOutcome = await executeTextField({
        ctx,
        deps,
        helpers,
        lease,
        fieldDocGen,
        entry,
        index,
        isFinalField,
        recipient,
        control,
        approvedBinding,
        approvalConsumed,
        labelBackendNodeId,
        baselineExplicitAriaLabel,
      });
      dialog = textOutcome.dialog;
      dialogOpened = textOutcome.dialogOpened;
      if (textOutcome.changed) {
        anyFieldChanged = true;
      }
    } else if (entry.kind === "checkbox" || entry.kind === "radio") {
      const changed = await executeToggleField({
        ctx,
        deps,
        helpers,
        lease,
        entry,
        index,
        isFinalField,
        recipient,
        control,
        approvedBinding,
        approvalConsumed,
      });
      if (changed) {
        anyFieldChanged = true;
      }
    } else if (entry.kind === "select") {
      const selectOutcome = await executeSelectField({
        ctx,
        deps,
        helpers,
        recipient,
        control,
        entry,
        index,
        targetIndex: targetOptionIndex!,
        fieldDocGen,
        isMac,
        isFinalField,
        approvedBinding,
        approvalConsumed,
        baselineExplicitAriaLabel,
      });
      dialog = selectOutcome.dialog;
      dialogOpened = selectOutcome.dialogOpened;
      if (selectOutcome.scriptedSelectFallback) {
        scriptedSelectFallback = true;
      }
      if (selectOutcome.changed) {
        anyFieldChanged = true;
      }
    }

    ctx.progress.fieldsCompleted = index + 1;
    ctx.progress.stepsCompleted += 1;
  }

  if (params.submitTarget && !dialogOpened) {
    const submitOutcome = await submitFillForm({
      ctx,
      deps,
      helpers,
      lease,
      liveDocGen,
      submitTarget: params.submitTarget,
      submitBinding,
      approvalConsumed,
      anyFieldChanged,
    });
    submitted = true;
    dialog = submitOutcome.dialog;
    dialogOpened = submitOutcome.dialogOpened;
  }

  const filledCount = ctx.progress.fieldsCompleted ?? 0;
  ctx.progress.confirmed = true;
  ctx.progress.phase = "confirmed";

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizeFillForm(filledCount, { submitted, dialogOpened }),
    {
      dialogOverride: dialogOpened ? dialog : undefined,
      scriptedSelectFallback,
    },
  );

  return {
    value: { filledCount },
    delta,
  };
}
