import type { DialogInfo, TypeInput } from "../shared/generated/protocol.js";
import { summarizeType } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  type PreparedApprovalTarget,
  assertExplicitAriaLabelMatches,
  assertRecipientIdentityAndPolicy,
  assertRecipientMatchesApprovalBinding,
  buildPostActionDelta,
  delayWithAbort,
  dispatchWithDialogWitness,
  normalizeApprovalLabelForComparison,
  resolveLiveDocGen,
  runActionM4Gate,
  validateTypeDelayBudget,
} from "./action-dispatch.js";
import {
  inspectAndValidateFocusedKeyboardTarget,
  performClearFirst,
} from "./action-keyboard-clear.js";
import {
  type ExplicitLabelBaseline,
  assertFocusedNotSensitiveEscalated,
  dispatchInsertText,
  dispatchKeyEventPayload,
  focusAndResolveKeyboardRecipient,
  resolveApprovalTargetAndBinding,
} from "./action-keyboard-focus.js";
import {
  type PreActionNavState,
  capturePreActionNavState,
} from "./post-action-nav-follow.js";
import { buildKeyChordSequence } from "./key-definitions.js";
import type {
  ExpectedExplicitAriaLabel,
  OperationContext,
  ValidatedRecipient,
} from "./m3-ports.js";
import { REDACTED_MASK } from "./m4-constants.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";

export interface TypeExecutionResult {
  readonly charsTyped: number;
}

interface TypeM4GateOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly params: TypeInput;
  readonly lease: LeaseRecord;
  readonly helpers: ActionLaneHelpers;
  readonly liveDocGen: LeaseRecord["documentGeneration"];
  readonly codePointsLength: number;
  readonly clearFirst: boolean;
  readonly submit: boolean;
  readonly hasInspectFormControl: boolean;
}

interface TypeM4GateResult {
  readonly preparedTarget: PreparedApprovalTarget | undefined;
  readonly approvedBinding: ResolvedTargetBinding | null;
  readonly approvalConsumed: boolean;
  readonly labelBaseline: ExplicitLabelBaseline;
}

async function runTypeM4Gate(options: TypeM4GateOptions): Promise<TypeM4GateResult> {
  const {
    ctx,
    deps,
    params,
    lease,
    helpers,
    liveDocGen,
    codePointsLength,
    clearFirst,
    submit,
    hasInspectFormControl,
  } = options;
  let labelBaseline: ExplicitLabelBaseline = { state: "unavailable" };

  const { preparedTarget, approvedBinding, preFocusRecipient } =
    await resolveApprovalTargetAndBinding(
      ctx,
      deps,
      lease,
      helpers,
      params.target,
      liveDocGen,
      "overlay:type-inspect",
    );

  const approvalConsumed = await runActionM4Gate(ctx, deps, lease, helpers, {
    commandName: "browser_type",
    params,
    resolvedTargets: [approvedBinding],
    sensitive: approvedBinding.sensitive,
    summary: summarizeType(codePointsLength, { clearFirst, submit, dialogOpened: false }),
    actionDescription: approvedBinding.sensitive
      ? `Type into sensitive field (${approvedBinding.label ?? approvedBinding.frameId})`
      : `Type ${codePointsLength} character(s) into ${approvedBinding.label ?? approvedBinding.frameId}`,
    maskedFields: approvedBinding.sensitive ? { text: REDACTED_MASK } : undefined,
  });

  if (approvalConsumed && !approvedBinding.sensitive && hasInspectFormControl) {
    const preClickNode: ValidatedRecipient | undefined = !params.target
      ? preFocusRecipient
      : preparedTarget?.preResolvedRecipient
        ? {
            ...preparedTarget.preResolvedRecipient,
            backendNodeId: approvedBinding.backendNodeId,
          }
        : undefined;
    if (preClickNode) {
      const preCtrl = await deps.actionTarget.inspectFormControl(ctx.tabId, preClickNode, ctx, {
        skipValue: true,
        skipLabelRedirect: true,
      });
      if (preCtrl.sensitive === true && !approvedBinding.sensitive) {
        throw new PolicyError(
          makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            "Target became sensitive before focusing.",
            "not_started",
            false,
          ),
        );
      }
      assertExplicitAriaLabelMatches(
        false,
        undefined,
        preCtrl.explicitAriaLabel,
        approvedBinding,
        "type target",
        "before focus",
        "not_started",
      );
      labelBaseline = { state: "captured", value: preCtrl.explicitAriaLabel };
    }
  }

  return { preparedTarget, approvedBinding, approvalConsumed, labelBaseline };
}

interface PrepareTypeInputSurfaceOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly recipient: ValidatedRecipient;
  readonly pinnedDocGen: LeaseRecord["documentGeneration"];
  readonly clearFirst: boolean;
  readonly willDispatchInput: boolean;
  readonly hasInspectFormControl: boolean;
  readonly allowedSensitive: boolean;
  readonly checkSameControlLabel: boolean;
  readonly approvedBinding: ResolvedTargetBinding | null;
  readonly focusedBinding: ResolvedTargetBinding | null;
  readonly labelBaseline: ExplicitLabelBaseline;
}

function buildExpectedAriaLabel(
  checkSameControlLabel: boolean,
  approvedBinding: ResolvedTargetBinding | null,
  labelBaseline: ExplicitLabelBaseline,
): ExpectedExplicitAriaLabel | undefined {
  if (!checkSameControlLabel || !approvedBinding) return undefined;
  return {
    ...(labelBaseline.state === "captured" && labelBaseline.value !== undefined
      ? { initial: labelBaseline.value }
      : {}),
    ...(approvedBinding.label !== undefined
      ? { approvedLabel: normalizeApprovalLabelForComparison(approvedBinding.label) }
      : {}),
  };
}

async function prepareTypeInputSurface(
  options: PrepareTypeInputSurfaceOptions,
): Promise<{
  readonly recipient: ValidatedRecipient;
  readonly labelBaseline: ExplicitLabelBaseline;
}> {
  const {
    ctx,
    deps,
    helpers,
    pinnedDocGen,
    clearFirst,
    willDispatchInput,
    hasInspectFormControl,
    allowedSensitive,
    checkSameControlLabel,
    approvedBinding,
    focusedBinding,
  } = options;
  let recipient = options.recipient;
  let labelBaseline = options.labelBaseline;

  if (!clearFirst) {
    if (willDispatchInput && hasInspectFormControl) {
      const inspected = await inspectAndValidateFocusedKeyboardTarget(ctx, deps, recipient, {
        phase: "on focus",
        allowedSensitive,
        checkSameControlLabel,
        approvedBinding,
        labelBaseline,
        skipValue: true,
      });
      labelBaseline = inspected.nextBaseline;
    }
    return { recipient, labelBaseline };
  }

  let currentValue: string | undefined;
  if (hasInspectFormControl) {
    const inspected = await inspectAndValidateFocusedKeyboardTarget(ctx, deps, recipient, {
      phase: "on focus",
      allowedSensitive,
      checkSameControlLabel,
      approvedBinding,
      labelBaseline,
      skipValue: false,
    });
    labelBaseline = inspected.nextBaseline;
    // Only trust empty-value short-circuit for native value controls (not contentEditable).
    currentValue = inspected.ctrl.contentEditable ? undefined : inspected.ctrl.value;
  }
  await performClearFirst(ctx, deps, helpers.heldInputs, recipient, {
    currentValue,
    allowedSensitive,
    expectedExplicitAriaLabel: buildExpectedAriaLabel(
      checkSameControlLabel,
      approvedBinding,
      labelBaseline,
    ),
  });
  // Revalidate focused leaf recipient after clearFirst before inserting text.
  recipient = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    pinnedDocGen,
    { requireEditable: true, expectedRecipient: recipient },
    ctx,
  );
  if (focusedBinding) {
    assertRecipientMatchesApprovalBinding(recipient, focusedBinding, "unknown", "focused target");
  }
  if (willDispatchInput && hasInspectFormControl) {
    const inspected = await inspectAndValidateFocusedKeyboardTarget(ctx, deps, recipient, {
      phase: "after clearFirst",
      allowedSensitive,
      checkSameControlLabel,
      approvedBinding,
      labelBaseline,
      skipValue: true,
    });
    labelBaseline = inspected.nextBaseline;
  }
  return { recipient, labelBaseline };
}

