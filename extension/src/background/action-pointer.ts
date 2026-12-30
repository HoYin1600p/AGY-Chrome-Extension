import type {
  ClickInput,
  CoordinatePoint,
  DialogInfo,
  MouseButton,
  PointerInput,
} from "../shared/generated/protocol.js";
import { summarizeClick, summarizePointer } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  type HeldInputTracker,
  type PreparedApprovalTarget,
  acquireActionOverlaySuppression,
  assertApprovalLabelUnchanged,
  assertRecipientIdentityAndPolicy,
  assertRecipientMatchesApprovalBinding,
  buildPostActionDelta,
  buttonToButtonsMask,
  dispatchWithDialogWitness,
  prepareApprovalTarget,
  resolveLiveDocGen,
  runActionM4Gate,
  verifyPostGateRecipient,
} from "./action-dispatch.js";
import {
  buildKeyChordSequence,
  modifiersToBitmask,
  normalizeModifiers,
} from "./key-definitions.js";
import type {
  OperationContext,
  RequesterContext,
  ValidatedRecipient,
} from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";

const DEFAULT_DRAG_STEPS = 10;

export interface ClickExecutionResult {
  readonly hitPoint: CoordinatePoint;
}

export interface PointerExecutionResult {
  readonly startPoint: CoordinatePoint;
  readonly endPoint: CoordinatePoint | null;
}

async function pressModifiers(
  ctx: OperationContext,
  heldInputs: HeldInputTracker,
  modifiers: readonly ("alt" | "control" | "meta" | "shift")[],
  expectedDocGen?: string,
): Promise<Array<{ payload: Record<string, unknown>; release: () => void }>> {
  const pressed: Array<{ payload: Record<string, unknown>; release: () => void }> = [];
  if (modifiers.length === 0) {
    return pressed;
  }
  const modDowns = modifiers.map((mod) => {
    const single = buildKeyChordSequence(
      mod === "alt" ? "Alt" : mod === "control" ? "Control" : mod === "meta" ? "Meta" : "Shift",
      [],
    );
    return single[0]!;
  });
  let runningMask = 0;
  for (let i = 0; i < modDowns.length; i++) {
    ctx.assertActive();
    if (expectedDocGen !== undefined) {
      ctx.assertDocumentGeneration?.(expectedDocGen);
    }
    const step = modDowns[i]!;
    runningMask |= step.modifiersMask;
    const payload = { ...step.payload, modifiers: runningMask };
    const release = heldInputs.trackKeyDown(ctx, payload, true);
    ctx.progress.mutatingDispatched = true;
    ctx.progress.phase = "dispatched";
    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchKeyEvent",
      payload as unknown as Record<string, unknown>,
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );
    pressed.push({
      payload: {
        type: "keyUp",
        key: payload.key,
        code: payload.code,
        windowsVirtualKeyCode: payload.windowsVirtualKeyCode,
        nativeVirtualKeyCode: payload.nativeVirtualKeyCode,
        modifiers: runningMask & ~step.modifiersMask,
        ...(payload.location !== undefined ? { location: payload.location } : {}),
      },
      release,
    });
  }
  return pressed;
}

async function releaseModifiersReversed(
  ctx: OperationContext,
  pressed: Array<{ payload: Record<string, unknown>; release: () => void }>,
): Promise<void> {
  for (let i = pressed.length - 1; i >= 0; i--) {
    const entry = pressed[i]!;
    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchKeyEvent",
      entry.payload,
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );
    entry.release();
  }
}

/**
 * Shared click sequence used by `browser_click`, `action-keyboard` focus, and
 * `action-form` checkbox/radio/submit clicks.
 *
 * Order: resolve -> optional scroll -> 2 matching measurements -> hit-test ->
 * `mouseMoved` -> re-hit-test -> `mousePressed` (1..=3) -> `mouseReleased`
 * (decisive witness).
 */
