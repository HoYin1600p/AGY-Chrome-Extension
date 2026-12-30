// Human handoff linked-approval lifecycle callbacks and approval notification subscriptions.

import type { ApprovalStore } from "./approval-store.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { ConsoleBuffer } from "./console-buffer.js";
import type { DebuggerTransport } from "./debugger-transport.js";
import type { HumanHandoffManagerOptions } from "./human-handoff.js";
import type { RedactorPort } from "./m4-ports.js";
import type { MinPolicy } from "./min-policy.js";
import type { NetworkBuffer } from "./network-buffer.js";
import type { PolicyEngine } from "./policy-engine.js";
import type { SettingsStore } from "./settings-store.js";
import { getDisplayTabUrl } from "./tab-handlers.js";
import {
  type HumanHandoffManager,
  MAX_NOTIFIED_APPROVAL_IDS,
  type SwMutableRefs,
  broadcastUiStateChanged,
  resolveOriginFromUrl,
} from "./sw-types.js";

export interface HandoffCallbacksDeps {
  refs: SwMutableRefs;
  policy: MinPolicy;
  policyEngine: PolicyEngine;
  approvalStore: ApprovalStore;
  settingsStore: SettingsStore;
  debuggerTransport: DebuggerTransport;
  cdpSessionTracker: CdpSessionTracker;
  consoleBuffer: ConsoleBuffer;
  networkBuffer: NetworkBuffer;
  redactor: RedactorPort;
  isEffectivelyPaused: () => boolean;
  markSupersededInvalidation: (approvalId: string) => void;
}

export function createHandoffCallbacks(
  deps: HandoffCallbacksDeps,
): Pick<
  HumanHandoffManagerOptions,
  | "onAuthorityBumped"
  | "drainTab"
  | "createLinkedApproval"
  | "onLinkedApprovalPublished"
  | "onLinkedApprovalRetired"
  | "onLinkedApprovalResolved"
  | "onLinkedApprovalRetirementFailed"
> {
  return {
    onAuthorityBumped: async (tabId, authorityRevision) => {
      deps.cdpSessionTracker.onHandoffChanged(tabId);
      deps.consoleBuffer.setHumanControlActive(tabId, true);
      deps.networkBuffer.setHumanControlActive(tabId, true);
      deps.refs.handlers?.abortForHandoff(tabId, "Tab paused for human handoff.");
      await deps.approvalStore.invalidateForTab(
        tabId,
        authorityRevision,
        "handoff_authority_bumped",
      );
    },
    drainTab: async (tabId) => {
      if (deps.refs.tabScheduler) {
        await deps.refs.tabScheduler.waitUntilHandoffDrained(tabId);
      }
    },
    createLinkedApproval: async ({
      tabId,
      clientSessionId,
      authorityRevision,
      reason,
      prompt,
      expiresAtMs,
      initialGlobalEpoch,
    }) => {
      const id = deps.refs.bridge?.getIdentity();
      if (!id) return undefined;
      const createdAuthorityEpoch =
        initialGlobalEpoch ?? deps.policyEngine.getGlobalAuthorityEpoch();
      const lease = deps.policy.getLeaseForTab(tabId);
      let url: string;
      try {
        const tab = await chrome.tabs.get(tabId);
        url = getDisplayTabUrl(tab, "about:blank");
      } catch {
        url = "about:blank";
      }
      const origin = resolveOriginFromUrl(url);
      const grant = await deps.approvalStore.createGrant({
        context: "normal_lane",
        binding: {
          profileId: id.profileId,
          browserSessionId: id.browserSessionId,
          clientSessionId,
          tabId,
          leaseGeneration: lease?.leaseGeneration ?? null,
          attachmentGeneration: deps.debuggerTransport.getAttachmentGeneration(tabId) ?? null,
          topDocumentGeneration: deps.policy.getDocumentGeneration(tabId),
          targetFrameDocumentGeneration: deps.policy.getDocumentGeneration(tabId),
          authorityRevision,
          origins: [origin],
          commandName: "browser_request_human",
          normalizedParamsHash: `handoff:${tabId}:${authorityRevision}`,
          resolvedTargets: [],
          policyRev: deps.settingsStore.getPolicyRev(),
        },
        humanDetails: {
          commandName: "browser_request_human",
          context: "normal_lane",
          tabId,
          origin: deps.redactor.redactUrl(origin),
          targetOrigins: [deps.redactor.redactUrl(origin)],
          summary: reason,
          actionDescription: prompt,
          handoffReason: reason,
          handoffPrompt: prompt,
        },
        redactedSummary: reason,
        ttlMs: Math.max(1_000, expiresAtMs - Date.now()),
        exemptFromTopFrameNavigation: true,
        unpublished: true,
        createdAuthorityEpoch,
      });
      return grant.approvalId;
    },
    onLinkedApprovalPublished: async (approvalId, _tabId, _handoffId, publishCtx) => {
      const shouldPublish = (): boolean => {
        if (deps.policyEngine.isEmergencyStopLatched()) return false;
        if (publishCtx?.fromStartupReconcile) {
          const currentEpoch = deps.policyEngine.getGlobalAuthorityEpoch();
          if (
            publishCtx.initialGlobalEpoch !== undefined &&
            currentEpoch !== publishCtx.initialGlobalEpoch
          ) {
            return false;
          }
          if (
            deps.approvalStore.isGrantPublished(approvalId) &&
            deps.approvalStore.getCreatedAuthorityEpoch(approvalId) === currentEpoch
          ) {
            return true;
          }
          if (deps.isEffectivelyPaused()) return false;
          return true;
        }
        if (publishCtx?.initialGlobalEpoch !== undefined) {
          return deps.policyEngine.getGlobalAuthorityEpoch() === publishCtx.initialGlobalEpoch;
        }
        return !deps.isEffectivelyPaused();
      };
      return await deps.approvalStore.publishGrant(approvalId, shouldPublish, () => {
        deps.markSupersededInvalidation(approvalId);
      });
    },
    onLinkedApprovalRetired: async (approvalId, reason) =>
      deps.approvalStore.invalidateGrant(approvalId, reason),
    onLinkedApprovalResolved: async (approvalId, status, note) => {
      try {
        await deps.approvalStore.ensureInit();
        const currentStatus = await deps.approvalStore.reconcileIfExpired(approvalId);
        if (status === "approved") {
          if (currentStatus === "approved") return true;
          if (currentStatus === "pending") {
            return (await deps.approvalStore.approve(approvalId)) !== null;
          }
          return false;
        }
        if (currentStatus === "pending") {
          const rejected = await deps.approvalStore.reject(approvalId, note);
          if (rejected !== null) return true;
          if (deps.approvalStore.getStatus(approvalId) === "pending") {
            return await deps.approvalStore.invalidateGrant(approvalId, "rejected_by_user");
          }
          return deps.approvalStore.getStatus(approvalId) !== "approved";
        }
        return currentStatus !== "approved";
      } catch {
        return false;
      }
    },
    onLinkedApprovalRetirementFailed: async (approvalId, _tabId, _handoffId, reason) => {
      await deps.approvalStore.invalidateGrant(approvalId, reason);
    },
  };
}

