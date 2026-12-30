/**
 * Linked approval creation, attachment, retirement, rollback, and startup
 * reconciliation publishing for `HumanHandoffManager`.
 */

import type { ApprovalId, RequestHumanOutput } from "../shared/generated/protocol.js";
import type { OpenHandoffRecord, RequestHumanHandoffInput } from "./m4-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import {
  clearHandoffNotification,
  refreshAttentionBadge,
  syncOverlayForTab,
} from "./human-handoff-alerts.js";
import {
  ensureStoreInit,
  notifyListeners,
  persistState,
  withTabResolveLock,
} from "./human-handoff-state.js";
import type { HandoffManagerContext } from "./human-handoff-types.js";
import { rejectWaitersForHandoff } from "./human-handoff-waiters.js";

async function finalizeClearedHandoffFailure(
  ctx: HandoffManagerContext,
  tabId: number,
  handoffId: string,
  waiterPromise: Promise<RequestHumanOutput>,
  failure: Error,
  beforeThrow?: () => Promise<void>,
): Promise<never> {
  void waiterPromise.catch(() => undefined);
  rejectWaitersForHandoff(ctx, handoffId, failure);
  void clearHandoffNotification(ctx, handoffId);
  void refreshAttentionBadge(ctx);
  void syncOverlayForTab(ctx, tabId);
  await persistState(ctx).catch(() => undefined);
  if (beforeThrow) {
    await beforeThrow();
  }
  throw failure;
}

export async function rollbackHandoffSetup(
  ctx: HandoffManagerContext,
  tabId: number,
  handoffId: string,
  waiterPromise: Promise<RequestHumanOutput>,
  cause: unknown,
): Promise<RequestHumanOutput> {
  const failure = cause instanceof Error ? cause : new Error(String(cause));
  let cleared = false;
  await withTabResolveLock(ctx, tabId, async () => {
    const liveEntry = ctx.entriesByTab.get(tabId);
    if (liveEntry?.open && liveEntry.open.handoffId === handoffId) {
      liveEntry.open = null;
      ctx.preHydrationTouchedTabs.add(tabId);
      cleared = true;
      notifyListeners(ctx, tabId, null);
    }
  });
  if (!cleared) {
    return waiterPromise;
  }
  return finalizeClearedHandoffFailure(ctx, tabId, handoffId, waiterPromise, failure);
}

async function retireUnattachedApproval(
  ctx: HandoffManagerContext,
  approvalId: ApprovalId,
  tabId: number,
  handoffId: string,
  reason: string,
): Promise<void> {
  const retireFn = ctx.options.onLinkedApprovalRetired;
  if (!retireFn && !ctx.options.onLinkedApprovalResolved) return;
  let retired = false;
  let threw = false;
  try {
    const result = retireFn
      ? await retireFn(approvalId, reason)
      : await ctx.options.onLinkedApprovalResolved!(approvalId, "rejected", reason);
    retired = result !== false;
  } catch (err) {
    threw = true;
    console.warn("[agy-handoff] failed to retire late linked approval", err);
  }
  if (retired) return;

  if (!threw) {
    console.warn(
      `[agy-handoff] late linked approval retirement returned false (approvalId=${approvalId}, tabId=${tabId}, handoffId=${handoffId}, reason=${reason})`,
    );
  }
  try {
    await ctx.options.onLinkedApprovalRetirementFailed?.(
      approvalId,
      tabId,
      handoffId,
      reason,
    );
  } catch (err) {
    console.warn("[agy-handoff] onLinkedApprovalRetirementFailed hook failed", err);
  }
}

export interface LinkedApprovalAttachmentArgs {
  readonly record: OpenHandoffRecord;
  readonly effectiveDeadline: number;
  readonly initialGlobalEpoch: number | undefined;
  readonly input: RequestHumanHandoffInput;
  readonly waiterPromise: Promise<RequestHumanOutput>;
}

interface AttachLockOutcome {
  attached: boolean;
  attachPersistFailed: boolean;
  attachCleared: boolean;
  attachPersistError: unknown;
}

