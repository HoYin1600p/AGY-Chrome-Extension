import type { DialogInfo, ScrollInput } from "../shared/generated/protocol.js";
import { summarizeScroll } from "./action-delta.js";
import {
  type ActionDispatchDeps,
  type ActionLaneHelpers,
  type ActionRunResult,
  acquireActionOverlaySuppression,
  assertRecipientIdentityAndPolicy,
  assertRecipientMatchesApprovalBinding,
  assertScrollContainerMatchesApprovalBinding,
  buildPostActionDelta,
  delayWithAbort,
  dispatchWithDialogWitness,
  inspectApprovalTarget,
  inspectScrollRefApprovalBinding,
  resolveLiveDocGen,
  runActionM4Gate,
} from "./action-dispatch.js";
import type { OperationContext } from "./m3-ports.js";
import type { ResolvedTargetBinding } from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";

const SMOOTH_SCROLL_STEPS = 5;
const SMOOTH_SCROLL_STEP_DELAY_MS = 30;
const SCROLL_COMMIT_RETRY_COUNT = 3;
const SCROLL_COMMIT_RETRY_DELAY_MS = 40;

export interface ScrollExecutionResult {
  readonly scrollX: number;
  readonly scrollY: number;
}

const TWO_FRAME_BOUNDED_EXPR =
  "document.hidden ? new Promise((r) => setTimeout(() => r(true), 50)) : new Promise((r) => { const t = setTimeout(() => r(false), 100); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(false); })); })";

async function waitTwoFramesBounded(ctx: OperationContext): Promise<boolean> {
  if (ctx.isTerminated()) {
    return false;
  }
  return ctx.trackRawOperation(
    "scroll_readback_rAF",
    async () => {
      const res = await ctx.scopedCdp
        .sendCommand<{ result?: { value?: unknown } }>(
          { tabId: ctx.tabId },
          "Runtime.evaluate",
          {
            expression: TWO_FRAME_BOUNDED_EXPR,
            awaitPromise: true,
            returnByValue: true,
          },
          ctx.getAttachmentGeneration(),
          ctx.signal,
        )
        .catch(() => undefined);
      return res?.result?.value === true;
    },
    { kind: "other" },
  );
}

function hasScrollableRoom(
  beforeX: number,
  beforeY: number,
  maxLeft: number,
  maxTop: number,
  deltaX: number,
  deltaY: number,
): boolean {
  return (
    (deltaY > 0 && beforeY < maxTop) ||
    (deltaY < 0 && beforeY > 0) ||
    (deltaX > 0 && beforeX < maxLeft) ||
    (deltaX < 0 && beforeX > 0)
  );
}

async function applyHiddenViewportScrollFallback(
  ctx: OperationContext,
  deltaX: number,
  deltaY: number,
): Promise<void> {
  const dx = Number.isFinite(deltaX) ? deltaX : 0;
  const dy = Number.isFinite(deltaY) ? deltaY : 0;
  await ctx
    .trackRawOperation(
      "scroll_hidden_fallback",
      async () => {
        await ctx.scopedCdp
          .sendCommand(
            { tabId: ctx.tabId },
            "Runtime.evaluate",
            {
              expression: `window.scrollBy({ left: ${dx}, top: ${dy}, behavior: "instant" })`,
              returnByValue: true,
            },
            ctx.getAttachmentGeneration(),
            ctx.signal,
          )
          .catch(() => undefined);
      },
      { kind: "other" },
    )
    .catch(() => undefined);
}

