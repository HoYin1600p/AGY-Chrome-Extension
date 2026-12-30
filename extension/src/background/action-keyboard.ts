import type {
  DialogInfo,
  PressKeyInput,
  TypeInput,
} from "../shared/generated/protocol.js";
import { summarizePressKey, summarizeType } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  type HeldInputTracker,
  type PreparedApprovalTarget,
  assertApprovalLabelUnchanged,
  assertExplicitAriaLabelMatches,
  assertRecipientIdentityAndPolicy,
  assertRecipientMatchesApprovalBinding,
  buildPostActionDelta,
  delayWithAbort,
  dispatchWithDialogWitness,
  normalizeApprovalLabelForComparison,
  prepareApprovalTarget,
  readRecipientApprovalLabel,
  recipientToApprovalBinding,
  resolveLiveDocGen,
  runActionM4Gate,
  validateTypeDelayBudget,
  verifyPostGateRecipient,
} from "./action-dispatch.js";
import { performVerifiedClick } from "./action-pointer.js";
import {
  buildKeyChordSequence,
  buildSelectAllKeyEvents,
  detectPlatformIsMac,
  resolveKeyDefinition,
} from "./key-definitions.js";
import type {
  ExpectedExplicitAriaLabel,
  FormControlInspection,
  OperationContext,
  ValidatedRecipient,
  VerifySelectionOptions,
} from "./m3-ports.js";
import { REDACTED_MASK } from "./m4-constants.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { isTextInsertingKey } from "./policy-engine.js";

export interface TypeExecutionResult {
  readonly charsTyped: number;
}

type ExplicitLabelBaseline =
  | { readonly state: "unavailable" }
  | { readonly state: "captured"; readonly value: string | undefined };

async function inspectAndValidateFocusedKeyboardTarget(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  recipient: ValidatedRecipient,
  opts: {
    readonly phase: string;
    readonly allowedSensitive: boolean;
    readonly checkSameControlLabel: boolean;
    readonly approvedBinding: ResolvedTargetBinding | null;
    readonly labelBaseline: ExplicitLabelBaseline;
    readonly skipValue?: boolean;
  },
): Promise<{
  readonly ctrl: FormControlInspection;
  readonly nextBaseline: ExplicitLabelBaseline;
}> {
  const ctrl = await deps.actionTarget.inspectFormControl(
    ctx.tabId,
    recipient,
    ctx,
    opts.skipValue === false
      ? { deferRelease: true, skipEditableValue: true, skipLabelRedirect: true }
      : { deferRelease: true, skipValue: true, skipLabelRedirect: true },
  );
  const outcome: "not_started" | "unknown" = ctx.progress.mutatingDispatched
    ? "unknown"
    : "not_started";
  if (ctrl.isFocused === false) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `type target lost focus ${opts.phase}.`,
        outcome,
        false,
      ),
    );
  }
  if (ctrl.sensitive === true && !opts.allowedSensitive) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `Target became an unapproved sensitive control ${opts.phase}.`,
        outcome,
        false,
      ),
    );
  }
  let nextBaseline = opts.labelBaseline;
  if (opts.checkSameControlLabel && opts.approvedBinding) {
    assertExplicitAriaLabelMatches(
      opts.labelBaseline.state === "captured",
      opts.labelBaseline.state === "captured" ? opts.labelBaseline.value : undefined,
      ctrl.explicitAriaLabel,
      opts.approvedBinding,
      "type target",
      opts.phase,
      outcome,
    );
    if (opts.labelBaseline.state === "unavailable") {
      nextBaseline = { state: "captured", value: ctrl.explicitAriaLabel };
    }
  }
  return { ctrl, nextBaseline };
}

/**
 * Shared `clearFirst` sequence used by `browser_type` and `browser_fill_form`
 * text fields:
 * 1. `rawKeyDown` `KeyA` w/ platform modifier + `commands: ["selectAll"]` (no `text`).
 * 2. `keyUp` `KeyA` (no `text`, no `commands`).
 * 3. `verifyFullSelectionOwned` before destructive `Backspace`!
 * 4. `Backspace` `keyDown` + `keyUp`.
 */