export async function performVerifiedClick(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  heldInputs: HeldInputTracker,
  requester: RequesterContext,
  lease: LeaseRecord,
  target: ClickInput["target"],
  options: {
    button?: MouseButton;
    clickCount?: number;
    modifiers?: ClickInput["modifiers"];
    force?: boolean;
    allowLabelHit?: boolean;
    decisiveWitness?: boolean;
    preResolvedRecipient?: ValidatedRecipient;
    preparedTarget?: PreparedApprovalTarget;
    approvedBinding?: ResolvedTargetBinding;
    checkApprovalLabel?: boolean;
  } = {},
): Promise<{
  hitPoint: CoordinatePoint;
  dialog: DialogInfo | null;
  dialogOpened: boolean;
  recipient: ValidatedRecipient;
}> {
  const button: MouseButton = options.button ?? "left";
  const clickCount = options.clickCount ?? 1;
  const modifiers = normalizeModifiers(options.modifiers);
  const modMask = modifiersToBitmask(modifiers);
  const buttonsMask = buttonToButtonsMask(button);
  const force = Boolean(options.force);
  const allowLabelHit = options.allowLabelHit ?? true;
  const decisiveWitness = options.decisiveWitness !== false;

  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const releaseOverlay = await acquireActionOverlaySuppression(
    ctx,
    deps,
    `overlay:click:${ctx.tabId}`,
  );
  let dialog: DialogInfo | null = null;
  let dialogOpened = false;
  let hitPoint: CoordinatePoint;
  let latestRecipient: ValidatedRecipient;

  try {
    const reusedRecipient =
      options.preResolvedRecipient ?? options.preparedTarget?.preResolvedRecipient;
    let recipient =
      reusedRecipient ??
      (await deps.actionTarget.resolvePointerTarget(
        ctx.tabId,
        liveDocGen,
        target,
        {
          force,
          allowScroll: target.type === "ref",
          allowLabelHit,
        },
        ctx,
      ));

    let effectiveBinding = options.preparedTarget?.approvedBinding ?? options.approvedBinding;
    if (options.preparedTarget) {
      effectiveBinding = verifyPostGateRecipient(recipient, options.preparedTarget, {
        force,
        outcome: "not_started",
        label: "click target",
      });
    } else if (options.approvedBinding) {
      assertRecipientMatchesApprovalBinding(
        recipient,
        options.approvedBinding,
        "not_started",
        "click target",
      );
    }

    if (reusedRecipient) {
      recipient = await deps.actionTarget.revalidatePointerTarget(
        ctx.tabId,
        recipient,
        {
          force,
          allowScroll: false,
          allowLabelHit,
        },
        ctx,
      );
      if (effectiveBinding) {
        assertRecipientMatchesApprovalBinding(
          recipient,
          effectiveBinding,
          "not_started",
          "click target",
        );
      }
    }

    if (!recipient.point) {
      throw new PolicyError(
        makeProtocolError(
          "ELEMENT_NOT_VISIBLE",
          "Target element does not have a valid hit point.",
          "not_started",
          false,
        ),
      );
    }

    await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
    ctx.assertActive();

    // Revalidate after focus emulation (before emitting mouseMoved).
    const postFocusRecipient = await deps.actionTarget.revalidatePointerTarget(
      ctx.tabId,
      recipient,
      {
        force,
        allowScroll: false,
        allowLabelHit,
      },
      ctx,
    );
    if (!postFocusRecipient.point) {
      throw new PolicyError(
        makeProtocolError(
          "ELEMENT_NOT_VISIBLE",
          "Target element lost its valid hit point after focus emulation.",
          "not_started",
          false,
        ),
      );
    }
    if (effectiveBinding) {
      assertRecipientMatchesApprovalBinding(
        postFocusRecipient,
        effectiveBinding,
        "not_started",
        "click target",
      );
      if (options.checkApprovalLabel === true) {
        await assertApprovalLabelUnchanged(
          ctx,
          postFocusRecipient,
          effectiveBinding,
          "not_started",
          "click target",
        );
      }
    }
    recipient = postFocusRecipient;

    // Positioning mouseMoved (root session only).
    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x: recipient.point!.x,
        y: recipient.point!.y,
        button: "none",
        buttons: 0,
        modifiers: modMask,
      },
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );

    // Mandatory re-hit-test AFTER mouseMoved (catches hover-triggered occlusion/shift).
    const revalidated = await deps.actionTarget.revalidatePointerTarget(
      ctx.tabId,
      recipient,
      {
        force,
        allowScroll: false,
        allowLabelHit,
      },
      ctx,
    );

    if (!revalidated.point) {
      throw new PolicyError(
        makeProtocolError(
          "ELEMENT_NOT_VISIBLE",
          "Target element lost its valid hit point during re-hit-test.",
          "not_started",
          false,
        ),
      );
    }

    if (effectiveBinding) {
      assertRecipientMatchesApprovalBinding(
        revalidated,
        effectiveBinding,
        "not_started",
        "click target",
      );
    }

    hitPoint = revalidated.point;
    latestRecipient = revalidated;
    const pressedMods = await pressModifiers(
      ctx,
      heldInputs,
      modifiers,
      latestRecipient.documentGeneration,
    );

    for (let i = 1; i <= clickCount; i++) {
      ctx.assertActive();
      if (i > 1 || (i === 1 && pressedMods.length > 0)) {
        // Re-hit-test target after modifier press or between multi-clicks.
        const nextValidated = await deps.actionTarget.revalidatePointerTarget(
          ctx.tabId,
          latestRecipient,
          {
            force,
            allowScroll: false,
            allowLabelHit,
          },
          ctx,
        );
        if (!nextValidated.point) {
          throw new PolicyError(
            makeProtocolError(
              "ELEMENT_NOT_VISIBLE",
              i === 1
                ? "Target element lost its valid hit point after modifier press."
                : "Target element lost its valid hit point between clicks.",
              "unknown",
              false,
            ),
          );
        }
        if (effectiveBinding) {
          assertRecipientMatchesApprovalBinding(
            nextValidated,
            effectiveBinding,
            ctx.progress.mutatingDispatched ? "unknown" : "not_started",
            "click target",
          );
        }
        latestRecipient = nextValidated;
        hitPoint = nextValidated.point;
      }
      assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, latestRecipient);
      const releaseBtn = heldInputs.trackMouseButtonDown(
        ctx,
        button,
        hitPoint.x,
        hitPoint.y,
        modMask,
      );
      ctx.progress.mutatingDispatched = true;
      ctx.progress.phase = "dispatched";

      await ctx.scopedCdp.sendCommand(
        { tabId: ctx.tabId },
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          x: hitPoint.x,
          y: hitPoint.y,
          button,
          buttons: buttonsMask,
          clickCount: i,
          modifiers: modMask,
        },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );

      const isFinalClick = i === clickCount;
      if (isFinalClick && decisiveWitness) {
        const witness = await dispatchWithDialogWitness(
          ctx,
          deps.dialogCoordinator,
          requester,
          () =>
            ctx.scopedCdp.sendCommand(
              { tabId: ctx.tabId },
              "Input.dispatchMouseEvent",
              {
                type: "mouseReleased",
                x: hitPoint.x,
                y: hitPoint.y,
                button,
                buttons: 0,
                clickCount: i,
                modifiers: modMask,
              },
              ctx.getAttachmentGeneration(),
              ctx.signal,
            ),
          { markDecisive: true },
        );
        releaseBtn();
        dialog = witness.dialog;
        dialogOpened = witness.dialogOpened;
      } else {
        await ctx.scopedCdp.sendCommand(
          { tabId: ctx.tabId },
          "Input.dispatchMouseEvent",
          {
            type: "mouseReleased",
            x: hitPoint.x,
            y: hitPoint.y,
            button,
            buttons: 0,
            clickCount: i,
            modifiers: modMask,
          },
          ctx.getAttachmentGeneration(),
          ctx.signal,
        );
        releaseBtn();
      }

      ctx.progress.stepsCompleted += 1;
      if (dialogOpened) {
        // Leave held modifiers registered for deferred cleanup after dialog closes.
        return { hitPoint, dialog, dialogOpened, recipient: latestRecipient };
      }
    }

    if (pressedMods.length > 0 && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
      await releaseModifiersReversed(ctx, pressedMods);
    }

    return { hitPoint, dialog, dialogOpened, recipient: latestRecipient };
  } finally {
    if (!dialogOpened) {
      releaseOverlay();
    }
  }
}

