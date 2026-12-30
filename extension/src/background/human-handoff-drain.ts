/**
 * Bounded tab-drain orchestration and `handoff_pending -> waiting_for_human`
 * state transitions for `HumanHandoffManager`.
 */

import type { HandoffState } from "./m4-ports.js";
import { notifyHandoff, refreshAttentionBadge, syncOverlayForTab } from "./human-handoff-alerts.js";
import { ensureStoreInit, notifyListeners, persistState } from "./human-handoff-state.js";
import type { HandoffManagerContext } from "./human-handoff-types.js";

export async function transitionDrainState(
  ctx: HandoffManagerContext,
  tabId: number,
  handoffId: string,
  next: { state: HandoffState; drainUnresolved: boolean },
): Promise<boolean> {
  const entry = ctx.entriesByTab.get(tabId);
  if (!entry?.open || entry.open.handoffId !== handoffId) return false;
  entry.open = {
    ...entry.open,
    state: next.state,
    drainUnresolved: next.drainUnresolved,
  };
  ctx.preHydrationTouchedTabs.add(tabId);
  notifyListeners(ctx, tabId, entry.open);
  await persistState(ctx);
  void refreshAttentionBadge(ctx);
  void notifyHandoff(ctx, entry.open);
  void syncOverlayForTab(ctx, tabId);
  return true;
}

/**
 * Runs the configured `drainTab` callback bounded by `drainCeilingMs` while
 * retaining the `handoff_pending` barrier. Errors thrown by
 * `transitionDrainState` propagate so the caller can roll back setup.
 */
export async function runBoundedTabDrain(
  ctx: HandoffManagerContext,
  tabId: number,
  handoffId: string,
  nextAuthorityRevision: number,
): Promise<void> {
  const drainTab = ctx.options.drainTab;
  if (!drainTab) {
    await transitionDrainState(ctx, tabId, handoffId, {
      state: "waiting_for_human",
      drainUnresolved: false,
    });
    return;
  }

  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const drainController = new AbortController();
  const ceilingMs = Math.max(0, ctx.drainCeilingMs);
  const drainDeadlineAtMs = ctx.now() + ceilingMs;

  const drainPromise = Promise.resolve().then(() =>
    drainTab(tabId, {
      handoffId,
      authorityRevision: nextAuthorityRevision,
      deadlineAtMs: drainDeadlineAtMs,
      signal: drainController.signal,
    }),
  );

  let drainTimedOut = false;
  let drainFailed = false;

  const timeoutPromise = new Promise<"timeout">((resolve) => {
    drainTimer = setTimeout(() => {
      drainTimedOut = true;
      drainController.abort();
      resolve("timeout");
    }, ceilingMs);
  });

  const outcome = await Promise.race([
    drainPromise.then(
      () => "settled" as const,
      () => {
        drainFailed = true;
        return "failed" as const;
      },
    ),
    timeoutPromise,
  ]);

  if (drainTimer !== null) {
    clearTimeout(drainTimer);
  }

  if (outcome === "timeout" || outcome === "failed" || drainTimedOut || drainFailed) {
    // Retain handoff_pending barrier and expose drainUnresolved: true to Popup/Side Panel.
    await transitionDrainState(ctx, tabId, handoffId, {
      state: "handoff_pending",
      drainUnresolved: true,
    });

    // If the underlying drain promise settles later for the same handoff, advance cleanly.
    if (outcome === "timeout") {
      void drainPromise.then(
        () => {
          void transitionDrainState(ctx, tabId, handoffId, {
            state: "waiting_for_human",
            drainUnresolved: false,
          }).catch(() => undefined);
        },
        () => undefined,
      );
    }
    return;
  }

  await transitionDrainState(ctx, tabId, handoffId, {
    state: "waiting_for_human",
    drainUnresolved: false,
  });
}

export async function markDrainSettledOp(
  ctx: HandoffManagerContext,
  tabId: number,
  handoffId: string,
): Promise<boolean> {
  await ensureStoreInit(ctx);
  const entry = ctx.entriesByTab.get(tabId);
  if (!entry?.open || entry.open.handoffId !== handoffId) return false;
  if (entry.open.state !== "handoff_pending") return false;
  return transitionDrainState(ctx, tabId, handoffId, {
    state: "waiting_for_human",
    drainUnresolved: false,
  });
}
