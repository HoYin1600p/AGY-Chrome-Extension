import type {
  ActionDelta,
  DialogInfo,
  ElementRef,
  SnapshotSkipReason,
} from "../shared/generated/protocol.js";
import { buildActionDelta } from "./action-delta.js";
import { extractDialogActiveInfo } from "./action-dispatch-guards.js";
import {
  type ActionDispatchDeps,
  type CachedTabMeta,
  type DialogWitnessResult,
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
import { readTabWithBoundedAbort } from "./post-action-snapshot-guards.js";
import { normalizeIncludeSnapshot } from "./post-action-snapshot-validate.js";
import { getDisplayTabUrl, validateTabUrls } from "./tab-handlers-helpers.js";

const SKIP_META_READ_CAP_MS = 500;

const SKIP_FOCUSED_REF_REASONS: ReadonlySet<SnapshotSkipReason> = new Set([
  "blocked_origin",
  "authority_changed",
  "navigation_pending",
]);

async function readValidatedPostActionMeta(
  deps: Pick<ActionDispatchDeps, "tabsApi" | "policy">,
  tabId: number,
  signal: AbortSignal,
  deadlineAtMs: number,
  nowFn: () => number,
  cachedMeta: CachedTabMeta,
): Promise<{ readonly meta: CachedTabMeta; readonly blocked: boolean }> {
  const startMs = nowFn();
  const effectiveDeadlineAtMs = Math.min(deadlineAtMs, startMs + SKIP_META_READ_CAP_MS);
  if (!deps.tabsApi || effectiveDeadlineAtMs - startMs <= 0) {
    return { meta: cachedMeta, blocked: true };
  }
  try {
    const readRes = await readTabWithBoundedAbort(
      deps.tabsApi,
      tabId,
      signal,
      SKIP_META_READ_CAP_MS,
      effectiveDeadlineAtMs,
      nowFn,
    );
    if (signal.aborted || nowFn() >= effectiveDeadlineAtMs || readRes.aborted || !readRes.tab) {
      // Unverified metadata on timeout/abort/expired deadline/missing tab: fall back to approved
      // pre-action cachedMeta and suppress focusedRef without registering lane work.
      return { meta: cachedMeta, blocked: true };
    }
    if (validateTabUrls(deps.policy, readRes.tab, true).ok) {
      return {
        meta: {
          url: getDisplayTabUrl(readRes.tab, cachedMeta.url),
          title: readRes.tab.title ?? cachedMeta.title,
        },
        blocked: false,
      };
    }
    return { meta: cachedMeta, blocked: true };
  } catch {
    // Unverified metadata on read failure: fall back to cachedMeta and suppress focusedRef.
    return { meta: cachedMeta, blocked: true };
  }
}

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
    allowNavigationFollow?: boolean;
    preActionNavState?: PreActionNavState;
    authorityRevision?: number;
  } = {},
): Promise<ActionDelta> {
  const includeSnapshotEnabled = normalizeIncludeSnapshot(options.includeSnapshot);
  const nowFn = deps.now ?? Date.now;
  let preMeta: CachedTabMeta = cachedMeta;
  let defaultMetaBlocked = false;
  if (!includeSnapshotEnabled) {
    const refreshed = await readValidatedPostActionMeta(
      deps,
      ctx.tabId,
      ctx.signal,
      ctx.deadlineAtMs,
      nowFn,
      cachedMeta,
    );
    preMeta = refreshed.meta;
    defaultMetaBlocked = refreshed.blocked;
  }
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

  const effectivePreNavState = options.preActionNavState;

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

  // Sync outer metadata from the captured snapshot, or validate the refreshed tab
  // against URL policy (both committed and pending URLs) for EVERY skip reason so
  // blocked destination URLs/titles are never leaked and getFocusedRef is skipped.
  let finalUrl = preMeta.url;
  let finalUrlTruncated: boolean | undefined;
  let finalTitle = preMeta.title;
  let finalTitleTruncated: boolean | undefined;
  let metaBlocked = defaultMetaBlocked;
  if (snapshotFields.snapshot) {
    finalUrl = snapshotFields.snapshot.url;
    finalUrlTruncated = snapshotFields.snapshot.urlTruncated;
    finalTitle = snapshotFields.snapshot.title;
    finalTitleTruncated = snapshotFields.snapshot.titleTruncated;
  } else if (includeSnapshotEnabled) {
    if (snapshotFields.snapshotSkippedReason === "blocked_origin") {
      metaBlocked = true;
    } else {
      const refreshed = await readValidatedPostActionMeta(
        deps,
        ctx.tabId,
        ctx.signal,
        ctx.deadlineAtMs,
        nowFn,
        cachedMeta,
      );
      metaBlocked = refreshed.blocked;
      finalUrl = refreshed.meta.url;
      finalTitle = refreshed.meta.title;
    }
  }

  // Re-read dialog, docGen, and attachmentGeneration after optional snapshot capture
  // so `focusedRef` resolves against freshly published refs and metadata stays live.
  const dialog = resolveDialog();
  const hasDialog = dialog !== null || deps.dialogCoordinator.hasActiveDialog(ctx.tabId);
  const liveDocGen = resolveLiveDocGen(deps.policy, ctx.tabId, lease.documentGeneration);
  const deadlineExpired = ctx.deadlineAtMs - nowFn() <= 0;
  const skipFocusedRef =
    metaBlocked ||
    ctx.signal.aborted ||
    deadlineExpired ||
    (snapshotFields.snapshotSkippedReason !== undefined &&
      SKIP_FOCUSED_REF_REASONS.has(snapshotFields.snapshotSkippedReason));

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
