import type {
  ActionDelta,
  DialogInfo,
  ElementRef,
  SnapshotOutput,
  SnapshotSkipReason,
  TabRuntimeState,
} from "../shared/generated/protocol.js";
import { buildActionDelta } from "./action-delta.js";
import { extractDialogActiveInfo } from "./action-dispatch-guards.js";
import {
  type ActionDispatchDeps,
  type CachedTabMeta,
  type DialogWitnessResult,
  readTabMetadataSafe,
  resolveLiveDocGen,
} from "./action-dispatch-types.js";
import type {
  DialogCoordinatorPort,
  OperationContext,
  RequesterContext,
} from "./m3-ports.js";
import type { LeaseRecord } from "./min-policy.js";
import { capturePostActionSnapshot } from "./post-action-snapshot.js";
import { normalizeIncludeSnapshot } from "./post-action-snapshot-validate.js";

/**
 * Executes a decisive mutating command with the dialog completion witness:
 * "decisive event dispatched, and either it settled or a dialog opened after
 * that dispatch" -> OK with `delta.dialog`.
 */
export async function dispatchWithDialogWitness<T>(
  ctx: OperationContext,
  dialogCoordinator: DialogCoordinatorPort,
  requester: RequesterContext,
  dispatch: () => Promise<T>,
  options: { markDecisive?: boolean } = {},
): Promise<DialogWitnessResult<T>> {
  const markDecisive = options.markDecisive !== false;
  const expectedPhysId = ctx.physicalAttachId;
  const isOpTerminated = (): boolean =>
    typeof ctx.isTerminated === "function" && ctx.isTerminated();
  const isMatchingDialogPhys = (physId: string | undefined): boolean => {
    if (!physId || !expectedPhysId || expectedPhysId.startsWith("tab:")) return true;
    if (physId === `phys-unknown-${ctx.tabId}`) return true;
    return physId === expectedPhysId;
  };
  const hasGetActiveDialog = typeof dialogCoordinator.getActiveDialog === "function";
  const getLiveMatchingDialogRecord = () => {
    if (!hasGetActiveDialog) return undefined;
    const rec = dialogCoordinator.getActiveDialog(ctx.tabId);
    if (
      rec !== undefined &&
      isMatchingDialogPhys(rec.physicalAttachId) &&
      (rec.state === "open" || rec.state === "handling" || rec.state === "uncertain")
    ) {
      return rec;
    }
    return undefined;
  };
  const getMatchingRequesterDialog = (expectedDialogGen?: string): DialogInfo | null => {
    if (!hasGetActiveDialog) {
      return dialogCoordinator.getDialogInfoForRequester(ctx.tabId, requester);
    }
    const rec = getLiveMatchingDialogRecord();
    if (!rec) return null;
    if (expectedDialogGen !== undefined && rec.dialogGeneration !== expectedDialogGen) {
      return null;
    }
    return dialogCoordinator.getDialogInfoForRequester(ctx.tabId, requester);
  };
  const hadDialogBefore = hasGetActiveDialog
    ? getLiveMatchingDialogRecord() !== undefined
    : dialogCoordinator.hasActiveDialog(ctx.tabId);
  const witness: { opening: { dialogGeneration: string; physicalAttachId?: string } | null } = {
    opening: null,
  };

  const unsubscribe = dialogCoordinator.subscribeDialogOpening(ctx.tabId, (event) => {
    if (!isOpTerminated() && isMatchingDialogPhys(event?.physicalAttachId)) {
      witness.opening = event ?? { dialogGeneration: "" };
    }
  });

  try {
    ctx.progress.mutatingDispatched = true;
    if (markDecisive) {
      ctx.progress.decisiveDispatched = true;
    }
    ctx.progress.phase = "dispatched";

    const value = await dispatch();
    const liveRec = hasGetActiveDialog ? getLiveMatchingDialogRecord() : undefined;
    const dialogOpened =
      !isOpTerminated() &&
      (witness.opening !== null ||
        (!hadDialogBefore &&
          (hasGetActiveDialog
            ? liveRec !== undefined
            : dialogCoordinator.hasActiveDialog(ctx.tabId))));
    const expectedGen =
      witness.opening !== null && witness.opening.dialogGeneration !== ""
        ? witness.opening.dialogGeneration
        : liveRec?.dialogGeneration;
    const dialogAfter = dialogOpened ? getMatchingRequesterDialog(expectedGen) : null;

    if (markDecisive && ctx.progress.witnessKind !== "verified") {
      ctx.progress.confirmed = true;
      ctx.progress.phase = "confirmed";
    }
    if (dialogOpened && dialogAfter) {
      ctx.progress.interruptedByDialog = dialogAfter;
    }

    return {
      value,
      dialog: dialogOpened ? dialogAfter : null,
      dialogOpened,
    };
  } catch (err) {
    const dialogErr = extractDialogActiveInfo(err);
    const liveRec = hasGetActiveDialog ? getLiveMatchingDialogRecord() : undefined;
    const dialogOpenedNow = hasGetActiveDialog
      ? !isOpTerminated() &&
        (witness.opening !== null || (!hadDialogBefore && liveRec !== undefined))
      : !isOpTerminated() &&
        (witness.opening !== null ||
          (!hadDialogBefore && (dialogCoordinator.hasActiveDialog(ctx.tabId) || dialogErr.isDialog)));

    if (dialogOpenedNow && markDecisive) {
      const expectedGen =
        witness.opening !== null && witness.opening.dialogGeneration !== ""
          ? witness.opening.dialogGeneration
          : liveRec?.dialogGeneration;
      const dialogAfter = getMatchingRequesterDialog(expectedGen);
      if (ctx.progress.witnessKind !== "verified") {
        ctx.progress.confirmed = true;
        ctx.progress.phase = "confirmed";
      }
      if (dialogAfter) {
        ctx.progress.interruptedByDialog = dialogAfter;
      }
      return {
        dialog: dialogAfter,
        dialogOpened: true,
      };
    }
    throw err;
  } finally {
    unsubscribe();
  }
}