export async function executeClick(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: ClickInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<ClickExecutionResult>> {
  const button: MouseButton = params.button ?? "left";
  const clickCount = params.clickCount ?? 1;

  let preparedTarget: PreparedApprovalTarget | undefined;
  let approvalConsumed = false;
  if (helpers.m4Gate) {
    preparedTarget = await prepareApprovalTarget(ctx, deps, lease, params.target, helpers, {
      force: params.force ?? false,
      allowLabelHit: true,
      overlayTag: "overlay:click-inspect",
    });
    const approvedBinding = preparedTarget.approvedBinding;
    approvalConsumed = await runActionM4Gate(ctx, deps, lease, helpers, {
      commandName: "browser_click",
      params,
      resolvedTargets: [approvedBinding],
      sensitive: approvedBinding.sensitive,
      summary: summarizeClick(button, clickCount, false),
      actionDescription: `Click (${button}${clickCount > 1 ? ` x${clickCount}` : ""}) on ${approvedBinding.label ?? approvedBinding.frameId}`,
    });
  }

  const result = await performVerifiedClick(
    ctx,
    deps,
    helpers.heldInputs,
    helpers.requester,
    lease,
    params.target,
    {
      button,
      clickCount,
      modifiers: params.modifiers,
      force: params.force ?? false,
      allowLabelHit: true,
      decisiveWitness: true,
      preResolvedRecipient: preparedTarget?.preResolvedRecipient,
      preparedTarget,
      checkApprovalLabel: approvalConsumed,
    },
  );

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizeClick(button, clickCount, result.dialogOpened),
    { dialogOverride: result.dialogOpened ? result.dialog : undefined },
  );

  return {
    value: { hitPoint: result.hitPoint },
    delta,
  };
}

interface PointerApprovalState {
  readonly startPrepared?: PreparedApprovalTarget;
  readonly endPrepared?: PreparedApprovalTarget;
  readonly startBinding?: ResolvedTargetBinding;
  readonly endBinding?: ResolvedTargetBinding;
  readonly approvalConsumed: boolean;
}