async function readScrollOffsetOnce(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  initialTarget: {
    readonly isScrollableElement: boolean;
    readonly containerBackendNodeId?: number;
    readonly recipient: import("./m3-ports.js").ValidatedRecipient;
  },
  target: ScrollInput["target"],
  liveDocGen: string,
): Promise<ScrollExecutionResult | null> {
  try {
    if (initialTarget.isScrollableElement) {
      if (
        initialTarget.containerBackendNodeId !== undefined &&
        typeof deps.actionTarget.readContainerScroll === "function"
      ) {
        const containerMetrics = await deps.actionTarget.readContainerScroll(
          ctx.tabId,
          initialTarget.recipient,
          initialTarget.containerBackendNodeId,
          ctx,
        );
        return { scrollX: containerMetrics.scrollLeft, scrollY: containerMetrics.scrollTop };
      }
      const afterTarget = await deps.actionTarget.inspectScrollTarget(
        ctx.tabId,
        resolveLiveDocGen(deps.policy, ctx.tabId, liveDocGen),
        target ?? null,
        ctx,
      );
      return { scrollX: afterTarget.scrollLeft, scrollY: afterTarget.scrollTop };
    }
    const metrics = await deps.targetResolver.getStrictViewport(
      ctx.tabId,
      ctx.scopedCdp,
      ctx.signal,
    );
    return { scrollX: metrics.pageX, scrollY: metrics.pageY };
  } catch {
    return null;
  }
}

async function readSettledScrollOffsets(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  initialTarget: {
    readonly isScrollableElement: boolean;
    readonly containerBackendNodeId?: number;
    readonly maxScrollLeft: number;
    readonly maxScrollTop: number;
    readonly recipient: import("./m3-ports.js").ValidatedRecipient;
  },
  params: ScrollInput,
  liveDocGen: string,
  beforeX: number,
  beforeY: number,
): Promise<ScrollExecutionResult> {
  const wasHidden = await waitTwoFramesBounded(ctx);
  if (ctx.isTerminated() || deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
    return { scrollX: beforeX, scrollY: beforeY };
  }
  let afterX = beforeX;
  let afterY = beforeY;
  const firstRead = await readScrollOffsetOnce(ctx, deps, initialTarget, params.target, liveDocGen);
  if (firstRead) {
    afterX = firstRead.scrollX;
    afterY = firstRead.scrollY;
  }
  if ((params.deltaX !== 0 || params.deltaY !== 0) && afterX === beforeX && afterY === beforeY) {
    for (let attempt = 0; attempt < SCROLL_COMMIT_RETRY_COUNT; attempt++) {
      if (ctx.isTerminated() || deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
        break;
      }
      await ctx
        .trackRawOperation(
          "scroll_readback_settle",
          () => delayWithAbort(SCROLL_COMMIT_RETRY_DELAY_MS, ctx.signal),
          { kind: "other" },
        )
        .catch(() => undefined);
      if (ctx.isTerminated() || deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
        break;
      }
      const nextRead = await readScrollOffsetOnce(
        ctx,
        deps,
        initialTarget,
        params.target,
        liveDocGen,
      );
      if (nextRead) {
        afterX = nextRead.scrollX;
        afterY = nextRead.scrollY;
      }
      if (afterX !== beforeX || afterY !== beforeY) {
        break;
      }
    }
    if (
      wasHidden &&
      afterX === beforeX &&
      afterY === beforeY &&
      !initialTarget.isScrollableElement &&
      initialTarget.recipient.sessionId === null &&
      hasScrollableRoom(
        beforeX,
        beforeY,
        initialTarget.maxScrollLeft,
        initialTarget.maxScrollTop,
        params.deltaX,
        params.deltaY,
      ) &&
      !ctx.isTerminated() &&
      !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)
    ) {
      await applyHiddenViewportScrollFallback(ctx, params.deltaX, params.deltaY);
      const fallbackRead = await readScrollOffsetOnce(
        ctx,
        deps,
        initialTarget,
        params.target,
        liveDocGen,
      );
      if (fallbackRead) {
        afterX = fallbackRead.scrollX;
        afterY = fallbackRead.scrollY;
      }
    }
  }
  return { scrollX: afterX, scrollY: afterY };
}