interface InsertTypeTextOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly recipient: ValidatedRecipient;
  readonly pinnedDocGen: LeaseRecord["documentGeneration"];
  readonly text: string;
  readonly codePoints: readonly string[];
  readonly delayMs: number;
  readonly submit: boolean;
  readonly hasInspectFormControl: boolean;
  readonly allowedSensitive: boolean;
  readonly approvedBinding: ResolvedTargetBinding | null;
  readonly focusedBinding: ResolvedTargetBinding | null;
  readonly labelBaseline: ExplicitLabelBaseline;
}

interface InsertTypeTextResult {
  readonly recipient: ValidatedRecipient;
  readonly labelBaseline: ExplicitLabelBaseline;
  readonly dialog: DialogInfo | null;
  readonly dialogOpened: boolean;
}

function recipientIdentityChanged(a: ValidatedRecipient, b: ValidatedRecipient): boolean {
  return (
    a.frameId !== b.frameId ||
    a.sessionId !== b.sessionId ||
    a.sessionIncarnation !== b.sessionIncarnation ||
    a.childDocRevision !== b.childDocRevision ||
    a.backendNodeId !== b.backendNodeId
  );
}

async function revalidateDelayedTypingRecipient(
  options: InsertTypeTextOptions,
  recipient: ValidatedRecipient,
  labelBaseline: ExplicitLabelBaseline,
): Promise<{
  readonly recipient: ValidatedRecipient;
  readonly labelBaseline: ExplicitLabelBaseline;
}> {
  const { ctx, deps, pinnedDocGen, hasInspectFormControl, allowedSensitive, approvedBinding, focusedBinding } =
    options;
  const freshRecipient = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    pinnedDocGen,
    { requireEditable: true, expectedRecipient: recipient },
    ctx,
  );
  assertFocusedNotSensitiveEscalated(
    freshRecipient,
    focusedBinding,
    recipient,
    true,
    "unknown",
    "Focused element became sensitive during delayed typing.",
  );
  if (!focusedBinding && recipientIdentityChanged(freshRecipient, recipient)) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        "Focused element changed during delayed typing.",
        "unknown",
        false,
      ),
    );
  }
  let nextBaseline = labelBaseline;
  if (hasInspectFormControl) {
    const inspected = await inspectAndValidateFocusedKeyboardTarget(ctx, deps, freshRecipient, {
      phase: "during delayed typing",
      allowedSensitive,
      checkSameControlLabel: false,
      approvedBinding,
      labelBaseline,
      skipValue: true,
    });
    nextBaseline = inspected.nextBaseline;
  }
  return { recipient: freshRecipient, labelBaseline: nextBaseline };
}

