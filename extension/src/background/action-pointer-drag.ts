import type { CoordinatePoint, DialogInfo, PointerInput } from "../shared/generated/protocol.js";
import { summarizePointer } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  type PreparedApprovalTarget,
  assertRecipientIdentityAndPolicy,
  assertRecipientMatchesApprovalBinding,
  buildPostActionDelta,
  dispatchWithDialogWitness,
  verifyPostGateRecipient,
} from "./action-dispatch.js";
import {
  assertDragFrameAllowed,
  dispatchDragEvent,
  dispatchMouseEvent,
  pressModifiers,
  releaseModifiersReversed,
  revalidatePointerWithBinding,
} from "./action-pointer-helpers.js";
import type { OperationContext, ValidatedRecipient } from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";

const DEFAULT_DRAG_STEPS = 10;

export interface PointerExecutionResult {
  readonly startPoint: CoordinatePoint;
  readonly endPoint: CoordinatePoint | null;
}

export interface PointerApprovalState {
  readonly startPrepared?: PreparedApprovalTarget;
  readonly endPrepared?: PreparedApprovalTarget;
  readonly startBinding?: ResolvedTargetBinding;
  readonly endBinding?: ResolvedTargetBinding;
  readonly approvalConsumed: boolean;
}

export interface PointerActionExecutionParams {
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

export interface PointerActionExecutionOutcome {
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
    startPrepared?.deferredOffscreen === true ? undefined : endPrepared?.preResolvedRecipient;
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
      assertRecipientMatchesApprovalBinding(endRecipient, endBinding, "not_started", "drag end target");
    }
  }
  const startRevalidated = await deps.actionTarget.revalidatePointerTarget(
    ctx.tabId,
    startInitial,
    { force: false, allowScroll: false, allowLabelHit: true },
    ctx,
  );
  if (startBinding) {
    assertRecipientMatchesApprovalBinding(startRevalidated, startBinding, "not_started", "drag start target");
  }
  if (!startRevalidated.point || !endRecipient.point) {
    throw new PolicyError(
      makeProtocolError("ELEMENT_NOT_VISIBLE", "Drag start or end target does not have a valid hit point.", "not_started", false),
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

async function dispatchInterceptedDrop(options: {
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
}): Promise<{ dialog: DialogInfo | null; dialogOpened: boolean }> {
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
  await dispatchDragEvent(ctx, {
    type: "dragEnter",
    x: activeEndPoint.x,
    y: activeEndPoint.y,
    data: dragDataToDispatch,
    modifiers: modMask,
  });
  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, finalEnd);
  await dispatchDragEvent(ctx, {
    type: "dragOver",
    x: activeEndPoint.x,
    y: activeEndPoint.y,
    data: dragDataToDispatch,
    modifiers: modMask,
  });
  ctx.assertDocumentGeneration?.(endRecipient.documentGeneration);
  const dropEnd = await deps.actionTarget.revalidatePointerTarget(
    ctx.tabId,
    finalEnd,
    { force: false, allowScroll: false, allowLabelHit: true, allowDifferentNode: !endBinding },
    ctx,
  );
  if (endBinding) {
    assertRecipientMatchesApprovalBinding(dropEnd, endBinding, "unknown", "drag end target");
  }
  const dropPoint = dropEnd.point ?? activeEndPoint;
  assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, dropEnd);
  const dropWitness = await dispatchWithDialogWitness(
    ctx,
    deps.dialogCoordinator,
    helpers.requester,
    () => {
      const p = dispatchDragEvent(ctx, {
        type: "drop",
        x: dropPoint.x,
        y: dropPoint.y,
        data: dragDataToDispatch,
        modifiers: modMask,
      });
      // Drop dispatched: clear drag data so deferred cleanup omits spurious dragCancel.
      onDropDispatched();
      return p;
    },
    { markDecisive: true },
  );
  return { dialog: dropWitness.dialog, dialogOpened: dropWitness.dialogOpened };
}