interface RevalidatePointerTargetOptions {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly recipient: ValidatedRecipient;
  readonly binding?: ResolvedTargetBinding;
  readonly approvalConsumed?: boolean;
  readonly checkLabel?: boolean;
  readonly outcome: "not_started" | "unknown";
  readonly label: string;
  readonly missingPointMessage: string;
}

interface PointerActionExecutionParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly params: PointerInput;
  readonly lease: LeaseRecord;
  readonly helpers: ActionLaneHelpers;
  readonly liveDocGen: string;
  readonly modifiers: readonly ("alt" | "control" | "meta" | "shift")[];
  readonly modMask: number;
  readonly approval: PointerApprovalState;
}

interface PointerActionExecutionOutcome {
  readonly result: ActionRunResult<PointerExecutionResult>;
  readonly dialogOpened: boolean;
}

interface ResolvedDragEndpoints {
  readonly startRevalidated: ValidatedRecipient;
  readonly endRecipient: ValidatedRecipient;
  readonly startPoint: CoordinatePoint;
  readonly endPoint: CoordinatePoint;
  readonly startBinding?: ResolvedTargetBinding;
  readonly endBinding?: ResolvedTargetBinding;
}

interface DispatchInterceptedDropParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly helpers: ActionLaneHelpers;
  readonly finalEnd: ValidatedRecipient;
  readonly endRecipient: ValidatedRecipient;
  readonly endBinding?: ResolvedTargetBinding;
  readonly activeEndPoint: CoordinatePoint;
  readonly dragDataToDispatch: Record<string, unknown>;
  readonly modMask: number;
  readonly onDropDispatched: () => void;
}

async function preparePointerApproval(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: PointerInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<PointerApprovalState> {
  if (!helpers.m4Gate) {
    return { approvalConsumed: false };
  }
  const startPrepared = await prepareApprovalTarget(ctx, deps, lease, params.target, helpers, {
    force: false,
    allowLabelHit: true,
    overlayTag: "overlay:pointer-inspect-start",
  });
  const startBinding = startPrepared.approvedBinding;
  let endPrepared: PreparedApprovalTarget | undefined;
  let endBinding: ResolvedTargetBinding | undefined;
  if (params.action === "drag" && params.endTarget) {
    endPrepared = await prepareApprovalTarget(ctx, deps, lease, params.endTarget, helpers, {
      force: false,
      allowLabelHit: true,
      overlayTag: "overlay:pointer-inspect-end",
    });
    endBinding = endPrepared.approvedBinding;
  }
  const bindings = endBinding ? [startBinding, endBinding] : [startBinding];
  const approvalConsumed = await runActionM4Gate(ctx, deps, lease, helpers, {
    commandName: "browser_pointer",
    params,
    resolvedTargets: bindings,
    sensitive: bindings.some((b) => b.sensitive),
    summary: summarizePointer(params.action, { steps: params.steps ?? undefined }),
    actionDescription:
      params.action === "drag"
        ? `Drag pointer across ${bindings.length} target(s)`
        : `${params.action} pointer on ${startBinding.label ?? startBinding.frameId}`,
  });
  return { startPrepared, endPrepared, startBinding, endBinding, approvalConsumed };
}

async function revalidatePointerWithBinding(
  options: RevalidatePointerTargetOptions,
): Promise<ValidatedRecipient> {
  const {
    ctx,
    deps,
    recipient,
    binding,
    approvalConsumed,
    checkLabel,
    outcome,
    label,
    missingPointMessage,
  } = options;
  const validated = await deps.actionTarget.revalidatePointerTarget(
    ctx.tabId,
    recipient,
    { force: false, allowScroll: false, allowLabelHit: true },
    ctx,
  );
  if (!validated.point) {
    throw new PolicyError(
      makeProtocolError("ELEMENT_NOT_VISIBLE", missingPointMessage, outcome, false),
    );
  }
  if (binding) {
    assertRecipientMatchesApprovalBinding(validated, binding, outcome, label);
    if (checkLabel && approvalConsumed) {
      await assertApprovalLabelUnchanged(ctx, validated, binding, outcome, label);
    }
  }
  return validated;
}

async function executeHoverOrMove(
  options: PointerActionExecutionParams,
): Promise<PointerActionExecutionOutcome> {
  const { ctx, deps, params, lease, helpers, liveDocGen, modifiers, modMask, approval } = options;
  const { startPrepared, approvalConsumed } = approval;
  let { startBinding } = approval;

  const reusedStart = startPrepared?.preResolvedRecipient;
  const initialRecipient =
    reusedStart ??
    (await deps.actionTarget.resolvePointerTarget(
      ctx.tabId,
      liveDocGen,
      params.target,
      { force: false, allowScroll: params.target.type === "ref", allowLabelHit: true },
      ctx,
    ));
  if (!initialRecipient.point) {
    throw new PolicyError(
      makeProtocolError(
        "ELEMENT_NOT_VISIBLE",
        "Pointer target does not have a valid hit point.",
        "not_started",
        false,
      ),
    );
  }
  if (startPrepared) {
    startBinding = verifyPostGateRecipient(initialRecipient, startPrepared, {
      force: false,
      outcome: "not_started",
      label: "pointer target",
    });
  }

  let recipient = initialRecipient;
  if (reusedStart) {
    recipient = await revalidatePointerWithBinding({
      ctx,
      deps,
      recipient: initialRecipient,
      binding: startBinding,
      outcome: "not_started",
      label: "pointer target",
      missingPointMessage: "Pointer target lost its valid hit point before dispatch.",
    });
  }

  await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
  ctx.assertActive();

  // Revalidate after focus emulation (before pressing modifiers or moving pointer).
  recipient = await revalidatePointerWithBinding({
    ctx,
    deps,
    recipient,
    binding: startBinding,
    approvalConsumed,
    checkLabel: true,
    outcome: "not_started",
    label: "pointer target",
    missingPointMessage: "Pointer target lost its valid hit point before dispatch.",
  });

  const pressedMods = await pressModifiers(
    ctx,
    helpers.heldInputs,
    modifiers,
    recipient.documentGeneration,
  );
  ctx.assertDocumentGeneration?.(recipient.documentGeneration);
  if (pressedMods.length > 0) {
    recipient = await revalidatePointerWithBinding({
      ctx,
      deps,
      recipient,
      binding: startBinding,
      approvalConsumed,
      checkLabel: true,
      outcome: ctx.progress.mutatingDispatched ? "unknown" : "not_started",
      label: "pointer target",
      missingPointMessage: "Pointer target lost its valid hit point before dispatch.",
    });
  }
  const witness = await dispatchWithDialogWitness(
    ctx,
    deps.dialogCoordinator,
    helpers.requester,
    () =>
      ctx.scopedCdp.sendCommand(
        { tabId: ctx.tabId },
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          x: recipient.point!.x,
          y: recipient.point!.y,
          button: "none",
          buttons: 0,
          modifiers: modMask,
        },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      ),
    { markDecisive: true },
  );
  ctx.progress.stepsCompleted += 1;

  if (!witness.dialogOpened && pressedMods.length > 0 && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
    await releaseModifiersReversed(ctx, pressedMods);
  }

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizePointer(params.action, { dialogOpened: witness.dialogOpened }),
    { dialogOverride: witness.dialogOpened ? witness.dialog : undefined },
  );

  return {
    result: {
      value: { startPoint: recipient.point!, endPoint: null },
      delta,
    },
    dialogOpened: witness.dialogOpened,
  };
}

