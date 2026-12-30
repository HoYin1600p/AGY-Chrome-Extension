import type { DialogInfo, FormFieldEntry } from "../shared/generated/protocol.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  assertRecipientIdentityAndPolicy,
  assertRecipientMatchesApprovalBinding,
  dispatchWithDialogWitness,
} from "./action-dispatch.js";
import {
  assertControlFocusedAndSafe,
  didSelectOptionChange,
  findSelectOption,
  findSelectedOption,
  frameTarget,
  throwFieldDialogActiveError,
  verifyPostMutationControl,
} from "./action-form-validation.js";
import { buildKeyChordSequence } from "./key-definitions.js";
import type {
  FormControlInspection,
  OperationContext,
  RequesterContext,
  SelectOptionInfo,
  ValidatedRecipient,
} from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";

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

export interface SelectFieldExecutionOutcome {
  readonly dialog: DialogInfo | null;
  readonly dialogOpened: boolean;
  readonly scriptedSelectFallback: boolean;
  readonly changed: boolean;
}

export interface ExecuteSelectFieldParams {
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

function parseScriptedSelectResult(rawVal: unknown, fieldIndex: number): boolean {
  if (typeof rawVal !== "object" || rawVal === null || Array.isArray(rawVal)) {
    throw new PolicyError(
      makeProtocolError("CDP_COMMAND_FAILED", `fields[${fieldIndex}]: scripted select returned a malformed result.`, "unknown", false),
    );
  }
  const res = rawVal as { ok?: unknown; code?: unknown; reason?: unknown; changed?: unknown };
  if (typeof res.ok !== "boolean") {
    throw new PolicyError(
      makeProtocolError("CDP_COMMAND_FAILED", `fields[${fieldIndex}]: scripted select returned a malformed result.`, "unknown", false),
    );
  }
  if (res.ok === false) {
    const reason = typeof res.reason === "string" ? res.reason : "scripted_select_rejected";
    const code = res.code === "ACTION_DENIED_BY_POLICY" ? "ACTION_DENIED_BY_POLICY" : "CDP_COMMAND_FAILED";
    throw new PolicyError(
      makeProtocolError(code, `fields[${fieldIndex}]: scripted select rejected (${reason}).`, "unknown", false),
    );
  }
  if (typeof res.changed !== "boolean") {
    throw new PolicyError(
      makeProtocolError("CDP_COMMAND_FAILED", `fields[${fieldIndex}]: scripted select returned a malformed result.`, "unknown", false),
    );
  }
  return res.changed;
}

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
    { frameId: recipient.frameId, worldName: "agy-form-select" },
    attGen,
    ctx.signal,
  );
  const resolved = await ctx.scopedCdp.sendCommand<{ object?: { objectId?: string } }>(
    target,
    "DOM.resolveNode",
    { backendNodeId: recipient.backendNodeId, executionContextId: world.executionContextId },
    attGen,
    ctx.signal,
  );
  const objectId = resolved.object?.objectId;
  if (!objectId) {
    throw new PolicyError(
      makeProtocolError("STALE_ELEMENT_REF", "Failed to resolve select element inside isolated world.", "not_started", true),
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
    if (witness.value?.exceptionDetails !== undefined) {
      throw new PolicyError(
        makeProtocolError("CDP_COMMAND_FAILED", `fields[${fieldIndex}]: scripted select threw an exception.`, "unknown", false),
      );
    }
    return {
      dialog: witness.dialog,
      dialogOpened: false,
      changed: parseScriptedSelectResult(witness.value?.result?.value, fieldIndex),
    };
  } finally {
    if (!deps.dialogCoordinator.hasActiveDialog(ctx.tabId) && !ctx.isTerminated()) {
      try {
        await ctx.scopedCdp.sendCommand(target, "Runtime.releaseObject", { objectId }, attGen, ctx.signal);
      } catch {
        // Best-effort remote object release.
      }
    }
  }
}

async function runScriptedSelectStep(
  params: ExecuteSelectFieldParams,
  allowedSensitive: boolean,
  baselineIndex: number | undefined,
  baselineOpt: SelectOptionInfo | undefined,
): Promise<SelectFieldExecutionOutcome> {
  const { ctx, deps, helpers, recipient, entry, isFinalField, index } = params;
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
  if (scripted.dialogOpened) {
    throwFieldDialogActiveError(index, "scripted select verification completed", scripted.dialog);
  }
  const after = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
  verifyPostMutationControl(entry, after, index, "select option verification failed after scripted selection.");
  return {
    dialog: scripted.dialog,
    dialogOpened: false,
    scriptedSelectFallback: true,
    changed: scripted.changed && didSelectOptionChange(after, baselineIndex, baselineOpt),
  };
}