async function dispatchInterpolatedDragSteps(options: {
  readonly ctx: OperationContext;
  readonly deps: ActionDispatchDeps;
  readonly finalStart: ValidatedRecipient;
  readonly activeStart: CoordinatePoint;
  readonly endPoint: CoordinatePoint;
  readonly steps: number;
  readonly modMask: number;
  readonly onStepPosition: (x: number, y: number) => void;
  readonly hasInterceptedDragData: () => boolean;
}): Promise<void> {
  const { ctx, deps, finalStart, activeStart, endPoint, steps, modMask, onStepPosition, hasInterceptedDragData } =
    options;
  for (let step = 1; step <= steps; step++) {
    ctx.assertActive();
    ctx.assertDocumentGeneration?.(finalStart.documentGeneration);
    assertDragFrameAllowed(ctx, deps, finalStart.frameId, "Drag source frame is no longer allowed by policy.");
    const ratio = step / steps;
    const x = activeStart.x + (endPoint.x - activeStart.x) * ratio;
    const y = activeStart.y + (endPoint.y - activeStart.y) * ratio;
    onStepPosition(x, y);
    await dispatchMouseEvent(ctx, { type: "mouseMoved", x, y, button: "left", buttons: 1, modifiers: modMask });
    ctx.progress.stepsCompleted += 1;
    if (hasInterceptedDragData()) break;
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
  assertDragFrameAllowed(ctx, deps, endRecipient.frameId, "Drag target frame is no longer allowed by policy.");
  const finalEnd = await deps.actionTarget.revalidatePointerTarget(
    ctx.tabId,
    endRecipient,
    { force: false, allowScroll: false, allowLabelHit: true, allowDifferentNode: !endBinding },
    ctx,
  );
  if (endBinding) {
    assertRecipientMatchesApprovalBinding(finalEnd, endBinding, "unknown", "drag end target");
  }
  const activeEndPoint = finalEnd.point ?? endPoint;
  assertDragFrameAllowed(ctx, deps, finalEnd.frameId, "Drag target frame is no longer allowed by policy.");
  return { finalEnd, activeEndPoint };
}

export async function executeDragSequence(
  options: PointerActionExecutionParams,
): Promise<PointerActionExecutionOutcome> {
  const { ctx, deps, params, lease, helpers, liveDocGen, modifiers, modMask, approval } = options;
  const { approvalConsumed } = approval;

  const endpoints = await resolveDragEndpoints({ ctx, deps, params, liveDocGen, approval });
  const { startRevalidated, startPoint, startBinding, endBinding } = endpoints;
  let { endRecipient } = endpoints;
  let endPoint: CoordinatePoint;
  const steps = params.steps ?? DEFAULT_DRAG_STEPS;

  await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
  ctx.assertActive();

  let interceptedDragData: Record<string, unknown> | null = null;
  let lastX = startPoint.x;
  let lastY = startPoint.y;

  const unsubscribeDrag = ctx.scopedCdp.onEvent((event) => {
    if (event.method !== "Input.dragIntercepted" || event.source.tabId !== ctx.tabId) return;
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

    await dispatchMouseEvent(ctx, {
      type: "mouseMoved",
      x: lastX,
      y: lastY,
      button: "none",
      buttons: 0,
      modifiers: modMask,
    });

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

    const pressedMods = await pressModifiers(ctx, helpers.heldInputs, modifiers, finalStart.documentGeneration);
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
    const releaseMouseBtn = helpers.heldInputs.trackMouseButtonDown(ctx, "left", activeStart.x, activeStart.y, modMask);
    ctx.progress.mutatingDispatched = true;
    ctx.progress.phase = "dispatched";

    await dispatchMouseEvent(ctx, {
      type: "mousePressed",
      x: activeStart.x,
      y: activeStart.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
      modifiers: modMask,
    });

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

    const { finalEnd, activeEndPoint } = await validateDragEndTarget({
      ctx,
      deps,
      endRecipient,
      endPoint,
      endBinding,
    });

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
          dispatchMouseEvent(ctx, {
            type: "mouseReleased",
            x: activeEndPoint.x,
            y: activeEndPoint.y,
            button: "left",
            buttons: 0,
            clickCount: 1,
            modifiers: modMask,
          }),
        { markDecisive: true },
      );
      releaseMouseBtn?.();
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
    {
      dialogOverride: dialogOpened ? dialog : undefined,
      includeSnapshot: params.includeSnapshot,
    },
  );

  return {
    result: { value: { startPoint, endPoint }, delta },
    dialogOpened,
  };
}
