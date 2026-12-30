import {
  type StashedMilestones,
  type TabLifecycleState,
  clearMilestones,
  notifyWaiters,
  recordLoaderHistory,
  resetPendingState,
  switchLoader,
  unretireLoader,
} from "./lifecycle-tracker-state.js";

function isQuarantinedLifecycleEvent(
  tab: TabLifecycleState,
  loaderId: string | undefined,
): boolean {
  if (tab.pendingPhase === "none" && !tab.awaitingNewLoaderId) {
    return false;
  }
  return (
    loaderId === undefined ||
    tab.quarantinedLoaders.has(loaderId) ||
    (tab.awaitingNewLoaderId && loaderId === tab.loaderId)
  );
}

function canUpdateStashed(
  stashed: StashedMilestones,
  loaderId: string | undefined,
): boolean {
  if (stashed.awaitingNewLoaderId) return false;
  return (
    loaderId === undefined ||
    (loaderId === stashed.loaderId && !stashed.quarantinedLoaders.includes(loaderId))
  );
}

function applyStashedLifecycleEvent(
  stashed: StashedMilestones,
  name: string,
  ts: number,
): void {
  switch (name) {
    case "init":
      clearMilestones(stashed, true);
      break;
    case "commit":
      stashed.commitAtMs = ts;
      break;
    case "DOMContentLoaded":
      stashed.domContentLoadedAtMs = ts;
      break;
    case "load":
      stashed.loadAtMs = ts;
      break;
    case "networkIdle":
      stashed.networkIdleAtMs = ts;
      break;
    default:
      break;
  }
}

function applyLifecycleEvent(
  tab: TabLifecycleState,
  name: string,
  ts: number,
  loaderId?: string,
): boolean {
  switch (name) {
    case "init":
      clearMilestones(tab, true);
      return true;
    case "commit":
      tab.commitAtMs = ts;
      recordLoaderHistory(tab, tab.loaderId, "commitAtMs", ts);
      if (loaderId !== undefined && tab.pendingPhase !== "none" && tab.stashed?.loaderId !== loaderId) {
        tab.newLoaderCommittedDuringPending = true;
      }
      if (tab.pendingPhase === "pre_commit") {
        tab.pendingPhase = "post_commit";
      }
      return true;
    case "DOMContentLoaded":
      tab.domContentLoadedAtMs = ts;
      recordLoaderHistory(tab, tab.loaderId, "domContentLoadedAtMs", ts);
      if (tab.pendingPhase === "pre_commit") {
        tab.pendingPhase = "post_commit";
      }
      return true;
    case "load":
      tab.loadAtMs = ts;
      recordLoaderHistory(tab, tab.loaderId, "loadAtMs", ts);
      resetPendingState(tab, true);
      return true;
    case "networkIdle":
      tab.networkIdleAtMs = ts;
      recordLoaderHistory(tab, tab.loaderId, "networkIdleAtMs", ts);
      return true;
    default:
      return false;
  }
}

export function recordBfcacheRestore(
  tab: TabLifecycleState,
  ts: number,
  loaderId?: string,
): void {
  if (loaderId !== undefined) {
    unretireLoader(tab, loaderId);
    tab.quarantinedLoaders.delete(loaderId);
    if (!switchLoader(tab, loaderId, false)) return;
  }
  const priorNetworkIdle =
    loaderId !== undefined ? (tab.loaderHistory.get(loaderId)?.networkIdleAtMs ?? null) : null;
  tab.commitAtMs = ts;
  tab.domContentLoadedAtMs = ts;
  tab.loadAtMs = ts;
  // Never manufacture networkIdleAtMs: only preserve previously observed idle.
  tab.networkIdleAtMs = priorNetworkIdle;
  recordLoaderHistory(tab, tab.loaderId, "commitAtMs", ts);
  recordLoaderHistory(tab, tab.loaderId, "domContentLoadedAtMs", ts);
  recordLoaderHistory(tab, tab.loaderId, "loadAtMs", ts);
  resetPendingState(tab, true);
  notifyWaiters(tab);
}

export function recordCommit(tab: TabLifecycleState, ts: number, loaderId?: string): void {
  if (loaderId !== undefined) {
    // Authoritative Page.frameNavigated may restore a loader ID; unretire
    // and switch before clearing quarantine.
    unretireLoader(tab, loaderId);
    tab.quarantinedLoaders.delete(loaderId);
    if (!switchLoader(tab, loaderId, false)) return;
    tab.awaitingNewLoaderId = false;
    tab.quarantinedLoaders.clear();
    tab.pendingUrl = undefined;
    if (tab.pendingPhase !== "none") {
      tab.newLoaderCommittedDuringPending = true;
    }
    recordLoaderHistory(tab, loaderId, "commitAtMs", ts);
  } else if (tab.pendingPhase !== "none") {
    // webNavigation.onCommitted has no CDP loaderId: advance to post_commit
    // while keeping awaitingNewLoaderId and quarantinedLoaders intact until
    // a replacement CDP loaderId arrives.
    tab.newLoaderCommittedDuringPending = true;
    tab.pendingUrl = undefined;
  }
  tab.commitAtMs = ts;
  if (tab.pendingPhase === "pre_commit") {
    tab.pendingPhase = "post_commit";
  }
  notifyWaiters(tab);
}

export function recordLifecycleEvent(
  tab: TabLifecycleState,
  name: string,
  ts: number,
  loaderId?: string,
): void {
  // While a navigation is pending OR awaiting a replacement CDP loaderId,
  // quarantine lifecycle events whose loaderId is missing, quarantined, or
  // still equal to the prior loader.
  if (isQuarantinedLifecycleEvent(tab, loaderId)) {
    if (tab.pendingPhase !== "none" && tab.stashed && canUpdateStashed(tab.stashed, loaderId)) {
      applyStashedLifecycleEvent(tab.stashed, name, ts);
    }
    return;
  }
  if (loaderId !== undefined) {
    if (!switchLoader(tab, loaderId, name === "init")) {
      return;
    }
    tab.awaitingNewLoaderId = false;
    tab.quarantinedLoaders.clear();
  }
  if (applyLifecycleEvent(tab, name, ts, loaderId)) {
    notifyWaiters(tab);
  }
}
