import type { BridgeEvent } from "../shared/generated/protocol.js";
import type { ApprovalStore } from "./approval-store.js";
import type { HumanHandoffManager, SwMutableRefs } from "./sw-types.js";

export async function publishPendingStartupEntries(
  entries: Map<string, { tabId: number; handoffId: string }>,
  humanHandoff: HumanHandoffManager,
): Promise<void> {
  for (const [approvalId, entry] of Array.from(entries.entries())) {
    try {
      const outcome = await humanHandoff.publishLinkedApprovalForOpenHandoff(
        entry.tabId,
        entry.handoffId,
        approvalId,
      );
      if (
        outcome === "published" ||
        outcome === "expired" ||
        outcome === "unavailable" ||
        outcome === "not_open"
      ) {
        entries.delete(approvalId);
      }
    } catch (err) {
      console.warn(
        "[agy-chrome] startup linked handoff grant publish failed; will retry",
        err,
      );
    }
  }
}

export async function invalidatePendingSupersededGrants(
  ids: Set<string>,
  approvalStore: ApprovalStore,
): Promise<void> {
  for (const approvalId of Array.from(ids)) {
    try {
      await approvalStore.invalidateGrant(approvalId, "superseded");
      ids.delete(approvalId);
    } catch (err) {
      console.warn(
        "[agy-chrome] superseded handoff grant invalidation failed; will retry",
        err,
      );
    }
  }
}

export async function reconcilePendingOrphanGrants(
  orphanIds: Set<string>,
  humanHandoff: HumanHandoffManager,
  approvalStore: ApprovalStore,
): Promise<void> {
  if (orphanIds.size === 0) return;
  try {
    const currentLinkedIds = new Set<string>();
    for (const record of humanHandoff.listOpenHandoffs()) {
      if (record.approvalId) {
        currentLinkedIds.add(record.approvalId);
      }
    }
    await approvalStore.invalidateOrphanedCommandGrants(
      "browser_request_human",
      currentLinkedIds,
      "orphaned_handoff_grant",
      orphanIds,
    );
    orphanIds.clear();
  } catch (err) {
    console.warn(
      "[agy-chrome] orphaned handoff grant reconciliation failed; will retry",
      err,
    );
  }
}

export function emitSessionEventIfReady(
  refs: SwMutableRefs,
  emitBrokerEvent: (event: BridgeEvent) => void,
  type: "session.paused" | "session.resumed",
  reason?: string,
): void {
  const id = refs.bridge?.getIdentity();
  if (refs.bridge?.getState() !== "READY" || !id) return;
  if (type === "session.paused") {
    emitBrokerEvent({
      type: "session.paused",
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      reason: reason ?? "user_pause",
    });
    return;
  }
  emitBrokerEvent({
    type: "session.resumed",
    profileId: id.profileId,
    browserSessionId: id.browserSessionId,
  });
}

export function collectStartupHandoffGrantIds(
  humanHandoff: HumanHandoffManager,
  approvalStore: ApprovalStore,
  pendingPublishEntries: Map<string, { tabId: number; handoffId: string }>,
  pendingOrphanIds: Set<string>,
): void {
  const hydratedLinkedIds = new Set<string>();
  for (const record of humanHandoff.listOpenHandoffs()) {
    if (record.approvalId) {
      hydratedLinkedIds.add(record.approvalId);
      pendingPublishEntries.set(record.approvalId, {
        tabId: record.tabId,
        handoffId: record.handoffId,
      });
    }
  }
  for (const approvalId of approvalStore.listPendingIdsForCommand("browser_request_human")) {
    if (!hydratedLinkedIds.has(approvalId)) {
      pendingOrphanIds.add(approvalId);
    }
  }
}
