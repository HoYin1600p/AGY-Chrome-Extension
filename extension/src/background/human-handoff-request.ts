/**
 * Core human-handoff lifecycle operations: `requestHuman`, `resolveFromUi`,
 * `onTabClosed`, and `onGlobalPauseOrStop`.
 */

import type { ApprovalId, RequestHumanOutput } from "../shared/generated/protocol.js";
import type {
  OpenHandoffRecord,
  RequestHumanHandoffInput,
  ResolveHandoffFromUiInput,
} from "./m4-ports.js";
import { HANDOFF_PROMPT_MAX_CHARS, HANDOFF_REASON_MAX_CHARS } from "./m4-constants.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import {
  clearHandoffNotification,
  refreshAttentionBadge,
  syncAllOpenOverlays,
  syncOverlayForTab,
} from "./human-handoff-alerts.js";
import {
  createAndAttachLinkedApproval,
  rollbackHandoffSetup,
} from "./human-handoff-approval.js";
import { runBoundedTabDrain } from "./human-handoff-drain.js";
import {
  ensureStoreInit,
  getOrCreateEntry,
  notifyListeners,
  persistState,
  persistStateWithTabClear,
  withTabResolveLock,
} from "./human-handoff-state.js";
import {
  truncate,
  type HandoffManagerContext,
  type PersistedTabHandoffEntry,
} from "./human-handoff-types.js";
import { awaitOpenHandoff, resolveWaitersForHandoff } from "./human-handoff-waiters.js";

function computeEffectiveDeadline(
  ctx: HandoffManagerContext,
  input: RequestHumanHandoffInput,
): number {
  const requestedTimeout =
    typeof input.params.timeoutMs === "number" && input.params.timeoutMs > 0
      ? input.params.timeoutMs
      : ctx.defaultTimeoutMs;
  return Math.min(input.deadlineAtMs, ctx.now() + requestedTimeout);
}

function createPendingHandoffRecord(
  ctx: HandoffManagerContext,
  input: RequestHumanHandoffInput,
  effectiveDeadline: number,
): { record: OpenHandoffRecord; nextAuthorityRevision: number } {
  const { tabId } = input.params;
  const createdAtMs = ctx.now();
  const handoffId = ctx.createId();
  const entry = getOrCreateEntry(ctx, tabId);
  const nextAuthorityRevision = entry.authorityRevision + 1;
  entry.authorityRevision = nextAuthorityRevision;

  const record: OpenHandoffRecord = {
    handoffId,
    tabId,
    clientSessionId: input.env.clientSessionId,
    reason: truncate(input.params.reason, HANDOFF_REASON_MAX_CHARS),
    prompt: truncate(input.params.prompt, HANDOFF_PROMPT_MAX_CHARS),
    state: "handoff_pending",
    authorityRevision: nextAuthorityRevision,
    createdAtMs,
    expiresAtMs: effectiveDeadline,
    ...(input.params.requireApproval ? { requireApproval: true } : {}),
    drainUnresolved: false,
  };

  entry.open = record;
  ctx.preHydrationTouchedTabs.add(tabId);
  return { record, nextAuthorityRevision };
}

export async function requestHumanOp(
  ctx: HandoffManagerContext,
  input: RequestHumanHandoffInput,
): Promise<RequestHumanOutput> {
  const initialGlobalEpoch = ctx.options.getGlobalAuthorityEpoch?.();
  await ensureStoreInit(ctx);

  const { tabId } = input.params;
  const clientSessionId = input.env.clientSessionId;
  const effectiveDeadline = computeEffectiveDeadline(ctx, input);

  const existing = ctx.entriesByTab.get(tabId)?.open ?? null;
  if (existing) {
    if (existing.clientSessionId !== clientSessionId) {
      throw new PolicyError(
        makeProtocolError(
          "TAB_LEASE_CONFLICT",
          `Tab ${tabId} already has an active human handoff owned by another client.`,
          "not_started",
          false,
        ),
      );
    }
    // Same client re-attaches cleanly to the existing open handoff request.
    return awaitOpenHandoff(ctx, existing, effectiveDeadline, input.signal);
  }

  if (input.params.requireApproval && !ctx.options.createLinkedApproval) {
    throw new PolicyError(
      makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        "Cannot open a handoff requiring approval because no approval linker is configured.",
        "not_started",
        false,
      ),
    );
  }

  // Synchronous handoff_pending barrier + per-tab authorityRevision bump
  // BEFORE invoking any async drain callback or creating any linked approval.
  const { record, nextAuthorityRevision } = createPendingHandoffRecord(
    ctx,
    input,
    effectiveDeadline,
  );
  const { handoffId } = record;

  // Register the waiter BEFORE any awaits so concurrent UI resolution cannot race past us.
  const waiterPromise = awaitOpenHandoff(ctx, record, effectiveDeadline, input.signal);

  // Synchronous barrier notification + persistence.
  notifyListeners(ctx, tabId, record);
  const initialPersist = persistState(ctx);
  initialPersist.catch(() => undefined);
  void refreshAttentionBadge(ctx);
  void syncOverlayForTab(ctx, tabId);

  if (ctx.options.onAuthorityBumped) {
    try {
      await ctx.options.onAuthorityBumped(tabId, nextAuthorityRevision, handoffId);
    } catch (err) {
      console.warn("[agy-handoff] onAuthorityBumped hook failed", err);
    }
  }

  try {
    await initialPersist;
  } catch (err) {
    return rollbackHandoffSetup(ctx, tabId, handoffId, waiterPromise, err);
  }

  try {
    await runBoundedTabDrain(ctx, tabId, handoffId, nextAuthorityRevision);
  } catch (err) {
    return rollbackHandoffSetup(ctx, tabId, handoffId, waiterPromise, err);
  }

  // Create linked approval strictly AFTER bumping per-tab authorityRevision.
  if (input.params.requireApproval) {
    return createAndAttachLinkedApproval(ctx, {
      record,
      effectiveDeadline,
      initialGlobalEpoch,
      input,
      waiterPromise,
    });
  }

  return waiterPromise;
}

