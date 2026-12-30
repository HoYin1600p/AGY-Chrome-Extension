import type { DialogInfo, FormFieldEntry } from "../shared/generated/protocol.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  assertRecipientIdentityAndPolicy,
  assertRecipientMatchesApprovalBinding,
  dispatchWithDialogWitness,
  normalizeApprovalLabelForComparison,
} from "./action-dispatch.js";
import {
  assertControlFocusedAndSafe,
  assertTextControlStillEditable,
  normalizeLineEndings,
  throwFieldDialogActiveError,
  verifyPostMutationControl,
} from "./action-form-validation.js";
import { performClearFirst } from "./action-keyboard.js";
import { performVerifiedClick } from "./action-pointer.js";
import type {
  FormControlInspection,
  OperationContext,
  ValidatedRecipient,
} from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";

export interface ExecuteTextFieldParams {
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

export interface TextFieldExecutionOutcome {
  readonly dialog: DialogInfo | null;
  readonly dialogOpened: boolean;
  readonly changed: boolean;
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
      ? { requireEditable: true, expectedTarget: entry.target, expectedRecipient: null }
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
        makeProtocolError("ACTION_DENIED_BY_POLICY", `fields[${index}] focused an unapproved sensitive ancestor.`, "unknown", false),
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
    assertRecipientMatchesApprovalBinding(focused, focusedBinding, "unknown", `fields[${index}]`);
  } else if (focused.sensitive === true && recipient.sensitive !== true) {
    ctx.progress.mutatingDispatched = true;
    throw new PolicyError(
      makeProtocolError("ACTION_DENIED_BY_POLICY", `fields[${index}] became sensitive on focus.`, "unknown", false),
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
  assertControlFocusedAndSafe({
    control: postFocusControl,
    allowedSensitive,
    sensitiveMessage: `fields[${index}] became an unapproved sensitive control on focus.`,
    unfocusedMessage: `fields[${index}] lost focus before text editing.`,
    markMutatingOnSensitive: () => {
      ctx.progress.mutatingDispatched = true;
    },
    approvalCheck: {
      approvalConsumed,
      approvedBinding,
      matchesLabelOwner: focused.backendNodeId === labelBackendNodeId,
      baselineExplicitAriaLabel,
      fieldIndex: index,
      stage: "on focus",
    },
  });
  assertTextControlStillEditable(postFocusControl, index, "after focus");
  return { focused, focusedBinding, postFocusControl, allowedSensitive };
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
    { requireEditable: true, expectedRecipient: focused },
    ctx,
  );
  if (focusedBinding) {
    assertRecipientMatchesApprovalBinding(activeFocused, focusedBinding, "unknown", `fields[${index}]`);
  } else if (activeFocused.sensitive === true && focused.sensitive !== true) {
    throw new PolicyError(
      makeProtocolError("ACTION_DENIED_BY_POLICY", `fields[${index}] became sensitive after clearFirst.`, "unknown", false),
    );
  } else if (
    activeFocused.frameId !== focused.frameId ||
    activeFocused.sessionId !== focused.sessionId ||
    activeFocused.sessionIncarnation !== focused.sessionIncarnation ||
    activeFocused.childDocRevision !== focused.childDocRevision ||
    activeFocused.backendNodeId !== focused.backendNodeId
  ) {
    throw new PolicyError(
      makeProtocolError("STALE_ELEMENT_REF", `fields[${index}] focus changed after clearFirst.`, "unknown", false),
    );
  }
  if (entry.value.length > 0) {
    const postClearControl = await deps.actionTarget.inspectFormControl(
      ctx.tabId,
      control.contentEditable ? activeFocused : recipient,
      ctx,
      { deferRelease: true },
    );
    assertControlFocusedAndSafe({
      control: postClearControl,
      allowedSensitive,
      sensitiveMessage: `fields[${index}] became an unapproved sensitive control after clearFirst.`,
      unfocusedMessage: `fields[${index}] lost focus before text insertion.`,
      approvalCheck: {
        approvalConsumed,
        approvedBinding,
        matchesLabelOwner: activeFocused.backendNodeId === labelBackendNodeId,
        baselineExplicitAriaLabel,
        fieldIndex: index,
        stage: "after clearFirst",
      },
    });
    assertTextControlStillEditable(postClearControl, index, "after clearFirst");
  }
  return activeFocused;
}

export async function executeTextField(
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
          ...(baselineExplicitAriaLabel !== undefined ? { initial: baselineExplicitAriaLabel } : {}),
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
    const sendInsert = () =>
      ctx.scopedCdp.sendCommand(
        { tabId: ctx.tabId },
        "Input.insertText",
        { text: entry.value },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );
    if (isFinalField) {
      const witness = await dispatchWithDialogWitness(
        ctx,
        deps.dialogCoordinator,
        helpers.requester,
        sendInsert,
        { markDecisive: true },
      );
      dialog = witness.dialog;
      dialogOpened = witness.dialogOpened;
    } else {
      await sendInsert();
    }
  }

  if (dialogOpened) {
    throwFieldDialogActiveError(index, "text field value verification completed", dialog);
  }

  const after = await deps.actionTarget.inspectFormControl(
    ctx.tabId,
    control.contentEditable ? activeFocused : recipient,
    ctx,
  );
  verifyPostMutationControl(entry, after, index, "text field value verification failed after input.");
  return {
    dialog,
    dialogOpened,
    changed: normalizeLineEndings(after.value) !== normalizeLineEndings(beforeValue),
  };
}