export function bindHandoffAndApprovalSubscriptions(params: {
  humanHandoff: HumanHandoffManager;
  approvalStore: ApprovalStore;
  cdpSessionTracker: CdpSessionTracker;
  consoleBuffer: ConsoleBuffer;
  networkBuffer: NetworkBuffer;
}): void {
  const { humanHandoff, approvalStore, cdpSessionTracker, consoleBuffer, networkBuffer } = params;

  humanHandoff.subscribe((tabId, record) => {
    const active = record !== null;
    cdpSessionTracker.setHumanControlActive(tabId, active, record?.createdAtMs);
    cdpSessionTracker.onHandoffChanged(tabId);
    consoleBuffer.setHumanControlActive(tabId, active);
    networkBuffer.setHumanControlActive(tabId, active);
    broadcastUiStateChanged();
  });

  const notifiedApprovalIds = new Set<string>();

  approvalStore.subscribe((summary) => {
    if (summary.status === "pending" && !notifiedApprovalIds.has(summary.approvalId)) {
      if (notifiedApprovalIds.size >= MAX_NOTIFIED_APPROVAL_IDS) {
        const oldest = notifiedApprovalIds.values().next().value;
        if (oldest !== undefined) {
          notifiedApprovalIds.delete(oldest);
        }
      }
      notifiedApprovalIds.add(summary.approvalId);
      const details = approvalStore.getHumanDetails(summary.approvalId);
      if (details) {
        void humanHandoff
          .notifyPendingApproval(
            details,
            () => approvalStore.getStatus(summary.approvalId) === "pending",
          )
          .catch(() => undefined);
      } else {
        void humanHandoff.refreshAttentionBadge().catch(() => undefined);
      }
    } else {
      if (summary.status !== "pending") {
        notifiedApprovalIds.delete(summary.approvalId);
        void humanHandoff.clearApprovalNotification(summary.approvalId).catch(() => undefined);
      }
      void humanHandoff.refreshAttentionBadge().catch(() => undefined);
    }
    broadcastUiStateChanged();
  });
}
