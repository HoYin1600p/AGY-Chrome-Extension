// UI state snapshot builder, privileged Popup/Side Panel message handlers, and runtime.onMessage listener.

import { sanitizeOutgoingString } from "../shared/metadata.js";
import type { ApprovalStore } from "./approval-store.js";
import type { AttachmentCoordinator } from "./attachment-coordinator.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { ConsoleBuffer } from "./console-buffer.js";
import type { DebuggerTransport } from "./debugger-transport.js";
import type { DialogCoordinator } from "./dialog-coordinator.js";
import {
  type ExtendedUiMessage,
  type OverlaySyncController,
  type UiControlledTabSnapshot,
  type UiStateSnapshot,
  authenticateIncomingMessage,
} from "./human-handoff.js";
import type { M1Handlers } from "./m1-handlers.js";
import type { RedactorPort } from "./m4-ports.js";
import type { MinPolicy } from "./min-policy.js";
import type { NativeBridge } from "./native-bridge.js";
import type { NetworkBuffer } from "./network-buffer.js";
import type { PolicyEngine } from "./policy-engine.js";
import type { SettingsStore } from "./settings-store.js";
import { getDisplayTabUrl } from "./tab-handlers.js";
import type { TabScheduler } from "./tab-scheduler.js";
import type { TargetResolver } from "./target-resolver.js";
import { type HumanHandoffManager, broadcastUiStateChanged } from "./sw-types.js";

type UiResponse = { ok: boolean; state?: UiStateSnapshot; error?: string };

export interface UiMessageDeps {
  policy: MinPolicy;
  policyEngine: PolicyEngine;
  settingsStore: SettingsStore;
  approvalStore: ApprovalStore;
  humanHandoff: HumanHandoffManager;
  overlaySync: OverlaySyncController;
  tabScheduler: TabScheduler;
  dialogCoordinator: DialogCoordinator;
  debuggerTransport: DebuggerTransport;
  attachmentCoordinator: AttachmentCoordinator;
  cdpSessionTracker: CdpSessionTracker;
  consoleBuffer: ConsoleBuffer;
  networkBuffer: NetworkBuffer;
  targetResolver: TargetResolver;
  redactor: RedactorPort;
  bridge: NativeBridge;
  handlers: M1Handlers;
  isEffectivelyPaused: () => boolean;
  ensureAuthorityHydrated: () => Promise<void>;
  ensureInit: () => Promise<void>;
  hasPendingStartupReconcile: () => boolean;
  reconcileStartupHandoffGrants: () => Promise<void>;
  getAuthorityPersistPromise: (transitionSeq: number) => Promise<void>;
  pauseGlobal: (reason?: string) => Promise<void>;
  triggerEmergencyStop: (reason?: string) => void;
  resumeGlobal: (
    expectedTransitionSeq: number,
  ) => Promise<"resumed" | "already_resumed" | "superseded">;
  detachTabForUi?: (
    tabId: number,
  ) => Promise<{ readonly ok: true; readonly detached: boolean } | { readonly ok: false; readonly error: string }>;
}

async function buildUiStateSnapshot(deps: UiMessageDeps): Promise<UiStateSnapshot> {
  const settings = deps.settingsStore.get();
  const controlledTabs: UiControlledTabSnapshot[] = [];
  for (const lease of deps.policy.listLeases()) {
    let title = "";
    let url = "about:blank";
    try {
      const tab = await chrome.tabs.get(lease.tabId);
      title = deps.redactor.redactText(sanitizeOutgoingString(tab.title ?? ""));
      url = deps.redactor.redactUrl(sanitizeOutgoingString(getDisplayTabUrl(tab, "about:blank")));
    } catch {
      // Tab may have closed.
    }
    const snap = deps.tabScheduler.getRuntimeStateSnapshot(lease.tabId);
    const activeDialog = deps.dialogCoordinator.getActiveDialog(lease.tabId);
    controlledTabs.push({
      tabId: lease.tabId,
      title,
      url,
      runtimeState: {
        ...snap.state,
        humanAuthority: deps.isEffectivelyPaused() ? "paused" : snap.state.humanAuthority,
      },
      hasActiveDialog: Boolean(
        activeDialog &&
          (activeDialog.state === "open" ||
            activeDialog.state === "handling" ||
            activeDialog.state === "uncertain"),
      ),
      clientSessionId: lease.clientSessionId,
    });
  }

  let fileSchemeAccess: boolean | undefined;
  try {
    if (typeof chrome.extension?.isAllowedFileSchemeAccess === "function") {
      fileSchemeAccess = Boolean(await chrome.extension.isAllowedFileSchemeAccess());
    }
  } catch {
    fileSchemeAccess = undefined;
  }

  const openHandoffs = deps.humanHandoff.listOpenHandoffs();

  return {
    connected: deps.bridge.getState() === "READY",
    profileLabel: settings.profileLabel ?? null,
    autonomyMode: settings.autonomyMode,
    paused: deps.isEffectivelyPaused(),
    emergencyStopLatched: deps.policyEngine.isEmergencyStopLatched(),
    settings,
    fileSchemeAccess,
    pendingApprovals: deps.approvalStore
      .listPendingForUi()
      .filter(
        (a) =>
          a.commandName !== "browser_request_human" ||
          openHandoffs.some((h) => h.approvalId === a.approvalId),
      ),
    openHandoffs,
    controlledTabs,
  };
}