export async function performClearFirst(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  heldInputs: HeldInputTracker,
  recipient: ValidatedRecipient,
  options: {
    currentValue?: string;
    readonly expectedExplicitAriaLabel?: ExpectedExplicitAriaLabel;
    readonly allowedSensitive?: boolean;
  } = {},
): Promise<void> {
  // Skip destructive Backspace when the control value is already known to be empty.
  if (options.currentValue === "") {
    return;
  }

  const isMac = deps.isMac ?? detectPlatformIsMac();
  const selectAll = buildSelectAllKeyEvents(isMac);

  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
  const releaseKeyA = heldInputs.trackKeyDown(ctx, selectAll.keyDown, false);
  ctx.progress.mutatingDispatched = true;
  ctx.progress.phase = "dispatched";

  await ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.dispatchKeyEvent",
    selectAll.keyDown as unknown as Record<string, unknown>,
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
  await ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.dispatchKeyEvent",
    selectAll.keyUp as unknown as Record<string, unknown>,
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
  releaseKeyA();

  const verifyOpts: VerifySelectionOptions | undefined =
    options.expectedExplicitAriaLabel !== undefined || options.allowedSensitive !== undefined
      ? {
          ...(options.expectedExplicitAriaLabel !== undefined
            ? { expectedExplicitAriaLabel: options.expectedExplicitAriaLabel }
            : {}),
          ...(options.allowedSensitive !== undefined
            ? { allowedSensitive: options.allowedSensitive }
            : {}),
        }
      : undefined;
  const ownsFullSelection = await deps.actionTarget.verifyFullSelectionOwned(
    ctx.tabId,
    recipient,
    ctx,
    verifyOpts,
  );
  if (!ownsFullSelection) {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        "Refusing to dispatch Backspace because the target editable does not own the full selection.",
        "unknown",
        false,
      ),
    );
  }

  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
  const backspaceDef = resolveKeyDefinition("Backspace");
  const backspaceDown = {
    type: "rawKeyDown" as const,
    key: backspaceDef.key,
    code: backspaceDef.code,
    windowsVirtualKeyCode: backspaceDef.windowsVirtualKeyCode,
    nativeVirtualKeyCode: backspaceDef.nativeVirtualKeyCode,
    modifiers: 0,
  };
  const backspaceUp = {
    type: "keyUp" as const,
    key: backspaceDef.key,
    code: backspaceDef.code,
    windowsVirtualKeyCode: backspaceDef.windowsVirtualKeyCode,
    nativeVirtualKeyCode: backspaceDef.nativeVirtualKeyCode,
    modifiers: 0,
  };

  const releaseBs = heldInputs.trackKeyDown(ctx, backspaceDown, false);
  await ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.dispatchKeyEvent",
    backspaceDown as unknown as Record<string, unknown>,
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
  await ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.dispatchKeyEvent",
    backspaceUp as unknown as Record<string, unknown>,
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
  releaseBs();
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
  let preparedTarget: PreparedApprovalTarget | undefined;
  let approvedBinding: ResolvedTargetBinding;
  let preFocusRecipient: ValidatedRecipient | undefined;
  let labelBaseline: ExplicitLabelBaseline = { state: "unavailable" };

  if (params.target) {
    preparedTarget = await prepareApprovalTarget(ctx, deps, lease, params.target, helpers, {
      force: false,
      allowLabelHit: true,
      overlayTag: "overlay:type-inspect",
    });
    approvedBinding = preparedTarget.approvedBinding;
  } else {
    const preFocus = await deps.actionTarget.resolveFocusedRecipient(
      ctx.tabId,
      liveDocGen,
      {
        requireEditable: false,
        expectedRecipient: null,
        expectedTarget: null,
      },
      ctx,
    );
    preFocusRecipient = preFocus;
    const focusLabel = await readRecipientApprovalLabel(ctx, preFocus);
    approvedBinding = recipientToApprovalBinding(preFocus, focusLabel);
  }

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

  if (
    approvalConsumed &&
    approvedBinding &&
    !approvedBinding.sensitive &&
    hasInspectFormControl
  ) {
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

interface FocusTypeRecipientOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly params: TypeInput;
  readonly lease: LeaseRecord;
  readonly helpers: ActionLaneHelpers;
  readonly liveDocGen: LeaseRecord["documentGeneration"];
  readonly preparedTarget: PreparedApprovalTarget | undefined;
  readonly approvedBinding: ResolvedTargetBinding | null;
  readonly approvalConsumed: boolean;
}