/**
 * Executes `browser_scroll`:
 * - `"auto"` / `"instant"`: single trusted `mouseWheel`.
 * - `"smooth"`: bounded ~150ms interpolated wheel ticks.
 * - Final tick acts as decisive dialog witness.
 * - Bounded 2-frame readback of viewport `Page.getLayoutMetrics` or targeted
 *   scrollable container `scrollLeft`/`scrollTop`.
 * - Cleanly reports 0-delta / unchanged offset in summary without spurious errors.
 */
export async function executeScroll(
  ctx: OperationContext,
  deps: ActionDispatchDeps,
  params: ScrollInput,
  lease: LeaseRecord,
  helpers: ActionLaneHelpers,
): Promise<ActionRunResult<ScrollExecutionResult>> {
  const behavior = params.behavior ?? "auto";
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);

  let approvedBinding: ResolvedTargetBinding | undefined;
  if (helpers.m4Gate) {
    if (params.target) {
      approvedBinding =
        params.target.type === "ref"
          ? await inspectScrollRefApprovalBinding(ctx, deps, params.target, liveDocGen)
          : await inspectApprovalTarget(ctx, deps, params.target);
    }
    const bindings = approvedBinding ? [approvedBinding] : [];
    await runActionM4Gate(ctx, deps, lease, helpers, {
      commandName: "browser_scroll",
      params,
      resolvedTargets: bindings,
      sensitive: bindings.some((b) => b.sensitive),
      summary: summarizeScroll(params.deltaX, params.deltaY, false),
      actionDescription: summarizeScroll(params.deltaX, params.deltaY, false),
    });
  }

  const releaseOverlay = await acquireActionOverlaySuppression(
    ctx,
    deps,
    `overlay:scroll:${ctx.tabId}`,
  );
  let dialog: DialogInfo | null = null;
  let dialogOpened = false;
  let initialTarget;
  let beforeX!: number;
  let beforeY!: number;

  try {
    initialTarget = await deps.actionTarget.inspectScrollTarget(
      ctx.tabId,
      liveDocGen,
      params.target ?? null,
      ctx,
    );
    if (approvedBinding) {
      if (params.target?.type === "ref") {
        assertScrollContainerMatchesApprovalBinding(
          initialTarget.recipient,
          approvedBinding,
          "not_started",
          "scroll target",
        );
      } else {
        assertRecipientMatchesApprovalBinding(
          initialTarget.recipient,
          approvedBinding,
          "not_started",
          "scroll target",
        );
      }
    }

    beforeX = initialTarget.scrollLeft;
    beforeY = initialTarget.scrollTop;
    let point = initialTarget.point;

    await deps.scheduler.ensureFocusEmulation(ctx.tabId, ctx);
    ctx.assertActive();
    ctx.assertDocumentGeneration?.(liveDocGen);

    if (params.target !== undefined && params.target !== null) {
      const postFocusTarget = await deps.actionTarget.inspectScrollTarget(
        ctx.tabId,
        liveDocGen,
        params.target,
        ctx,
      );
      const refNodeMatches =
        (initialTarget.recipient.pinnedBackendNodeId !== undefined &&
          postFocusTarget.recipient.pinnedBackendNodeId !== undefined &&
          postFocusTarget.recipient.pinnedBackendNodeId ===
            initialTarget.recipient.pinnedBackendNodeId) ||
        postFocusTarget.recipient.backendNodeId ===
          initialTarget.recipient.backendNodeId;
      const containerMatches =
        postFocusTarget.isScrollableElement === initialTarget.isScrollableElement &&
        postFocusTarget.containerBackendNodeId === initialTarget.containerBackendNodeId;
      const sameTarget =
        postFocusTarget.recipient.frameId === initialTarget.recipient.frameId &&
        postFocusTarget.recipient.sessionId === initialTarget.recipient.sessionId &&
        containerMatches &&
        (params.target.type === "ref"
          ? refNodeMatches
          : postFocusTarget.recipient.backendNodeId ===
            initialTarget.recipient.backendNodeId);
      if (!sameTarget) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Scroll target shifted to a different container during focus emulation.",
            "not_started",
            true,
          ),
        );
      }
      if (approvedBinding) {
        if (params.target.type === "ref") {
          assertScrollContainerMatchesApprovalBinding(
            postFocusTarget.recipient,
            approvedBinding,
            "not_started",
            "scroll target",
          );
        } else {
          assertRecipientMatchesApprovalBinding(
            postFocusTarget.recipient,
            approvedBinding,
            "not_started",
            "scroll target",
          );
        }
      }
      initialTarget = postFocusTarget;
      point = postFocusTarget.point;
      beforeX = postFocusTarget.scrollLeft;
      beforeY = postFocusTarget.scrollTop;
    }

    const totalSteps =
      behavior === "smooth" && (params.deltaX !== 0 || params.deltaY !== 0)
        ? SMOOTH_SCROLL_STEPS
        : 1;

    let dispatchedX = 0;
    let dispatchedY = 0;

    for (let i = 1; i <= totalSteps; i++) {
      ctx.assertActive();
      if (i > 1) {
        await ctx.trackRawOperation(
          "scroll_smooth_tick",
          () => delayWithAbort(SMOOTH_SCROLL_STEP_DELAY_MS, ctx.signal),
          { kind: "other" },
        );
      }
      assertRecipientIdentityAndPolicy(deps.targetResolver, ctx, initialTarget.recipient);
      ctx.assertDocumentGeneration?.(liveDocGen);

      const isFinal = i === totalSteps;
      const stepDeltaX = isFinal ? params.deltaX - dispatchedX : params.deltaX / totalSteps;
      const stepDeltaY = isFinal ? params.deltaY - dispatchedY : params.deltaY / totalSteps;
      dispatchedX += stepDeltaX;
      dispatchedY += stepDeltaY;

      if (isFinal) {
        const witness = await dispatchWithDialogWitness(
          ctx,
          deps.dialogCoordinator,
          helpers.requester,
          () =>
            ctx.scopedCdp.sendCommand(
              { tabId: ctx.tabId },
              "Input.dispatchMouseEvent",
              {
                type: "mouseWheel",
                x: point.x,
                y: point.y,
                deltaX: stepDeltaX,
                deltaY: stepDeltaY,
                modifiers: 0,
              },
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
          "Input.dispatchMouseEvent",
          {
            type: "mouseWheel",
            x: point.x,
            y: point.y,
            deltaX: stepDeltaX,
            deltaY: stepDeltaY,
            modifiers: 0,
          },
          ctx.getAttachmentGeneration(),
          ctx.signal,
        );
      }
      ctx.progress.stepsCompleted += 1;
    }
  } finally {
    if (!dialogOpened) {
      releaseOverlay();
    }
  }

  let afterX = beforeX;
  let afterY = beforeY;

  if (!dialogOpened && !deps.dialogCoordinator.hasActiveDialog(ctx.tabId)) {
    const settled = await readSettledScrollOffsets(
      ctx,
      deps,
      initialTarget,
      params,
      liveDocGen,
      beforeX,
      beforeY,
    );
    afterX = settled.scrollX;
    afterY = settled.scrollY;
  }

  const zeroDeltaScroll =
    (params.deltaX === 0 && params.deltaY === 0) ||
    (!dialogOpened && afterX === beforeX && afterY === beforeY);

  const delta = await buildPostActionDelta(
    deps,
    ctx,
    lease,
    helpers.requester,
    helpers.cachedMeta,
    summarizeScroll(params.deltaX, params.deltaY, dialogOpened),
    {
      dialogOverride: dialogOpened ? dialog : undefined,
      zeroDeltaScroll,
      includeSnapshot: params.includeSnapshot,
      skipSnapshotSettle: true,
    },
  );

  return {
    value: { scrollX: afterX, scrollY: afterY },
    delta,
  };
}