async function resolveDragEndpoints(
  options: Pick<PointerActionExecutionParams, "ctx" | "deps" | "params" | "liveDocGen" | "approval">,
): Promise<ResolvedDragEndpoints> {
  const { ctx, deps, params, liveDocGen, approval } = options;
  const { startPrepared, endPrepared } = approval;
  let { startBinding, endBinding } = approval;
  const endTarget = params.endTarget!;

  const startInitial =
    startPrepared?.preResolvedRecipient ??
    (await deps.actionTarget.resolvePointerTarget(
      ctx.tabId,
      liveDocGen,
      params.target,
      { force: false, allowScroll: params.target.type === "ref", allowLabelHit: true },
      ctx,
    ));
  if (startPrepared) {
    startBinding = verifyPostGateRecipient(startInitial, startPrepared, {
      force: false,
      outcome: "not_started",
      label: "drag start target",
    });
  }
  const reusedEnd =
    startPrepared?.deferredOffscreen === true
      ? undefined
      : endPrepared?.preResolvedRecipient;
  let endRecipient =
    reusedEnd ??
    (await deps.actionTarget.resolvePointerTarget(
      ctx.tabId,
      liveDocGen,
      endTarget,
      { force: false, allowScroll: false, allowLabelHit: true },
      ctx,
    ));
  if (endPrepared) {
    endBinding = verifyPostGateRecipient(endRecipient, endPrepared, {
      force: false,
      outcome: "not_started",
      label: "drag end target",
    });
  }
  if (reusedEnd) {
    endRecipient = await deps.actionTarget.revalidatePointerTarget(
      ctx.tabId,
      endRecipient,
      { force: false, allowScroll: false, allowLabelHit: true },
      ctx,
    );
    if (endBinding) {
      assertRecipientMatchesApprovalBinding(
        endRecipient,
        endBinding,
        "not_started",
        "drag end target",
      );
    }
  }
  const startRevalidated = await deps.actionTarget.revalidatePointerTarget(
    ctx.tabId,
    startInitial,
    { force: false, allowScroll: false, allowLabelHit: true },
    ctx,
  );
  if (startBinding) {
    assertRecipientMatchesApprovalBinding(
      startRevalidated,
      startBinding,
      "not_started",
      "drag start target",
    );
  }

  if (!startRevalidated.point || !endRecipient.point) {
    throw new PolicyError(
      makeProtocolError(
        "ELEMENT_NOT_VISIBLE",
        "Drag start or end target does not have a valid hit point.",
        "not_started",
        false,
      ),
    );
  }

  return {
    startRevalidated,
    endRecipient,
    startPoint: startRevalidated.point,
    endPoint: endRecipient.point,
    startBinding,
    endBinding,
  };
}