async function dispatchTrustedSelectArrow(
  params: ExecuteSelectFieldParams,
  freshStepDelta: number,
  postFocusIndex: number | undefined,
  postFocusSelectedOpt: SelectOptionInfo | undefined,
): Promise<SelectFieldExecutionOutcome> {
  const { ctx, deps, helpers, recipient, entry, index, isFinalField } = params;
  const arrowKey = freshStepDelta === 1 ? "ArrowDown" : "ArrowUp";
  const [arrowDown, arrowUp] = buildKeyChordSequence(arrowKey, []);

  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
  const releaseArrow = helpers.heldInputs.trackKeyDown(ctx, arrowDown!.payload, false);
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
        arrowDown!.payload as unknown as Record<string, unknown>,
        ctx.getAttachmentGeneration(),
        ctx.signal,
      ),
    { markDecisive: isFinalField },
  );

  if (!witness.dialogOpened && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchKeyEvent",
      arrowUp!.payload as unknown as Record<string, unknown>,
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );
    releaseArrow();
  }
  if (witness.dialogOpened) {
    throwFieldDialogActiveError(index, `select ${arrowKey} verification completed`, witness.dialog);
  }

  const after = await deps.actionTarget.inspectFormControl(ctx.tabId, recipient, ctx);
  verifyPostMutationControl(
    entry,
    after,
    index,
    `select option verification failed after trusted ${arrowKey} (no scripted fallback after dispatch).`,
  );
  return {
    dialog: witness.dialog,
    dialogOpened: false,
    scriptedSelectFallback: false,
    changed: didSelectOptionChange(after, postFocusIndex, postFocusSelectedOpt),
  };
}

export async function executeSelectField(
  params: ExecuteSelectFieldParams,
): Promise<SelectFieldExecutionOutcome> {
  const {
    ctx,
    deps,
    recipient,
    control,
    entry,
    index,
    targetIndex,
    fieldDocGen,
    isMac,
    approvedBinding,
    approvalConsumed,
    baselineExplicitAriaLabel,
  } = params;
  const currentIndex = control.selectedIndex;
  const beforeSelectedOpt = findSelectedOption(control);
  const allowedSensitive = approvedBinding?.sensitive ?? recipient.sensitive === true;

  if (currentIndex === targetIndex) {
    return { dialog: null, dialogOpened: false, scriptedSelectFallback: false, changed: false };
  }

  const stepDelta =
    currentIndex !== undefined && currentIndex >= 0 ? targetIndex - currentIndex : Number.NaN;
  const canUseTrustedArrow = !isMac && !control.multiple && Math.abs(stepDelta) === 1;
  if (!canUseTrustedArrow) {
    return runScriptedSelectStep(params, allowedSensitive, currentIndex, beforeSelectedOpt);
  }

  // Focus via DOM.focus so native popup menu does not swallow keys.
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
    { requireEditable: false, expectedRecipient: recipient },
    ctx,
  );
  if (focusedSelect.sensitive === true && !allowedSensitive) {
    throw new PolicyError(
      makeProtocolError("ACTION_DENIED_BY_POLICY", `fields[${index}] became sensitive on focus.`, "unknown", false),
    );
  }
  if (approvedBinding) {
    assertRecipientMatchesApprovalBinding(focusedSelect, approvedBinding, "unknown", `fields[${index}]`);
  }

  const postFocusSelect = await deps.actionTarget.inspectFormControl(
    ctx.tabId,
    recipient,
    ctx,
    { deferRelease: true },
  );
  assertControlFocusedAndSafe({
    control: postFocusSelect,
    allowedSensitive,
    sensitiveMessage: `fields[${index}] became an unapproved sensitive select control on focus.`,
    unfocusedMessage: `fields[${index}] lost focus before select input.`,
    approvalCheck: {
      approvalConsumed,
      approvedBinding,
      matchesLabelOwner: focusedSelect.backendNodeId === recipient.backendNodeId,
      baselineExplicitAriaLabel,
      fieldIndex: index,
      stage: "on focus",
    },
  });
  if (
    postFocusSelect.tagName.toLowerCase() !== "select" ||
    postFocusSelect.multiple ||
    postFocusSelect.disabled
  ) {
    throw new PolicyError(
      makeProtocolError("CDP_COMMAND_FAILED", `fields[${index}]: select control is no longer editable after focus.`, "unknown", false),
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
    throw new PolicyError(makeProtocolError("CDP_COMMAND_FAILED", detail, "unknown", false));
  }

  const postFocusIndex = postFocusSelect.selectedIndex;
  const postFocusSelectedOpt = findSelectedOption(postFocusSelect);
  if (postFocusIndex === postFocusTargetOpt.index) {
    verifyPostMutationControl(entry, postFocusSelect, index, "select option verification failed after focus.");
    return { dialog: null, dialogOpened: false, scriptedSelectFallback: false, changed: false };
  }

  const freshStepDelta =
    postFocusIndex !== undefined && postFocusIndex >= 0
      ? postFocusTargetOpt.index - postFocusIndex
      : Number.NaN;
  if (!isMac && !postFocusSelect.multiple && Math.abs(freshStepDelta) === 1) {
    return dispatchTrustedSelectArrow(params, freshStepDelta, postFocusIndex, postFocusSelectedOpt);
  }
  return runScriptedSelectStep(params, allowedSensitive, postFocusIndex, postFocusSelectedOpt);
}