export async function buildPostActionDelta(
  deps: ActionDispatchDeps,
  ctx: OperationContext,
  lease: LeaseRecord,
  requester: RequesterContext,
  cachedMeta: CachedTabMeta,
  summary: string,
  options: {
    dialogOverride?: DialogInfo | null;
    scriptedSelectFallback?: boolean;
    zeroDeltaScroll?: boolean;
    includeSnapshot?: boolean | null;
    skipSnapshotSettle?: boolean;
  } = {},
): Promise<ActionDelta> {
  const meta = await readTabMetadataSafe(deps.tabsApi, ctx.tabId, cachedMeta, ctx.trackRawOperation);
  // Always re-gate dialog disclosure through requester authorization and concrete physical attachment match.
  const expectedPhysId = ctx.physicalAttachId;
  const hasConcretePhysicalId =
    typeof expectedPhysId === "string" &&
    expectedPhysId.length > 0 &&
    !expectedPhysId.startsWith("tab:") &&
    expectedPhysId !== `phys-unknown-${ctx.tabId}`;
  const resolveAuthorizedMatchingDialog = (expectedDialogGen?: string): DialogInfo | null => {
    if (!hasConcretePhysicalId) {
      return null;
    }
    if (typeof deps.dialogCoordinator.getActiveDialog === "function") {
      const rec = deps.dialogCoordinator.getActiveDialog(ctx.tabId);
      if (!rec || rec.physicalAttachId !== expectedPhysId) {
        return null;
      }
      if (expectedDialogGen !== undefined && rec.dialogGeneration !== expectedDialogGen) {
        return null;
      }
      if (rec.state !== "open" && rec.state !== "handling" && rec.state !== "uncertain") {
        return null;
      }
    }
    const authorized = deps.dialogCoordinator.getDialogInfoForRequester(ctx.tabId, requester);
    if (
      authorized &&
      expectedDialogGen !== undefined &&
      authorized.dialogGeneration !== expectedDialogGen
    ) {
      return null;
    }
    return authorized;
  };

  let snapshot: SnapshotOutput | undefined;
  let snapshotSettled: boolean | undefined;
  let snapshotSkippedReason: SnapshotSkipReason | undefined;

  if (normalizeIncludeSnapshot(options.includeSnapshot)) {
    const preDialog =
      options.dialogOverride !== undefined
        ? options.dialogOverride
          ? resolveAuthorizedMatchingDialog(options.dialogOverride.dialogGeneration)
          : null
        : resolveAuthorizedMatchingDialog();
    const preHasDialog = preDialog !== null || deps.dialogCoordinator.hasActiveDialog(ctx.tabId);
    const preRuntimeState: TabRuntimeState = deps.scheduler.getRuntimeStateSnapshot(ctx.tabId).state;
    const effectivePreRuntimeState: TabRuntimeState =
      (ctx.progress.phase === "confirmed" || ctx.progress.phase === "completed") &&
      !preHasDialog &&
      preRuntimeState.execution === "executing"
        ? { ...preRuntimeState, execution: "idle" }
        : preRuntimeState;

    const outcome = await capturePostActionSnapshot({
      deps: {
        policy: deps.policy,
        tabsApi: deps.tabsApi,
        targetResolver: deps.targetResolver,
        attachmentCoordinator: deps.attachmentCoordinator,
        dialogCoordinator: deps.dialogCoordinator,
        lifecycleTracker: deps.lifecycleTracker,
        scheduler: deps.scheduler,
        isPaused: deps.isPaused,
        getTabAuthorityRevision: deps.getTabAuthorityRevision,
        now: deps.now,
        redactor: deps.redactor,
        snapshotSettleConfig: deps.snapshotSettleConfig,
      },
      tabId: ctx.tabId,
      lease,
      deadlineAtMs: ctx.deadlineAtMs,
      signal: ctx.signal,
      summary,
      url: meta.url,
      title: meta.title,
      runtimeState: effectivePreRuntimeState,
      skipSnapshotSettle: options.skipSnapshotSettle,
      ctx,
      scriptedSelectFallback: options.scriptedSelectFallback,
      zeroDeltaScroll: options.zeroDeltaScroll,
    });
    if ("snapshot" in outcome) {
      snapshot = outcome.snapshot;
      snapshotSettled = outcome.snapshotSettled;
    } else {
      snapshotSkippedReason = outcome.snapshotSkippedReason;
    }
  }

  // Re-read dialog, docGen, and attachmentGeneration after optional snapshot capture
  // so `focusedRef` resolves against freshly published refs and metadata stays live.
  const dialog =
    options.dialogOverride !== undefined
      ? options.dialogOverride
        ? resolveAuthorizedMatchingDialog(options.dialogOverride.dialogGeneration)
        : null
      : resolveAuthorizedMatchingDialog();
  const hasDialog = dialog !== null || deps.dialogCoordinator.hasActiveDialog(ctx.tabId);
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);

  let focusedRef: ElementRef | null = null;
  if (!hasDialog && !ctx.isTerminated()) {
    try {
      focusedRef = await deps.actionTarget.getFocusedRef(
        ctx.tabId,
        liveDocGen,
        ctx.scopedCdp,
        ctx.signal,
        ctx,
      );
    } catch {
      // Focused ref readback is best-effort post-confirmation.
      focusedRef = null;
    }
  }

  const rawRuntimeState: TabRuntimeState = deps.scheduler.getRuntimeStateSnapshot(ctx.tabId).state;
  const runtimeState: TabRuntimeState =
    (ctx.progress.phase === "confirmed" || ctx.progress.phase === "completed") &&
    !hasDialog &&
    rawRuntimeState.execution === "executing"
      ? { ...rawRuntimeState, execution: "idle" }
      : rawRuntimeState;
  const attachmentGeneration =
    ctx.getAttachmentGeneration() ?? deps.attachmentCoordinator.getAttachmentGeneration(ctx.tabId) ?? null;

  return buildActionDelta({
    attachmentGeneration,
    documentGeneration: liveDocGen,
    url: meta.url,
    title: meta.title,
    focusedRef,
    runtimeState,
    dialog,
    summary,
    scriptedSelectFallback: options.scriptedSelectFallback,
    zeroDeltaScroll: options.zeroDeltaScroll,
    redactor: deps.redactor,
    snapshot,
    snapshotSettled,
    snapshotSkippedReason,
  });
}