async function insertTypeText(options: InsertTypeTextOptions): Promise<InsertTypeTextResult> {
  const { ctx, deps, helpers, text, codePoints, delayMs, submit } = options;
  let recipient = options.recipient;
  let labelBaseline = options.labelBaseline;
  let dialog: DialogInfo | null = null;
  let dialogOpened = false;

  if (delayMs === 0) {
    if (codePoints.length > 0) {
      assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
      const res = await dispatchInsertText(ctx, deps, helpers, text, !submit);
      dialog = res.dialog;
      dialogOpened = res.dialogOpened;
      ctx.progress.charsTyped = codePoints.length;
      ctx.progress.stepsCompleted += 1;
    }
    return { recipient, labelBaseline, dialog, dialogOpened };
  }

  for (let i = 0; i < codePoints.length; i++) {
    ctx.assertActive();
    if (i > 0) {
      await ctx.trackRawOperation("type_delay", () => delayWithAbort(delayMs, ctx.signal), {
        kind: "other",
      });
      const refreshed = await revalidateDelayedTypingRecipient(options, recipient, labelBaseline);
      recipient = refreshed.recipient;
      labelBaseline = refreshed.labelBaseline;
    }
    assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
    const isLastChar = i === codePoints.length - 1;
    const res = await dispatchInsertText(ctx, deps, helpers, codePoints[i]!, isLastChar && !submit);
    dialog = res.dialog;
    dialogOpened = res.dialogOpened;
    ctx.progress.charsTyped = i + 1;
    ctx.progress.stepsCompleted += 1;
    if (dialogOpened) {
      break;
    }
  }

  return { recipient, labelBaseline, dialog, dialogOpened };
}

interface SubmitTypeOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly recipient: ValidatedRecipient;
  readonly pinnedDocGen: LeaseRecord["documentGeneration"];
  readonly hasInspectFormControl: boolean;
  readonly allowedSensitive: boolean;
  readonly checkSameControlLabel: boolean;
  readonly codePointsLength: number;
  readonly approvedBinding: ResolvedTargetBinding | null;
  readonly focusedBinding: ResolvedTargetBinding | null;
  readonly labelBaseline: ExplicitLabelBaseline;
}

async function submitTypeWithEnter(
  options: SubmitTypeOptions,
): Promise<{ readonly dialog: DialogInfo | null; readonly dialogOpened: boolean }> {
  const {
    ctx,
    deps,
    helpers,
    pinnedDocGen,
    hasInspectFormControl,
    allowedSensitive,
    checkSameControlLabel,
    codePointsLength,
    approvedBinding,
    focusedBinding,
    labelBaseline,
  } = options;
  const submitRecipient = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    pinnedDocGen,
    { requireEditable: true, expectedRecipient: options.recipient },
    ctx,
  );
  assertFocusedNotSensitiveEscalated(
    submitRecipient,
    focusedBinding,
    options.recipient,
    true,
    ctx.progress.mutatingDispatched ? "unknown" : "not_started",
    "Focused element became sensitive before submit.",
  );
  if (hasInspectFormControl) {
    await inspectAndValidateFocusedKeyboardTarget(ctx, deps, submitRecipient, {
      phase: "before submit",
      allowedSensitive,
      checkSameControlLabel: checkSameControlLabel && codePointsLength === 0,
      approvedBinding,
      labelBaseline,
      skipValue: true,
    });
  }
  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, submitRecipient);
  const enterSteps = buildKeyChordSequence("Enter", []);
  const enterDown = enterSteps[0]!;
  const enterUp = enterSteps[1]!;

  const releaseEnter = helpers.heldInputs.trackKeyDown(ctx, enterDown.payload, false);
  const witness = await dispatchWithDialogWitness(
    ctx,
    deps.dialogCoordinator,
    helpers.requester,
    () => dispatchKeyEventPayload(ctx, enterDown.payload),
    { markDecisive: true },
  );
  ctx.progress.stepsCompleted += 1;

  if (!witness.dialogOpened && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
    await dispatchKeyEventPayload(ctx, enterUp.payload);
    releaseEnter();
  }

  return { dialog: witness.dialog, dialogOpened: witness.dialogOpened };
}