async function dispatchInterceptedDrop(
  options: DispatchInterceptedDropParams,
): Promise<{ dialog: DialogInfo | null; dialogOpened: boolean }> {
  const {
    ctx,
    deps,
    helpers,
    finalEnd,
    endRecipient,
    endBinding,
    activeEndPoint,
    dragDataToDispatch,
    modMask,
    onDropDispatched,
  } = options;
  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, finalEnd);
  await ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.dispatchDragEvent",
    {
      type: "dragEnter",
      x: activeEndPoint.x,
      y: activeEndPoint.y,
      data: dragDataToDispatch,
      modifiers: modMask,
    },
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, finalEnd);
  await ctx.scopedCdp.sendCommand(
    { tabId: ctx.tabId },
    "Input.dispatchDragEvent",
    {
      type: "dragOver",
      x: activeEndPoint.x,
      y: activeEndPoint.y,
      data: dragDataToDispatch,
      modifiers: modMask,
    },
    ctx.getAttachmentGeneration(),
    ctx.signal,
  );
  ctx.assertDocumentGeneration?.(endRecipient.documentGeneration);
  const dropEnd = await deps.actionTarget.revalidatePointerTarget(
    ctx.tabId,
    finalEnd,
    {
      force: false,
      allowScroll: false,
      allowLabelHit: true,
      allowDifferentNode: !endBinding,
    },
    ctx,
  );
  if (endBinding) {
    assertRecipientMatchesApprovalBinding(
      dropEnd,
      endBinding,
      "unknown",
      "drag end target",
    );
  }
  const dropPoint = dropEnd.point ?? activeEndPoint;
  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, dropEnd);
  const dropWitness = await dispatchWithDialogWitness(
    ctx,
    deps.dialogCoordinator,
    helpers.requester,
    () => {
      const p = ctx.scopedCdp.sendCommand(
        { tabId: ctx.tabId },
        "Input.dispatchDragEvent",
        {
          type: "drop",
          x: dropPoint.x,
          y: dropPoint.y,
          data: dragDataToDispatch,
          modifiers: modMask,
        },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );
      // Drop dispatched: clear drag data so deferred cleanup omits spurious dragCancel.
      onDropDispatched();
      return p;
    },
    { markDecisive: true },
  );
  return { dialog: dropWitness.dialog, dialogOpened: dropWitness.dialogOpened };
}

interface DispatchDragStepsParams {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly finalStart: ValidatedRecipient;
  readonly activeStart: CoordinatePoint;
  readonly endPoint: CoordinatePoint;
  readonly steps: number;
  readonly modMask: number;
  readonly onStepPosition: (x: number, y: number) => void;
  readonly hasInterceptedDragData: () => boolean;
}

async function dispatchInterpolatedDragSteps(
  options: DispatchDragStepsParams,
): Promise<void> {
  const {
    ctx,
    deps,
    finalStart,
    activeStart,
    endPoint,
    steps,
    modMask,
    onStepPosition,
    hasInterceptedDragData,
  } = options;
  for (let step = 1; step <= steps; step++) {
    ctx.assertActive();
    ctx.assertDocumentGeneration?.(finalStart.documentGeneration);
    if (!deps.targetResolver.isFrameAndAncestorsAllowedById(ctx.tabId, finalStart.frameId)) {
      throw new PolicyError(
        makeProtocolError(
          "PROTECTED_ORIGIN",
          "Drag source frame is no longer allowed by policy.",
          "unknown",
          false,
        ),
      );
    }
    const ratio = step / steps;
    const x = activeStart.x + (endPoint.x - activeStart.x) * ratio;
    const y = activeStart.y + (endPoint.y - activeStart.y) * ratio;
    onStepPosition(x, y);

    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x,
        y,
        button: "left",
        buttons: 1,
        modifiers: modMask,
      },
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );
    ctx.progress.stepsCompleted += 1;

    if (hasInterceptedDragData()) {
      break;
    }
  }
}

