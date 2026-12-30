import { wakeNextWaiterIfIdle } from "./tab-scheduler-drain.js";
import { getExistingLane, isLaneDrained } from "./tab-scheduler-queries.js";
import { acquireHandoffBarrierAndRejectWaiters } from "./tab-scheduler-registry.js";
import type { SchedulerState } from "./tab-scheduler-types.js";

/**
 * Acquires a synchronous admission barrier on `tabId`, immediately rejects
 * queued waiters, and resolves **only** when `isLaneDrained(tabId)` actually
 * becomes `true` (or the scheduler is disposed).
 */
export async function waitUntilHandoffDrained(
  state: SchedulerState,
  tabId: number,
): Promise<void> {
  acquireHandoffBarrierAndRejectWaiters(state, tabId);

  while (!state.disposed && !isLaneDrained(state, tabId)) {
    await new Promise<void>((resolve) => {
      let set = state.drainWaitersByTab.get(tabId);
      if (!set) {
        set = new Set();
        state.drainWaitersByTab.set(tabId, set);
      }
      set.add(resolve);
    });
  }

  state.handoffDrainBarriers.delete(tabId);
  if (!state.disposed) {
    const lane = getExistingLane(state, tabId);
    if (lane && lane.execution === "idle") {
      wakeNextWaiterIfIdle(state, lane);
    }
  }
}

/**
 * Acquires a synchronous admission barrier on `tabId` and waits up to
 * `timeoutMs` for the incumbent normal-lane operation and deferred cleanups
 * to drain without aborting the incumbent operation.
 *
 * If `timeoutMs` expires while work is still unsettled, the barrier is
 * RETAINED until draining actually completes so no new operation can slip in.
 */
export async function drainActiveForHandoff(
  state: SchedulerState,
  tabId: number,
  timeoutMs: number,
): Promise<{ drained: boolean; unsettled: boolean }> {
  acquireHandoffBarrierAndRejectWaiters(state, tabId);

  if (isLaneDrained(state, tabId)) {
    state.handoffDrainBarriers.delete(tabId);
    return { drained: true, unsettled: false };
  }

  const boundedMs = Math.max(0, timeoutMs);
  const drained = await new Promise<boolean>((resolve) => {
    let finished = false;
    const done = (ok: boolean): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const set = state.drainWaitersByTab.get(tabId);
      if (set) {
        set.delete(onIdle);
        if (set.size === 0) state.drainWaitersByTab.delete(tabId);
      }
      resolve(ok);
    };
    const onIdle = (): void => {
      done(true);
    };
    let set = state.drainWaitersByTab.get(tabId);
    if (!set) {
      set = new Set();
      state.drainWaitersByTab.set(tabId, set);
    }
    set.add(onIdle);
    const timer = setTimeout(() => {
      done(isLaneDrained(state, tabId));
    }, boundedMs);
  });

  if (drained) {
    state.handoffDrainBarriers.delete(tabId);
    const lane = getExistingLane(state, tabId);
    if (lane && lane.execution === "idle") {
      wakeNextWaiterIfIdle(state, lane);
    }
    return { drained: true, unsettled: false };
  }

  // Retain barrier until unsettled work actually drains.
  return { drained: false, unsettled: true };
}
