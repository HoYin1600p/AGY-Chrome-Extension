import type {
  ActionDelta,
  DialogInfo,
  DocumentGeneration,
  ElementRef,
  SnapshotSkipReason,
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
import type { PreActionNavState } from "./post-action-nav-follow.js";
import {
  captureOptionalPostActionSnapshotFields,
  resolvePostActionRuntimeState,
} from "./post-action-snapshot.js";
import { normalizeIncludeSnapshot } from "./post-action-snapshot-validate.js";

const preDispatchByCtx = new WeakMap<
  OperationContext,
  { dispatchTs: number; docGen?: DocumentGeneration }
>();

const SKIP_FOCUSED_REF_REASONS: ReadonlySet<SnapshotSkipReason> = new Set([
  "blocked_origin",
  "authority_changed",
  "navigation_pending",
]);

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
    if (markDecisive) {
      preDispatchByCtx.set(ctx, {
        dispatchTs: Date.now(),
        docGen: ctx.getLiveDocumentGeneration?.(),
      });
    }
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
    allowNavigationFollow?: boolean;
    preActionNavState?: PreActionNavState;
    authorityRevision?: number;
  } = {},
): Promise<ActionDelta> {
  const includeSnapshotEnabled = normalizeIncludeSnapshot(options.includeSnapshot);
  const preMeta: CachedTabMeta = includeSnapshotEnabled
    ? cachedMeta
    : await readTabMetadataSafe(deps.tabsApi, ctx.tabId, cachedMeta, ctx.trackRawOperation);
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

  const resolveDialog = (): DialogInfo | null => {
    if (options.dialogOverride === undefined) {
      return resolveAuthorizedMatchingDialog();
    }
    return options.dialogOverride
      ? resolveAuthorizedMatchingDialog(options.dialogOverride.dialogGeneration)
      : null;
  };
  const computeRuntimeState = (hasDialog: boolean) =>
    resolvePostActionRuntimeState(
      deps.scheduler.getRuntimeStateSnapshot(ctx.tabId).state,
      ctx.progress.phase,
      hasDialog,
    );

  const recordedPreDispatch = preDispatchByCtx.get(ctx);
  const nowFn = deps.now ?? Date.now;
  const effectivePreNavState: PreActionNavState | undefined =
    options.preActionNavState ??
    (options.allowNavigationFollow
      ? {
          loaderId: deps.lifecycleTracker?.getCurrentLoaderId(ctx.tabId) ?? null,
          docGen: recordedPreDispatch?.docGen ?? lease.documentGeneration,
          navRev: deps.targetResolver.getTabNavRevision?.(ctx.tabId),
          dispatchTs:
            deps.now === undefined || deps.now === Date.now
              ? (recordedPreDispatch?.dispatchTs ?? Date.now())
              : nowFn(),
        }
      : undefined);

  const preDialog = resolveDialog();
  const snapshotFields = await captureOptionalPostActionSnapshotFields(
    includeSnapshotEnabled,
    {
      deps: {
        policy: deps.policy,
        tabsApi: deps.tabsApi,
        targetResolver: deps.targetResolver,
        attachmentCoordinator: deps.attachmentCoordinator,
        dialogCoordinator: deps.dialogCoordinator,
        lifecycleTracker: deps.lifecycleTracker,
        scheduler: deps.scheduler,
        isPaused: deps.isPaused,
        isHandoffBlocked: deps.isHandoffBlocked,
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
      url: preMeta.url,
      title: preMeta.title,
      runtimeState: computeRuntimeState(
        preDialog !== null || deps.dialogCoordinator.hasActiveDialog(ctx.tabId),
      ),
      skipSnapshotSettle: options.skipSnapshotSettle,
      allowNavigationFollow: options.allowNavigationFollow,
      preActionNavState: effectivePreNavState,
      authorityRevision: options.authorityRevision,
      ctx,
      scriptedSelectFallback: options.scriptedSelectFallback,
      zeroDeltaScroll: options.zeroDeltaScroll,
    },
  );

  // Sync outer metadata from the captured snapshot, or keep pre-action cachedMeta on blocked_origin
  // so a blocked destination's url/title is never leaked via tabs.get.
  let finalUrl = preMeta.url;
  let finalUrlTruncated: boolean | undefined;
  let finalTitle = preMeta.title;
  let finalTitleTruncated: boolean | undefined;
  if (snapshotFields.snapshot) {
    finalUrl = snapshotFields.snapshot.url;
    finalUrlTruncated = snapshotFields.snapshot.urlTruncated;
    finalTitle = snapshotFields.snapshot.title;
    finalTitleTruncated = snapshotFields.snapshot.titleTruncated;
  } else if (includeSnapshotEnabled && snapshotFields.snapshotSkippedReason !== "blocked_origin") {
    const refreshedMeta = await readTabMetadataSafe(
      deps.tabsApi,
      ctx.tabId,
      cachedMeta,
      ctx.trackRawOperation,
    );
    finalUrl = refreshedMeta.url;
    finalTitle = refreshedMeta.title;
  }

  // Re-read dialog, docGen, and attachmentGeneration after optional snapshot capture
  // so `focusedRef` resolves against freshly published refs and metadata stays live.
  const dialog = resolveDialog();
  const hasDialog = dialog !== null || deps.dialogCoordinator.hasActiveDialog(ctx.tabId);
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const skipFocusedRef =
    snapshotFields.snapshotSkippedReason !== undefined &&
    SKIP_FOCUSED_REF_REASONS.has(snapshotFields.snapshotSkippedReason);

  let focusedRef: ElementRef | null = null;
  if (!hasDialog && !ctx.isTerminated() && !skipFocusedRef) {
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

  const runtimeState = computeRuntimeState(hasDialog);
  const attachmentGeneration =
    ctx.getAttachmentGeneration() ?? deps.attachmentCoordinator.getAttachmentGeneration(ctx.tabId) ?? null;

  return buildActionDelta({
    attachmentGeneration,
    documentGeneration: liveDocGen,
    url: finalUrl,
    urlTruncated: finalUrlTruncated,
    title: finalTitle,
    titleTruncated: finalTitleTruncated,
    focusedRef,
    runtimeState,
    dialog,
    summary,
    scriptedSelectFallback: options.scriptedSelectFallback,
    zeroDeltaScroll: options.zeroDeltaScroll,
    redactor: deps.redactor,
    ...snapshotFields,
  });
}