async function validateDragEndTarget(options: {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly endRecipient: ValidatedRecipient;
  readonly endPoint: CoordinatePoint;
  readonly endBinding?: ResolvedTargetBinding;
}): Promise<{ finalEnd: ValidatedRecipient; activeEndPoint: CoordinatePoint }> {
  const { ctx, deps, endRecipient, endPoint, endBinding } = options;
  ctx.assertDocumentGeneration?.(endRecipient.documentGeneration);
  if (!deps.targetResolver.isFrameAndAncestorsAllowedById(ctx.tabId, endRecipient.frameId)) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        "Drag target frame is no longer allowed by policy.",
        "unknown",
        false,
      ),
    );
  }
  const finalEnd = await deps.actionTarget.revalidatePointerTarget(
    ctx.tabId,
    endRecipient,
    {
      force: false,
      allowScroll: false,
      allowLabelHit: true,
      allowDifferentNode: !endBinding,
    },
    ctx,
  );
  if (endBinding) {
    assertRecipientMatchesApprovalBinding(
      finalEnd,
      endBinding,
      "unknown",
      "drag end target",
    );
  }
  const activeEndPoint = finalEnd.point ?? endPoint;
  if (!deps.targetResolver.isFrameAndAncestorsAllowedById(ctx.tabId, finalEnd.frameId)) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        "Drag target frame is no longer allowed by policy.",
        "unknown",
        false,
      ),
    );
  }
  return { finalEnd, activeEndPoint };
}