function getLinkedApprovalApproveError(
  deps: UiMessageDeps,
  tabId: number,
  handoffId: string,
): string | null {
  const stillOpen = deps.humanHandoff.getOpenHandoff(tabId);
  if (
    stillOpen &&
    stillOpen.handoffId === handoffId &&
    stillOpen.state === "waiting_for_human" &&
    stillOpen.approvalId
  ) {
    const grantStatus = deps.approvalStore.getStatus(stillOpen.approvalId);
    if (grantStatus !== "pending" && grantStatus !== "approved") {
      return "The linked approval expired or was invalidated; use Reject to return control.";
    }
  }
  return null;
}

function isUnlinkedHandoffGrant(deps: UiMessageDeps, approvalId: string): boolean {
  const grantDetails = deps.approvalStore.getHumanDetails(approvalId);
  return (
    grantDetails?.commandName === "browser_request_human" ||
    deps.approvalStore.listPendingIdsForCommand("browser_request_human").includes(approvalId)
  );
}

async function handlePauseMessage(
  deps: UiMessageDeps,
  reason: string | undefined,
): Promise<UiResponse> {
  try {
    await deps.pauseGlobal(reason ?? "ui_pause");
    return { ok: true, state: await buildUiStateSnapshot(deps) };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (deps.isEffectivelyPaused()) {
      return {
        ok: false,
        error: `Paused in memory, but state could not be saved and may not survive a restart (${errMsg}).`,
        state: await buildUiStateSnapshot(deps),
      };
    }
    throw err;
  }
}

async function handleResumeMessage(
  deps: UiMessageDeps,
  entryTransitionSeq: number,
): Promise<UiResponse> {
  try {
    const outcome = await deps.resumeGlobal(entryTransitionSeq);
    if (outcome === "superseded") {
      return {
        ok: false,
        error: "Resume was superseded by a newer pause or emergency stop.",
        state: await buildUiStateSnapshot(deps),
      };
    }
    return { ok: true, state: await buildUiStateSnapshot(deps) };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `Still paused: state could not be saved (${errMsg}).`,
      state: await buildUiStateSnapshot(deps),
    };
  }
}

async function handleEmergencyStopMessage(
  deps: UiMessageDeps,
  reason: string | undefined,
): Promise<UiResponse> {
  deps.triggerEmergencyStop(reason ?? "ui_emergency_stop");
  const stopTransitionSeq = deps.policyEngine.getAuthorityTransitionSeq();
  try {
    await deps.getAuthorityPersistPromise(stopTransitionSeq);
    return { ok: true, state: await buildUiStateSnapshot(deps) };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (deps.policyEngine.isEmergencyStopLatched()) {
      return {
        ok: false,
        error: `Emergency stop latched in memory, but state could not be saved and may not survive a restart (${errMsg}).`,
        state: await buildUiStateSnapshot(deps),
      };
    }
    throw err;
  }
}