function canResolveOpenHandoff(
  open: OpenHandoffRecord | null,
  input: ResolveHandoffFromUiInput,
): open is OpenHandoffRecord {
  if (!open) return false;
  // Exact handoffId guard prevents delayed UI actions from clearing a newer handoff.
  if (open.handoffId !== input.handoffId) return false;
  // Block resolution while the handoff drain barrier has not settled.
  if (open.state !== "waiting_for_human") return false;
  // Block non-rejection resolution if a required linked approval has not been created yet;
  // always allow Reject so an interrupted handoff never permanently wedges the tab.
  if (open.requireApproval && !open.approvalId && input.status !== "rejected") {
    return false;
  }
  if (open.approvalId && input.status === "completed") {
    return false;
  }
  return true;
}

function isLiveWaitingHandoff(
  ctx: HandoffManagerContext,
  expectedEntry: PersistedTabHandoffEntry,
  tabId: number,
  handoffId: string,
): PersistedTabHandoffEntry | null {
  const current = ctx.entriesByTab.get(tabId);
  if (
    current !== expectedEntry ||
    !current?.open ||
    current.open.handoffId !== handoffId ||
    current.open.state !== "waiting_for_human"
  ) {
    return null;
  }
  return current;
}

async function resolveLinkedApprovalForUi(
  ctx: HandoffManagerContext,
  approvalId: ApprovalId | null,
  input: ResolveHandoffFromUiInput,
): Promise<boolean> {
  if (
    !approvalId ||
    !ctx.options.onLinkedApprovalResolved ||
    (input.status !== "approved" && input.status !== "rejected")
  ) {
    return true;
  }
  try {
    const result = await ctx.options.onLinkedApprovalResolved(approvalId, input.status, input.note);
    return result !== false;
  } catch (err) {
    console.warn("[agy-handoff] onLinkedApprovalResolved failed", err);
    return false;
  }
}

export async function resolveFromUiOp(
  ctx: HandoffManagerContext,
  input: ResolveHandoffFromUiInput,
): Promise<boolean> {
  await ensureStoreInit(ctx);
  return withTabResolveLock(ctx, input.tabId, async () => {
    const entry = ctx.entriesByTab.get(input.tabId);
    const open = entry?.open ?? null;
    if (!entry || !canResolveOpenHandoff(open, input)) {
      return false;
    }

    const approvalId = open.approvalId ?? null;
    const note = input.note !== undefined ? input.note : null;

    if (!(await resolveLinkedApprovalForUi(ctx, approvalId, input))) {
      return false;
    }

    // Re-verify live handoff identity and state after awaiting linked approval resolution.
    if (!isLiveWaitingHandoff(ctx, entry, input.tabId, input.handoffId)) {
      return false;
    }

    // Persist-before-clear: write proposed `open: null` snapshot while keeping live `entry.open`
    // non-null so `isAdmissionBlocked()` remains `true` throughout the async storage write.
    try {
      const persisted = await persistStateWithTabClear(ctx, input.tabId, input.handoffId);
      if (!persisted) return false;

      const postPersistEntry = isLiveWaitingHandoff(ctx, entry, input.tabId, input.handoffId);
      if (!postPersistEntry) {
        return false;
      }

      postPersistEntry.open = null;
      ctx.preHydrationTouchedTabs.add(input.tabId);
    } finally {
      if (ctx.pendingClears.get(input.tabId) === input.handoffId) {
        ctx.pendingClears.delete(input.tabId);
      }
    }

    notifyListeners(ctx, input.tabId, null);
    resolveWaitersForHandoff(ctx, open.handoffId, input.tabId, input.status, approvalId, note);
    void clearHandoffNotification(ctx, open.handoffId);
    void refreshAttentionBadge(ctx);
    void syncOverlayForTab(ctx, input.tabId);
    return true;
  });
}

export async function onTabClosedOp(ctx: HandoffManagerContext, tabId: number): Promise<void> {
  await ensureStoreInit(ctx);
  await withTabResolveLock(ctx, tabId, async () => {
    const entry = ctx.entriesByTab.get(tabId);
    if (!entry) return;
    const open = entry.open;
    ctx.entriesByTab.delete(tabId);
    ctx.preHydrationTouchedTabs.add(tabId);
    if (open) {
      notifyListeners(ctx, tabId, null);
      resolveWaitersForHandoff(
        ctx,
        open.handoffId,
        tabId,
        "cancelled",
        open.approvalId ?? null,
        "Tab closed.",
      );
      void clearHandoffNotification(ctx, open.handoffId);
    }
    await persistState(ctx);
    void refreshAttentionBadge(ctx);
  });
}

export async function onGlobalPauseOrStopOp(
  ctx: HandoffManagerContext,
  _reason?: string,
): Promise<void> {
  await ensureStoreInit(ctx);
  // Deliberately does NOT clear per-tab waiting_for_human / handoff_pending state.
  await refreshAttentionBadge(ctx);
  await syncAllOpenOverlays(ctx);
}