async function executeDragSequence(
  options: PointerActionExecutionParams,
): Promise<PointerActionExecutionOutcome> {
  const { ctx, deps, params, lease, helpers, liveDocGen, modifiers, modMask, approval } = options;
  const { approvalConsumed } = approval;

  // 1. Dual-endpoint resolve + revalidate start.
  const endpoints = await resolveDragEndpoints({ ctx, deps, params, liveDocGen, approval });
  const { startRevalidated, startPoint, startBinding, endBinding } = endpoints;
  let { endRecipient } = endpoints;
  let endPoint: { x: number; y: number };
  const steps = params.steps ?? DEFAULT_DRAG_STEPS;

  await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
  ctx.assertActive();

  // 2. Subscribe to Input.dragIntercepted and enable drag interception.
  let interceptedDragData: Record<string, unknown> | null = null;
  let lastX = startPoint.x;
  let lastY = startPoint.y;

  const unsubscribeDrag = ctx.scopedCdp.onEvent((event) => {
    if (event.method !== "Input.dragIntercepted") return;
    if (event.source.tabId !== ctx.tabId) return;
    const paramsObj = event.params as { data?: Record<string, unknown> } | undefined;
    if (paramsObj?.data && typeof paramsObj.data === "object") {
      interceptedDragData = paramsObj.data;
    }
  });

  const releaseDragIntercept = helpers.heldInputs.trackDragIntercept(ctx, () => ({
    x: lastX,
    y: lastY,
    data: interceptedDragData,
  }));

  let dialog: DialogInfo | null = null;
  let dialogOpened = false;

  try {
    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.setInterceptDrags",
      { enabled: true },
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );

    // Revalidate start and end after focus emulation and drag interception before mouseMoved.
    const postInterceptStart = await revalidatePointerWithBinding({
      ctx,
      deps,
      recipient: startRevalidated,
      binding: startBinding,
      approvalConsumed,
      checkLabel: true,
      outcome: "not_started",
      label: "drag start target",
      missingPointMessage: "Drag start target lost its hit point after drag interception.",
    });
    const postInterceptEnd = await revalidatePointerWithBinding({
      ctx,
      deps,
      recipient: endRecipient,
      binding: endBinding,
      approvalConsumed,
      checkLabel: true,
      outcome: "not_started",
      label: "drag end target",
      missingPointMessage: "Drag end target lost its hit point after drag interception.",
    });
    endRecipient = postInterceptEnd;
    endPoint = postInterceptEnd.point!;
    lastX = postInterceptStart.point!.x;
    lastY = postInterceptStart.point!.y;

    // 3. Move to start and re-hit-test.
    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchMouseEvent",
      {
        type: "mouseMoved",
        x: postInterceptStart.point!.x,
        y: postInterceptStart.point!.y,
        button: "none",
        buttons: 0,
        modifiers: modMask,
      },
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );

    const finalStart = await revalidatePointerWithBinding({
      ctx,
      deps,
      recipient: postInterceptStart,
      binding: startBinding,
      outcome: "not_started",
      label: "drag start target",
      missingPointMessage: "Drag start target lost its hit point during re-hit-test.",
    });

    let activeStart = finalStart.point!;
    lastX = activeStart.x;
    lastY = activeStart.y;

    // 4. Press modifiers + left mouse button at start.
    const pressedMods = await pressModifiers(
      ctx,
      helpers.heldInputs,
      modifiers,
      finalStart.documentGeneration,
    );
    if (pressedMods.length > 0) {
      const postModStart = await revalidatePointerWithBinding({
        ctx,
        deps,
        recipient: finalStart,
        binding: startBinding,
        outcome: "unknown",
        label: "drag start target",
        missingPointMessage: "Drag start target lost its hit point after modifier press.",
      });
      activeStart = postModStart.point!;
      lastX = activeStart.x;
      lastY = activeStart.y;
    }
    ctx.assertDocumentGeneration?.(finalStart.documentGeneration);
    const releaseMouseBtn = helpers.heldInputs.trackMouseButtonDown(
      ctx,
      "left",
      activeStart.x,
      activeStart.y,
      modMask,
    );
    ctx.progress.mutatingDispatched = true;
    ctx.progress.phase = "dispatched";

    await ctx.scopedCdp.sendCommand(
      { tabId: ctx.tabId },
      "Input.dispatchMouseEvent",
      {
        type: "mousePressed",
        x: activeStart.x,
        y: activeStart.y,
        button: "left",
        buttons: 1,
        clickCount: 1,
        modifiers: modMask,
      },
      ctx.getAttachmentGeneration(),
      ctx.signal,
    );

    // 5. Interpolated mouseMoved steps with recipient policy checks.
    await dispatchInterpolatedDragSteps({
      ctx,
      deps,
      finalStart,
      activeStart,
      endPoint,
      steps,
      modMask,
      onStepPosition: (x, y) => {
        lastX = x;
        lastY = y;
      },
      hasInterceptedDragData: () => Boolean(interceptedDragData),
    });

    // 6. Fresh re-hit-test & frame policy check at endPoint before drop / final release.
    const { finalEnd, activeEndPoint } = await validateDragEndTarget({
      ctx,
      deps,
      endRecipient,
      endPoint,
      endBinding,
    });

    // 7. Complete HTML5 drag if intercepted, then mouseReleased as decisive witness.
    if (interceptedDragData) {
      const dropOutcome = await dispatchInterceptedDrop({
        ctx,
        deps,
        helpers,
        finalEnd,
        endRecipient,
        endBinding,
        activeEndPoint,
        dragDataToDispatch: interceptedDragData,
        modMask,
        onDropDispatched: () => {
          interceptedDragData = null;
        },
      });
      dialog = dropOutcome.dialog;
      dialogOpened = dropOutcome.dialogOpened;
    }

    if (!dialogOpened) {
      const releaseWitness = await dispatchWithDialogWitness(
        ctx,
        deps.dialogCoordinator,
        helpers.requester,
        () =>
          ctx.scopedCdp.sendCommand(
            { tabId: ctx.tabId },
            "Input.dispatchMouseEvent",
            {
              type: "mouseReleased",
              x: activeEndPoint.x,
              y: activeEndPoint.y,
              button: "left",
              buttons: 0,
              clickCount: 1,
              modifiers: modMask,
            },
            ctx.getAttachmentGeneration(),
            ctx.signal,
          ),
        { markDecisive: true },
      );
      if (releaseMouseBtn) {
        releaseMouseBtn();
      }
      dialog = releaseWitness.dialog;
      dialogOpened = releaseWitness.dialogOpened;
    }

    if (!dialogOpened && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
      if (pressedMods.length > 0) {
        await releaseModifiersReversed(ctx, pressedMods);
      }
      await ctx.scopedCdp.sendCommand(
        { tabId: ctx.tabId },
        "Input.setInterceptDrags",
        { enabled: false },
        ctx.getAttachmentGeneration(),
        ctx.signal,
      );
      releaseDragIntercept();
    }
  } finally {
    unsubscribeDrag();
  }

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizePointer("drag", { steps, dialogOpened }),
    { dialogOverride: dialogOpened ? dialog : undefined },
  );

  return {
    result: {
      value: { startPoint, endPoint },
      delta,
    },
    dialogOpened,
  };
}

export async function executePointer(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: PointerInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<PointerExecutionResult>> {
  const modifiers = normalizeModifiers(params.modifiers);
  const modMask = modifiersToBitmask(modifiers);
  const approval = await preparePointerApproval(ctx, deps, params, lease, helpers);

  const releaseOverlay = await acquireActionOverlaySuppression(
    ctx,
    deps,
    `overlay:pointer:${ctx.tabId}`,
  );
  let pointerDialogOpened = false;

  try {
    const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
    const execParams: PointerActionExecutionParams = {
      ctx,
      deps,
      params,
      lease,
      helpers,
      liveDocGen,
      modifiers,
      modMask,
      approval,
    };
    const outcome =
      params.action === "hover" || params.action === "move"
        ? await executeHoverOrMove(execParams)
        : await executeDragSequence(execParams);
    pointerDialogOpened = outcome.dialogOpened;
    return outcome.result;
  } finally {
    if (!pointerDialogOpened) {
      releaseOverlay();
    }
  }
}