async function handleApproveMessage(
  deps: UiMessageDeps,
  approvalId: string,
): Promise<UiResponse> {
  const linked = deps.humanHandoff
    .listOpenHandoffs()
    .find((h) => h.approvalId === approvalId);
  if (linked) {
    if (linked.state !== "waiting_for_human") {
      return { ok: false, error: "Tab handoff is still draining." };
    }
    const resolved = await deps.humanHandoff.resolveFromUi({
      tabId: linked.tabId,
      handoffId: linked.handoffId,
      status: "approved",
    });
    if (!resolved) {
      return {
        ok: false,
        error:
          getLinkedApprovalApproveError(deps, linked.tabId, linked.handoffId) ??
          "Approval grant is no longer pending.",
      };
    }
    broadcastUiStateChanged();
    return { ok: true, state: await buildUiStateSnapshot(deps) };
  }
  if (isUnlinkedHandoffGrant(deps, approvalId)) {
    return { ok: false, error: "Linked handoff is not ready yet." };
  }
  const approved = await deps.approvalStore.approve(approvalId);
  if (!approved) {
    return { ok: false, error: "Approval grant is no longer pending." };
  }
  broadcastUiStateChanged();
  return { ok: true, state: await buildUiStateSnapshot(deps) };
}

async function handleRejectMessage(
  deps: UiMessageDeps,
  approvalId: string,
  reason: string | undefined,
): Promise<UiResponse> {
  const linked = deps.humanHandoff
    .listOpenHandoffs()
    .find((h) => h.approvalId === approvalId);
  if (linked) {
    if (linked.state !== "waiting_for_human") {
      return { ok: false, error: "Tab handoff is still draining." };
    }
    const resolved = await deps.humanHandoff.resolveFromUi({
      tabId: linked.tabId,
      handoffId: linked.handoffId,
      status: "rejected",
      note: reason,
    });
    if (!resolved) {
      return { ok: false, error: "Handoff request is stale or already resolved." };
    }
    broadcastUiStateChanged();
    return { ok: true, state: await buildUiStateSnapshot(deps) };
  }
  if (isUnlinkedHandoffGrant(deps, approvalId)) {
    return { ok: false, error: "Linked handoff is not ready yet." };
  }
  const rejected = await deps.approvalStore.reject(approvalId, reason);
  if (!rejected) {
    return { ok: false, error: "Approval grant is no longer pending." };
  }
  broadcastUiStateChanged();
  return { ok: true, state: await buildUiStateSnapshot(deps) };
}

async function handleHandoffResolveMessage(
  deps: UiMessageDeps,
  msg: Extract<ExtendedUiMessage, { type: "ui.handoff_resolve" }>,
): Promise<UiResponse> {
  const resolved = await deps.humanHandoff.resolveFromUi({
    tabId: msg.tabId,
    handoffId: msg.handoffId,
    status: msg.status,
    note: msg.note,
  });
  if (!resolved) {
    if (msg.status === "approved") {
      const linkedErr = getLinkedApprovalApproveError(deps, msg.tabId, msg.handoffId);
      if (linkedErr) {
        return { ok: false, error: linkedErr };
      }
    }
    return { ok: false, error: "Handoff request is stale or already resolved." };
  }
  broadcastUiStateChanged();
  return { ok: true, state: await buildUiStateSnapshot(deps) };
}

async function handleReleaseTabMessage(
  deps: UiMessageDeps,
  tabId: number,
): Promise<UiResponse> {
  const lease = deps.policy.getLeaseForTab(tabId);
  if (lease) {
    deps.handlers.abortSessionRequests(lease.clientSessionId, lease.session, "released_by_user", {
      tabId,
    });
    await deps.policy.releaseTabLease(tabId, lease.session, "released_by_user", lease.leaseGeneration);
    await deps.approvalStore.invalidateForLease(tabId, lease.leaseGeneration, "released_by_user");
    deps.cdpSessionTracker.onLeaseChanged(tabId);
    deps.consoleBuffer.onLeaseChanged(tabId);
    deps.networkBuffer.onLeaseChanged(tabId);
    deps.targetResolver.onTabDetached(tabId);
    const liveAttGen = deps.debuggerTransport.getAttachmentGeneration(tabId);
    await deps.attachmentCoordinator.detachTab(tabId, "released_by_user", {
      expectedLogicalGeneration: liveAttGen,
      origin: "programmatic",
    });
    deps.bridge.send({
      v: 1,
      kind: "session_closed",
      clientSessionId: lease.clientSessionId,
      session: lease.session,
      leaseGeneration: lease.leaseGeneration,
      reason: "released_by_user",
      tabIds: [tabId],
    });
  }
  await deps.overlaySync.removeTab(tabId);
  broadcastUiStateChanged();
  return { ok: true, state: await buildUiStateSnapshot(deps) };
}