interface FocusTypeRecipientResult {
  readonly recipient: ValidatedRecipient;
  readonly approvedBinding: ResolvedTargetBinding | null;
  readonly focusedBinding: ResolvedTargetBinding | null;
  readonly pinnedDocGen: LeaseRecord["documentGeneration"];
}

async function focusAndResolveTypeRecipient(
  options: FocusTypeRecipientOptions,
): Promise<FocusTypeRecipientResult> {
  const { ctx, deps, params, lease, helpers, liveDocGen, preparedTarget, approvalConsumed } =
    options;
  let approvedBinding = options.approvedBinding;

  // Focus optional target cleanly (click does not act as the decisive witness for type).
  let clickedRecipient: ValidatedRecipient | null = null;
  if (params.target) {
    const clickRes = await performVerifiedClick(
      ctx,
      deps,
      helpers.heldInputs,
      helpers.requester,
      lease,
      params.target,
      {
        button: "left",
        clickCount: 1,
        force: false,
        allowLabelHit: true,
        decisiveWitness: false,
        preResolvedRecipient: preparedTarget?.preResolvedRecipient,
        preparedTarget,
        checkApprovalLabel: approvalConsumed,
      },
    );
    if (clickRes.dialogOpened) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          "A JavaScript dialog opened while focusing the target element.",
          "unknown",
          false,
          clickRes.dialog ? { dialogGeneration: clickRes.dialog.dialogGeneration } : undefined,
        ),
      );
    }
    clickedRecipient = clickRes.recipient;
    if (preparedTarget?.deferredOffscreen && clickedRecipient) {
      approvedBinding = verifyPostGateRecipient(clickedRecipient, preparedTarget, {
        force: false,
        outcome: "unknown",
        label: "type target",
      });
    } else if (approvedBinding && clickedRecipient.sensitive === true && !approvedBinding.sensitive) {
      ctx.progress.mutatingDispatched = true;
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          "Focus landed on an unapproved sensitive field after clicking target.",
          "unknown",
          false,
        ),
      );
    }
  }

  const expectedControlId =
    clickedRecipient?.associatedControlBackendNodeId ??
    clickedRecipient?.actionableOwnerBackendNodeId;
  let recipient = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    liveDocGen,
    expectedControlId !== undefined && clickedRecipient
      ? {
          requireEditable: true,
          expectedRecipient: {
            ...clickedRecipient,
            backendNodeId: expectedControlId,
          },
          allowAncestorMatch: false,
          expectedTarget: null,
        }
      : params.target?.type === "ref"
        ? {
            requireEditable: true,
            expectedTarget: params.target,
            expectedRecipient: null,
          }
        : params.target?.type === "coords"
          ? {
              requireEditable: true,
              expectedRecipient: clickedRecipient,
              allowAncestorMatch: true,
              expectedTarget: null,
            }
          : {
              requireEditable: true,
              expectedRecipient: null,
              expectedTarget: null,
            },
    ctx,
  );

  if (approvedBinding && recipient.sensitive === true && !approvedBinding.sensitive) {
    ctx.progress.mutatingDispatched = true;
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        "Focused element became an unapproved sensitive field before typing.",
        "unknown",
        false,
      ),
    );
  }

  // When clicking a coordinate child inside a contentEditable ancestor, initial focus
  // deliberately verifies the editable ancestor. Re-bind subsequent post-clear,
  // delayed-typing, and submit assertions to that verified focused recipient while
  // preserving approved sensitivity so escalation still aborts strictly.
  let focusedBinding: ResolvedTargetBinding | null = approvedBinding;
  if (
    approvedBinding &&
    expectedControlId === undefined &&
    params.target?.type === "coords" &&
    clickedRecipient &&
    recipient.backendNodeId !== clickedRecipient.backendNodeId
  ) {
    focusedBinding = {
      ...approvedBinding,
      backendNodeId: recipient.backendNodeId,
      origin: recipient.origin,
    };
  }

  await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
  ctx.assertActive();
  const pinnedDocGen = liveDocGen;
  ctx.assertDocumentGeneration?.(pinnedDocGen);

  if (focusedBinding && !params.target) {
    recipient = await deps.actionTarget.resolveFocusedRecipient(
      ctx.tabId,
      pinnedDocGen,
      {
        requireEditable: true,
        expectedRecipient: recipient,
      },
      ctx,
    );
    if (recipient.sensitive === true && !focusedBinding.sensitive) {
      ctx.progress.mutatingDispatched = true;
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          "Focus shifted to an unapproved sensitive field during focus emulation.",
          "unknown",
          false,
        ),
      );
    }
    assertRecipientMatchesApprovalBinding(
      recipient,
      focusedBinding,
      ctx.progress.mutatingDispatched ? "unknown" : "not_started",
      "focused target",
    );
    if (approvalConsumed) {
      await assertApprovalLabelUnchanged(
        ctx,
        recipient,
        focusedBinding,
        ctx.progress.mutatingDispatched ? "unknown" : "not_started",
        "focused target",
      );
    }
  }

  return { recipient, approvedBinding, focusedBinding, pinnedDocGen };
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

  if (clearFirst) {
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
    const expectedExplicitAriaLabel =
      checkSameControlLabel && approvedBinding
        ? labelBaseline.state === "captured"
          ? {
              ...(labelBaseline.value !== undefined ? { initial: labelBaseline.value } : {}),
              ...(approvedBinding.label !== undefined
                ? { approvedLabel: normalizeApprovalLabelForComparison(approvedBinding.label) }
                : {}),
            }
          : {
              ...(approvedBinding.label !== undefined
                ? { approvedLabel: normalizeApprovalLabelForComparison(approvedBinding.label) }
                : {}),
            }
        : undefined;
    await performClearFirst(ctx, deps, helpers.heldInputs, recipient, {
      currentValue,
      allowedSensitive,
      expectedExplicitAriaLabel,
    });
    // Revalidate focused leaf recipient after clearFirst before inserting text.
    recipient = await deps.actionTarget.resolveFocusedRecipient(
      ctx.tabId,
      pinnedDocGen,
      {
        requireEditable: true,
        expectedRecipient: recipient,
      },
      ctx,
    );
    if (focusedBinding) {
      assertRecipientMatchesApprovalBinding(
        recipient,
        focusedBinding,
        "unknown",
        "focused target",
      );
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
  } else if (willDispatchInput && hasInspectFormControl) {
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

async function insertTypeText(options: InsertTypeTextOptions): Promise<InsertTypeTextResult> {
  const {
    ctx,
    deps,
    helpers,
    pinnedDocGen,
    text,
    codePoints,
    delayMs,
    submit,
    hasInspectFormControl,
    allowedSensitive,
    approvedBinding,
    focusedBinding,
  } = options;
  let recipient = options.recipient;
  let labelBaseline = options.labelBaseline;
  let dialog: DialogInfo | null = null;
  let dialogOpened = false;

  if (delayMs === 0) {
    if (codePoints.length > 0) {
      assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
      if (!submit) {
        const witness = await dispatchWithDialogWitness(
          ctx,
          deps.dialogCoordinator,
          helpers.requester,
          () =>
            ctx.scopedCdp.sendCommand(
              { tabId: ctx.tabId },
              "Input.insertText",
              { text },
              ctx.getAttachmentGeneration(),
              ctx.signal,
            ),
          { markDecisive: true },
        );
        dialog = witness.dialog;
        dialogOpened = witness.dialogOpened;
      } else {
        ctx.progress.mutatingDispatched = true;
        ctx.progress.phase = "dispatched";
        await ctx.scopedCdp.sendCommand(
          { tabId: ctx.tabId },
          "Input.insertText",
          { text },
          ctx.getAttachmentGeneration(),
          ctx.signal,
        );
      }
      ctx.progress.charsTyped = codePoints.length;
      ctx.progress.stepsCompleted += 1;
    }
    return { recipient, labelBaseline, dialog, dialogOpened };
  }

  for (let i = 0; i < codePoints.length; i++) {
    ctx.assertActive();
    if (i > 0) {
      await ctx.trackRawOperation(
        "type_delay",
        () => delayWithAbort(delayMs, ctx.signal),
        { kind: "other" },
      );
      const freshRecipient = await deps.actionTarget.resolveFocusedRecipient(
        ctx.tabId,
        pinnedDocGen,
        {
          requireEditable: true,
          expectedRecipient: recipient,
        },
        ctx,
      );
      if (focusedBinding) {
        assertRecipientMatchesApprovalBinding(
          freshRecipient,
          focusedBinding,
          "unknown",
          "focused target",
        );
      } else if (freshRecipient.sensitive === true && recipient.sensitive !== true) {
        throw new PolicyError(
          makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            "Focused element became sensitive during delayed typing.",
            "unknown",
            false,
          ),
        );
      } else if (
        freshRecipient.frameId !== recipient.frameId ||
        freshRecipient.sessionId !== recipient.sessionId ||
        freshRecipient.sessionIncarnation !== recipient.sessionIncarnation ||
        freshRecipient.childDocRevision !== recipient.childDocRevision ||
        freshRecipient.backendNodeId !== recipient.backendNodeId
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Focused element changed during delayed typing.",
            "unknown",
            false,
          ),
        );
      }
      if (hasInspectFormControl) {
        const inspected = await inspectAndValidateFocusedKeyboardTarget(
          ctx,
          deps,
          freshRecipient,
          {
            phase: "during delayed typing",
            allowedSensitive,
            checkSameControlLabel: false,
            approvedBinding,
            labelBaseline,
            skipValue: true,
          },
        );
        labelBaseline = inspected.nextBaseline;
      }
      recipient = freshRecipient;
    }

    assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, recipient);
    const ch = codePoints[i]!;
    const isLastChar = i === codePoints.length - 1;
    if (isLastChar && !submit) {
      const witness = await dispatchWithDialogWitness(
        ctx,
        deps.dialogCoordinator,
        helpers.requester,
        () =>
          ctx.scopedCdp.sendCommand(
            { tabId: ctx.tabId },
            "Input.insertText",
            { text: ch },
            ctx.getAttachmentGeneration(),
            ctx.signal,
          ),
        { markDecisive: true },
      );
      dialog = witness.dialog;
      dialogOpened = witness.dialogOpened;
    } else {
      ctx.progress.mutatingDispatched = true;
      ctx.progress.phase = "dispatched";
      await ctx.scopedCdp.sendCommand(
        { tabId: ctx.tabId },
        "Input.insertText",
        { text: ch },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );
    }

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
    {
      requireEditable: true,
      expectedRecipient: options.recipient,
    },
    ctx,
  );
  if (focusedBinding) {
    assertRecipientMatchesApprovalBinding(
      submitRecipient,
      focusedBinding,
      ctx.progress.mutatingDispatched ? "unknown" : "not_started",
      "focused target",
    );
  } else if (submitRecipient.sensitive === true && options.recipient.sensitive !== true) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        "Focused element became sensitive before submit.",
        ctx.progress.mutatingDispatched ? "unknown" : "not_started",
        false,
      ),
    );
  }
  if (hasInspectFormControl) {
    await inspectAndValidateFocusedKeyboardTarget(
      ctx,
      deps,
      submitRecipient,
      {
        phase: "before submit",
        allowedSensitive,
        checkSameControlLabel: checkSameControlLabel && codePointsLength === 0,
        approvedBinding,
        labelBaseline,
        skipValue: true,
      },
    );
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
    () =>
      ctx.scopedCdp.sendCommand(
        { tabId: ctx.tabId },
        "Input.dispatchKeyEvent",
        enterDown.payload as unknown as Record<string, unknown>,
        ctx.getAttachmentGeneration(),
        ctx.signal,
      ),
    { markDecisive: true },
  );
  ctx.progress.stepsCompleted += 1;

  if (!witness.dialogOpened && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchKeyEvent",
      enterUp.payload as unknown as Record<string, unknown>,
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );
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
  const gate = helpers.m4Gate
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
        labelBaseline: { state: "unavailable" } as ExplicitLabelBaseline,
      };

  const focused = await focusAndResolveTypeRecipient({
    ctx,
    deps,
    params,
    lease,
    helpers,
    liveDocGen,
    preparedTarget: gate.preparedTarget,
    approvedBinding: gate.approvedBinding,
    approvalConsumed: gate.approvalConsumed,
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

  if (submit && !dialogOpened) {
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
    { dialogOverride: dialogOpened ? dialog : undefined },
  );

  return {
    value: { charsTyped },
    delta,
  };
}

export async function executePressKey(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: PressKeyInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<Record<string, never>>> {
  const isMac = deps.isMac ?? detectPlatformIsMac();
  const chordSteps = buildKeyChordSequence(params.key, params.modifiers, { isMac });
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const textInsertingKey = isTextInsertingKey(params.key, params.modifiers);

  // Stage 1 (M4): Pre-click / pre-focus-emulation side-effect-free approval gate.
  let preparedTarget: PreparedApprovalTarget | undefined;
  let approvedBinding: ResolvedTargetBinding | null = null;
  let approvalConsumed = false;
  if (helpers.m4Gate) {
    if (params.target) {
      preparedTarget = await prepareApprovalTarget(ctx, deps, lease, params.target, helpers, {
        force: false,
        allowLabelHit: true,
        overlayTag: "overlay:press-key-inspect",
      });
      approvedBinding = preparedTarget.approvedBinding;
    } else {
      const preFocus = await deps.actionTarget.resolveFocusedRecipient(
        ctx.tabId,
        liveDocGen,
        {
          requireEditable: false,
          expectedRecipient: null,
          expectedTarget: null,
        },
        ctx,
      );
      const focusLabel = await readRecipientApprovalLabel(ctx, preFocus);
      approvedBinding = recipientToApprovalBinding(preFocus, focusLabel);
    }
    approvalConsumed = await runActionM4Gate(ctx, deps, lease, helpers, {
      commandName: "browser_press_key",
      params,
      resolvedTargets: [approvedBinding],
      sensitive: approvedBinding.sensitive,
      textInsertingKey,
      summary: summarizePressKey(params.key, params.modifiers ?? undefined, false),
      actionDescription:
        approvedBinding.sensitive && textInsertingKey
          ? `Press text-inserting key on sensitive field (${approvedBinding.label ?? approvedBinding.frameId})`
          : approvedBinding.label
            ? `${summarizePressKey(params.key, params.modifiers ?? undefined, false)} on ${approvedBinding.label}`
            : summarizePressKey(params.key, params.modifiers ?? undefined, false),
      maskedFields:
        approvedBinding.sensitive && textInsertingKey ? { key: REDACTED_MASK } : undefined,
    });
  }

  let clickedRecipient: ValidatedRecipient | null = null;
  if (params.target) {
    const clickRes = await performVerifiedClick(
      ctx,
      deps,
      helpers.heldInputs,
      helpers.requester,
      lease,
      params.target,
      {
        button: "left",
        clickCount: 1,
        force: false,
        allowLabelHit: true,
        decisiveWitness: false,
        preResolvedRecipient: preparedTarget?.preResolvedRecipient,
        preparedTarget,
        checkApprovalLabel: approvalConsumed,
      },
    );
    if (clickRes.dialogOpened) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          "A JavaScript dialog opened while focusing the target element.",
          "unknown",
          false,
          clickRes.dialog ? { dialogGeneration: clickRes.dialog.dialogGeneration } : undefined,
        ),
      );
    }
    clickedRecipient = clickRes.recipient;
    if (preparedTarget?.deferredOffscreen && clickedRecipient) {
      approvedBinding = verifyPostGateRecipient(clickedRecipient, preparedTarget, {
        force: false,
        outcome: "unknown",
        label: "pressKey target",
      });
    } else if (
      approvedBinding &&
      textInsertingKey &&
      clickedRecipient.sensitive === true &&
      !approvedBinding.sensitive
    ) {
      ctx.progress.mutatingDispatched = true;
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          "Focus landed on an unapproved sensitive field after clicking target.",
          "unknown",
          false,
        ),
      );
    }
  }

  const expectedControlId =
    clickedRecipient?.associatedControlBackendNodeId ??
    clickedRecipient?.actionableOwnerBackendNodeId;
  let focusedRecipient = await deps.actionTarget.resolveFocusedRecipient(
    ctx.tabId,
    liveDocGen,
    expectedControlId !== undefined && clickedRecipient
      ? {
          requireEditable: false,
          expectedRecipient: {
            ...clickedRecipient,
            backendNodeId: expectedControlId,
          },
          allowAncestorMatch: false,
          expectedTarget: null,
        }
      : params.target?.type === "ref"
        ? {
            requireEditable: false,
            expectedTarget: params.target,
            expectedRecipient: null,
          }
        : params.target?.type === "coords"
          ? {
              requireEditable: false,
              expectedRecipient: clickedRecipient,
              allowAncestorMatch: true,
              expectedTarget: null,
            }
          : {
              requireEditable: false,
              expectedRecipient: null,
              expectedTarget: null,
            },
    ctx,
  );

  if (
    approvedBinding &&
    textInsertingKey &&
    focusedRecipient.sensitive === true &&
    !approvedBinding.sensitive
  ) {
    ctx.progress.mutatingDispatched = true;
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        "Focused element became an unapproved sensitive field before key dispatch.",
        "unknown",
        false,
      ),
    );
  }

  let focusedKeyBinding: ResolvedTargetBinding | null = approvedBinding;
  if (
    approvedBinding &&
    expectedControlId === undefined &&
    params.target?.type === "coords" &&
    clickedRecipient &&
    focusedRecipient.backendNodeId !== clickedRecipient.backendNodeId
  ) {
    focusedKeyBinding = {
      ...approvedBinding,
      backendNodeId: focusedRecipient.backendNodeId,
      origin: focusedRecipient.origin,
    };
  }

  await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
  ctx.assertActive();

  if (focusedKeyBinding && !params.target) {
    focusedRecipient = await deps.actionTarget.resolveFocusedRecipient(
      ctx.tabId,
      liveDocGen,
      {
        requireEditable: false,
        expectedRecipient: focusedRecipient,
      },
      ctx,
    );
    if (
      textInsertingKey &&
      focusedRecipient.sensitive === true &&
      !focusedKeyBinding.sensitive
    ) {
      ctx.progress.mutatingDispatched = true;
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          "Focus shifted to an unapproved sensitive field during focus emulation.",
          "unknown",
          false,
        ),
      );
    }
    assertRecipientMatchesApprovalBinding(
      focusedRecipient,
      focusedKeyBinding,
      ctx.progress.mutatingDispatched ? "unknown" : "not_started",
      "focused target",
    );
    if (approvalConsumed) {
      await assertApprovalLabelUnchanged(
        ctx,
        focusedRecipient,
        focusedKeyBinding,
        ctx.progress.mutatingDispatched ? "unknown" : "not_started",
        "focused target",
      );
    }
  }

  const heldReleases = new Map<string, () => void>();
  let dialog: DialogInfo | null = null;
  let dialogOpened = false;
  let dispatchedModifier = false;

  for (const step of chordSteps) {
    ctx.assertActive();
    const keyId = `${step.isModifier ? "mod" : "key"}:${step.payload.code || step.payload.key}`;

    if (step.type === "keyDown" || step.type === "rawKeyDown") {
      if (step.isMainKey && dispatchedModifier) {
        const postModRecipient = await deps.actionTarget.resolveFocusedRecipient(
          ctx.tabId,
          liveDocGen,
          {
            requireEditable: false,
            expectedRecipient: focusedRecipient,
          },
          ctx,
        );
        if (focusedKeyBinding) {
          assertRecipientMatchesApprovalBinding(
            postModRecipient,
            focusedKeyBinding,
            "unknown",
            "focused target",
          );
          if (approvalConsumed && !params.target) {
            await assertApprovalLabelUnchanged(
              ctx,
              postModRecipient,
              focusedKeyBinding,
              "unknown",
              "focused target",
            );
          }
        } else if (
          textInsertingKey &&
          postModRecipient.sensitive === true &&
          focusedRecipient.sensitive !== true
        ) {
          throw new PolicyError(
            makeProtocolError(
              "ACTION_DENIED_BY_POLICY",
              "Focus shifted to an unapproved sensitive field after modifier press.",
              "unknown",
              false,
            ),
          );
        }
      }
      assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, focusedRecipient);

      const release = helpers.heldInputs.trackKeyDown(ctx, step.payload, step.isModifier);
      heldReleases.set(keyId, release);

      if (step.isMainKey) {
        const witness = await dispatchWithDialogWitness(
          ctx,
          deps.dialogCoordinator,
          helpers.requester,
          () =>
            ctx.scopedCdp.sendCommand(
              { tabId: ctx.tabId },
              "Input.dispatchKeyEvent",
              step.payload as unknown as Record<string, unknown>,
              ctx.getAttachmentGeneration(),
              ctx.signal,
            ),
          { markDecisive: true },
        );
        dialog = witness.dialog;
        dialogOpened = witness.dialogOpened;
        ctx.progress.stepsCompleted += 1;

        if (dialogOpened) {
          // Leave main key and modifiers tracked for deferred cleanup after dialog closes.
          break;
        }
      } else {
        ctx.progress.mutatingDispatched = true;
        ctx.progress.phase = "dispatched";
        dispatchedModifier = true;
        await ctx.scopedCdp.sendCommand(
          { tabId: ctx.tabId },
          "Input.dispatchKeyEvent",
          step.payload as unknown as Record<string, unknown>,
          ctx.getAttachmentGeneration(),
          ctx.signal,
        );
        ctx.progress.stepsCompleted += 1;
      }
    } else {
      await ctx.scopedCdp.sendCommand(
        { tabId: ctx.tabId },
        "Input.dispatchKeyEvent",
        step.payload as unknown as Record<string, unknown>,
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );
      const release = heldReleases.get(keyId);
      if (release) {
        release();
        heldReleases.delete(keyId);
      }
    }
  }

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizePressKey(params.key, params.modifiers ?? undefined, dialogOpened),
    { dialogOverride: dialogOpened ? dialog : undefined },
  );

  return {
    value: {},
    delta,
  };
}