export async function executeType(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: TypeInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<TypeExecutionResult>> {
  const nowFn = deps.now ?? Date.now;
  const delayMs = params.delayMs ?? 0;
  const clearFirst = Boolean(params.clearFirst);
  const submit = Boolean(params.submit);
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const codePoints = Array.from(params.text);

  // Re-check typing delay budget against remaining monotonic/wall budget in lane.
  validateTypeDelayBudget(params.text, delayMs, ctx.deadlineAtMs - nowFn());

  const hasInspectFormControl = typeof deps.actionTarget.inspectFormControl === "function";
  const willDispatchInput = codePoints.length > 0 || submit;

  // Stage 1 (M4): Pre-click / pre-focus-emulation side-effect-free approval gate.
  const gate: TypeM4GateResult = helpers.m4Gate
    ? await runTypeM4Gate({
        ctx,
        deps,
        params,
        lease,
        helpers,
        liveDocGen,
        codePointsLength: codePoints.length,
        clearFirst,
        submit,
        hasInspectFormControl,
      })
    : {
        preparedTarget: undefined,
        approvedBinding: null,
        approvalConsumed: false,
        labelBaseline: { state: "unavailable" },
      };

  const focused = await focusAndResolveKeyboardRecipient({
    ctx,
    deps,
    target: params.target,
    lease,
    helpers,
    liveDocGen,
    preparedTarget: gate.preparedTarget,
    approvedBinding: gate.approvedBinding,
    approvalConsumed: gate.approvalConsumed,
    requireEditable: true,
    enforceSensitive: true,
    targetLabel: "type target",
    beforeDispatchLabel: "before typing",
    assertDocGen: true,
  });

  ctx.progress.charsTyped = 0;

  const allowedSensitive =
    focused.focusedBinding?.sensitive ??
    focused.approvedBinding?.sensitive ??
    focused.recipient.sensitive === true;
  const checkSameControlLabel = Boolean(
    gate.approvalConsumed &&
      focused.approvedBinding &&
      !focused.approvedBinding.sensitive &&
      focused.recipient.backendNodeId === focused.approvedBinding.backendNodeId,
  );

  const prepared = await prepareTypeInputSurface({
    ctx,
    deps,
    helpers,
    recipient: focused.recipient,
    pinnedDocGen: focused.pinnedDocGen,
    clearFirst,
    willDispatchInput,
    hasInspectFormControl,
    allowedSensitive,
    checkSameControlLabel,
    approvedBinding: focused.approvedBinding,
    focusedBinding: focused.focusedBinding,
    labelBaseline: gate.labelBaseline,
  });

  const inserted = await insertTypeText({
    ctx,
    deps,
    helpers,
    recipient: prepared.recipient,
    pinnedDocGen: focused.pinnedDocGen,
    text: params.text,
    codePoints,
    delayMs,
    submit,
    hasInspectFormControl,
    allowedSensitive,
    approvedBinding: focused.approvedBinding,
    focusedBinding: focused.focusedBinding,
    labelBaseline: prepared.labelBaseline,
  });

  let dialog = inserted.dialog;
  let dialogOpened = inserted.dialogOpened;
  let preActionNavState: PreActionNavState | undefined;

  if (submit && !dialogOpened) {
    preActionNavState = capturePreActionNavState(deps, ctx.tabId, liveDocGen);
    const submitted = await submitTypeWithEnter({
      ctx,
      deps,
      helpers,
      recipient: inserted.recipient,
      pinnedDocGen: focused.pinnedDocGen,
      hasInspectFormControl,
      allowedSensitive,
      checkSameControlLabel,
      codePointsLength: codePoints.length,
      approvedBinding: focused.approvedBinding,
      focusedBinding: focused.focusedBinding,
      labelBaseline: inserted.labelBaseline,
    });
    dialog = submitted.dialog;
    dialogOpened = submitted.dialogOpened;
  }

  const charsTyped = ctx.progress.charsTyped ?? 0;
  // Empty text without submit (either no-op or completed clearFirst) is confirmed.
  if (codePoints.length === 0 && !submit) {
    ctx.progress.confirmed = true;
    ctx.progress.phase = "confirmed";
  }

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizeType(charsTyped, { clearFirst, submit, dialogOpened }),
    {
      dialogOverride: dialogOpened ? dialog : undefined,
      includeSnapshot: params.includeSnapshot,
      allowNavigationFollow: submit,
      preActionNavState,
      authorityRevision: helpers.authorityRevision,
    },
  );

  return { value: { charsTyped }, delta };
}