async function handleDetachTabMessage(
  deps: UiMessageDeps,
  tabId: number,
): Promise<UiResponse> {
  if (!deps.detachTabForUi) {
    return {
      ok: false,
      error: "Debugger detach is unavailable.",
      state: await buildUiStateSnapshot(deps),
    };
  }
  const result = await deps.detachTabForUi(tabId);
  broadcastUiStateChanged();
  if (!result.ok) {
    return { ok: false, error: result.error, state: await buildUiStateSnapshot(deps) };
  }
  return { ok: true, state: await buildUiStateSnapshot(deps) };
}

async function handlePrivilegedUiMessage(
  deps: UiMessageDeps,
  msg: ExtendedUiMessage,
  receivedTransitionSeq?: number,
): Promise<UiResponse> {
  const entryTransitionSeq = receivedTransitionSeq ?? deps.policyEngine.getAuthorityTransitionSeq();
  const isAuthorityControlMsg =
    msg.type === "ui.pause" ||
    msg.type === "ui.resume" ||
    msg.type === "ui.emergency_stop";
  if (isAuthorityControlMsg) {
    await deps.ensureAuthorityHydrated();
    void deps.ensureInit().catch(() => undefined);
  } else {
    await deps.ensureInit();
  }
  if (!isAuthorityControlMsg && deps.hasPendingStartupReconcile()) {
    if (
      msg.type === "ui.get_state" ||
      msg.type === "ui.approve" ||
      msg.type === "ui.reject" ||
      msg.type === "ui.handoff_resolve"
    ) {
      await deps.reconcileStartupHandoffGrants();
    } else {
      void deps.reconcileStartupHandoffGrants();
    }
  }
  switch (msg.type) {
    case "ui.get_state":
      return { ok: true, state: await buildUiStateSnapshot(deps) };
    case "ui.pause":
      return handlePauseMessage(deps, msg.reason);
    case "ui.resume":
      return handleResumeMessage(deps, entryTransitionSeq);
    case "ui.emergency_stop":
      return handleEmergencyStopMessage(deps, msg.reason);
    case "ui.approve":
      return handleApproveMessage(deps, msg.approvalId);
    case "ui.reject":
      return handleRejectMessage(deps, msg.approvalId, msg.reason);
    case "ui.handoff_resolve":
      return handleHandoffResolveMessage(deps, msg);
    case "ui.settings_update":
      await deps.settingsStore.update(msg.settings);
      return { ok: true, state: await buildUiStateSnapshot(deps) };
    case "ui.release_tab":
      return handleReleaseTabMessage(deps, msg.tabId);
    case "ui.detach_tab":
      return handleDetachTabMessage(deps, msg.tabId);
  }
}

export function createOnMessageListener(
  deps: UiMessageDeps,
): (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) => boolean {
  return function onMessage(
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean {
    if (
      !message ||
      typeof message !== "object" ||
      typeof (message as { type?: unknown }).type !== "string"
    ) {
      return false;
    }
    const msgType = (message as { type: string }).type;
    if (!msgType.startsWith("ui.") && !msgType.startsWith("overlay.")) {
      return false;
    }

    const receivedTransitionSeq = deps.policyEngine.getAuthorityTransitionSeq();
    void authenticateIncomingMessage(message, sender)
      .then(async (auth) => {
        if (auth.kind === "rejected") {
          sendResponse({ ok: false, error: `Rejected (${auth.reason}).` });
          return;
        }
        if (auth.kind === "overlay_downgrade") {
          if (auth.type === "overlay.pause") {
            await deps.pauseGlobal("overlay_pause");
            sendResponse({ ok: true });
            return;
          }
          if (auth.type === "overlay.stop") {
            deps.triggerEmergencyStop("overlay_stop");
            sendResponse({ ok: true });
            return;
          }
        }
        const res = await handlePrivilegedUiMessage(
          deps,
          message as ExtendedUiMessage,
          receivedTransitionSeq,
        );
        sendResponse(res);
      })
      .catch((err: unknown) => {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return true;
  };
}