async function attachLinkedApprovalUnderLock(
  ctx: HandoffManagerContext,
  tabId: number,
  handoffId: string,
  approvalId: ApprovalId,
  initialGlobalEpoch: number | undefined,
): Promise<AttachLockOutcome> {
  const outcome: AttachLockOutcome = {
    attached: false,
    attachPersistFailed: false,
    attachCleared: false,
    attachPersistError: null,
  };
  await withTabResolveLock(ctx, tabId, async () => {
    const liveEntry = ctx.entriesByTab.get(tabId);
    if (!liveEntry?.open || liveEntry.open.handoffId !== handoffId) return;

    liveEntry.open = { ...liveEntry.open, approvalId };
    ctx.preHydrationTouchedTabs.add(tabId);
    outcome.attached = true;
    try {
      await persistState(ctx);
      // "published", undefined, "expired", and "unavailable" are all non-failure outcomes:
      // preserve liveEntry.open so the waiting_for_human barrier and Reject
      // recovery remain intact while waiters settle normally.
      const publishOutcome = await ctx.options.onLinkedApprovalPublished?.(
        approvalId,
        tabId,
        handoffId,
        { initialGlobalEpoch, fromStartupReconcile: false },
      );
      void publishOutcome;
      const stillOpen = ctx.entriesByTab.get(tabId)?.open;
      if (stillOpen && stillOpen.handoffId === handoffId) {
        notifyListeners(ctx, tabId, stillOpen);
        void refreshAttentionBadge(ctx);
      }
    } catch (err) {
      outcome.attachPersistFailed = true;
      outcome.attachPersistError = err;
      outcome.attached = false;
      const currentLiveEntry = ctx.entriesByTab.get(tabId);
      if (currentLiveEntry?.open && currentLiveEntry.open.handoffId === handoffId) {
        currentLiveEntry.open = null;
        ctx.preHydrationTouchedTabs.add(tabId);
        outcome.attachCleared = true;
        notifyListeners(ctx, tabId, null);
      }
    }
  });
  return outcome;
}

export async function createAndAttachLinkedApproval(
  ctx: HandoffManagerContext,
  args: LinkedApprovalAttachmentArgs,
): Promise<RequestHumanOutput> {
  const { record, effectiveDeadline, initialGlobalEpoch, input, waiterPromise } = args;
  const { tabId, handoffId, clientSessionId, authorityRevision } = record;
  const failClosed = (cause: unknown): Promise<RequestHumanOutput> => {
    const failure =
      cause instanceof Error
        ? cause
        : new Error("Failed to create required linked approval for human handoff.");
    return rollbackHandoffSetup(ctx, tabId, handoffId, waiterPromise, failure);
  };

  const currentEntry = ctx.entriesByTab.get(tabId);
  if (!currentEntry?.open || currentEntry.open.handoffId !== handoffId) {
    return waiterPromise;
  }

  let approvalId: ApprovalId | undefined;
  try {
    approvalId = await ctx.options.createLinkedApproval!({
      handoffId,
      tabId,
      clientSessionId,
      authorityRevision,
      reason: record.reason,
      prompt: record.prompt,
      expiresAtMs: effectiveDeadline,
      initialGlobalEpoch,
      input,
    });
  } catch (err) {
    return failClosed(err);
  }

  if (!approvalId) {
    return failClosed(
      new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          "Required linked approval creation returned no approvalId.",
          "not_started",
          false,
        ),
      ),
    );
  }

  const resolvedApprovalId = approvalId;
  const outcome = await attachLinkedApprovalUnderLock(
    ctx,
    tabId,
    handoffId,
    resolvedApprovalId,
    initialGlobalEpoch,
  );
  if (outcome.attachPersistFailed) {
    if (!outcome.attachCleared) {
      await retireUnattachedApproval(
        ctx,
        resolvedApprovalId,
        tabId,
        handoffId,
        "handoff_attach_persist_failed",
      );
      return waiterPromise;
    }
    const failure =
      outcome.attachPersistError instanceof Error
        ? outcome.attachPersistError
        : new Error("Failed to persist linked approval attachment for human handoff.");
    return finalizeClearedHandoffFailure(
      ctx,
      tabId,
      handoffId,
      waiterPromise,
      failure,
      () =>
        retireUnattachedApproval(
          ctx,
          resolvedApprovalId,
          tabId,
          handoffId,
          "handoff_attach_persist_failed",
        ),
    );
  }

  if (!outcome.attached) {
    await retireUnattachedApproval(
      ctx,
      resolvedApprovalId,
      tabId,
      handoffId,
      "handoff_already_resolved",
    );
  }

  return waiterPromise;
}

export async function publishLinkedApprovalForOpenHandoffOp(
  ctx: HandoffManagerContext,
  tabId: number,
  handoffId: string,
  approvalId: ApprovalId,
): Promise<"published" | "expired" | "unavailable" | "not_open"> {
  const startGlobalEpoch = ctx.options.getGlobalAuthorityEpoch?.();
  await ensureStoreInit(ctx);
  return withTabResolveLock(ctx, tabId, async () => {
    const liveOpen = ctx.entriesByTab.get(tabId)?.open ?? null;
    if (!liveOpen || liveOpen.handoffId !== handoffId || liveOpen.approvalId !== approvalId) {
      return "not_open";
    }
    const outcome = await ctx.options.onLinkedApprovalPublished?.(approvalId, tabId, handoffId, {
      initialGlobalEpoch: startGlobalEpoch,
      fromStartupReconcile: true,
    });
    if (outcome === "expired" || outcome === "unavailable") {
      return outcome;
    }
    return "published";
  });
}
