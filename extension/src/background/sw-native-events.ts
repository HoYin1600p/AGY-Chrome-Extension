// Native bridge event emission, M1Handler wiring callbacks, and alarm/lifecycle listeners.

import type { BridgeEvent, Settings } from "../shared/generated/protocol.js";
import type { ApprovalStore } from "./approval-store.js";
import type { AttachmentCoordinator } from "./attachment-coordinator.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { ConsoleBuffer } from "./console-buffer.js";
import { redactDialogInfo } from "./dialog-coordinator.js";
import type { OverlaySyncController } from "./human-handoff.js";
import type { IdleDetachController } from "./idle-detach-controller.js";
import type { M1Handlers } from "./m1-handlers.js";
import { APPROVAL_EXPIRY_ALARM_NAME } from "./m4-constants.js";
import type { NativeBridge } from "./native-bridge.js";
import type { NetworkBuffer } from "./network-buffer.js";
import type { SettingsStore } from "./settings-store.js";
import type { TabScheduler } from "./tab-scheduler.js";
import type { TargetResolver } from "./target-resolver.js";
import type { LeaseRecord } from "./min-policy.js";
import {
  EMERGENCY_STOP_COMMAND,
  type HumanHandoffManager,
  LEASE_EXPIRY_ALARM_NAME,
  type SwMutableRefs,
  broadcastUiStateChanged,
  reportSendFailure,
  scheduleLeaseExpiryAlarm,
} from "./sw-types.js";

type NativeBridgeOptions = ConstructorParameters<typeof NativeBridge>[0];
type M1HandlersOptions = ConstructorParameters<typeof M1Handlers>[0];

export function createBrokerEmitters(
  refs: SwMutableRefs,
  settingsStore: SettingsStore,
): {
  emitBrokerEvent: (event: BridgeEvent) => void;
  emitProfileUpdated: (settings?: Settings) => string | null;
} {
  function emitBrokerEvent(event: BridgeEvent): void {
    // Never forward approval.updated over NMH (approvalId + operationId must not fan out to IPC).
    if (event.type === "approval.updated") {
      return;
    }
    const bridge = refs.bridge;
    if (!bridge) return;
    const state = bridge.getState();
    if (state !== "READY" && state !== "RECONCILING") return;

    // Enforce universal redaction for dialog.opened events before crossing IPC.
    const outgoing: BridgeEvent =
      event.type === "dialog.opened"
        ? {
            ...event,
            dialog: redactDialogInfo(event.dialog),
          }
        : event;

    if (!bridge.emitEvent(outgoing)) {
      reportSendFailure(outgoing.type);
    }
  }

  function emitProfileUpdated(settings: Settings = settingsStore.get()): string | null {
    const bridge = refs.bridge;
    if (!bridge) return null;
    const state = bridge.getState();
    if (state !== "READY" && state !== "RECONCILING") return null;
    const id = bridge.getIdentity();
    if (!id) return null;
    const seq = bridge.emitEventDetailed({
      type: "profile.updated",
      profileId: id.profileId,
      profileLabel: settings.profileLabel ?? null,
      settings,
    });
    if (seq === null) {
      reportSendFailure("profile.updated");
    }
    return seq;
  }

  return { emitBrokerEvent, emitProfileUpdated };
}

function extractEnvelopeTabId(env: Parameters<M1Handlers["handleEnvelope"]>[0]): number | undefined {
  if (env.kind === "upload_dispatch") {
    return env.tabId;
  }
  if (env.kind === "request") {
    const raw = (env.command.params as { tabId?: unknown } | undefined)?.tabId;
    return typeof raw === "number" ? raw : undefined;
  }
  return undefined;
}

function extractOpenedTabId(
  response: Awaited<ReturnType<M1Handlers["handleEnvelope"]>>,
): number | undefined {
  if (
    response &&
    response.kind === "response" &&
    response.body.status === "ok" &&
    response.body.result.tool === "browser_tab_open"
  ) {
    return response.body.result.data.tab.tabId;
  }
  return undefined;
}

export function createNativeBridgeOptions(deps: {
  refs: SwMutableRefs;
  settingsStore: SettingsStore;
  ensureInit: () => Promise<void>;
  emitProfileUpdated: (settings?: Settings) => string | null;
  idleDetach?: Pick<IdleDetachController, "markBusy" | "markIdle">;
}): NativeBridgeOptions {
  return {
    onReconcile: async (_helloAck, ctx) => {
      await deps.ensureInit();
      if (!ctx.isPortCurrent()) {
        return;
      }
      // 1. Freeze leases for host restart BEFORE accepting resume claims or emitting settings.
      await deps.refs.handlers?.reconcile(true, ctx.isPortCurrent);
      if (!ctx.isPortCurrent()) {
        return;
      }
      // 2. Ordered settings-sync barrier: emit ProfileUpdated and require delivery,
      //    then await profile-correlated pong on same portGeneration BEFORE READY.
      const profileSeq = deps.emitProfileUpdated(deps.settingsStore.get());
      if (profileSeq === null) {
        throw new Error("Failed to emit profile.updated during reconciliation.");
      }
      await ctx.pingBarrier(profileSeq);
    },
    onEnvelope: async (env, ctx) => {
      await deps.ensureInit();
      const envTabId = extractEnvelopeTabId(env);
      if (envTabId !== undefined) {
        deps.idleDetach?.markBusy(envTabId);
      }
      let response: Awaited<ReturnType<M1Handlers["handleEnvelope"]>> | undefined;
      try {
        response = await deps.refs.handlers?.handleEnvelope(env, {
          portGeneration: ctx.portGeneration,
          signal: ctx.signal,
        });
      } finally {
        if (envTabId !== undefined) {
          deps.idleDetach?.markIdle(envTabId);
        }
        const openedTabId = response ? extractOpenedTabId(response) : undefined;
        if (openedTabId !== undefined && openedTabId !== envTabId) {
          deps.idleDetach?.markBusy(openedTabId);
          deps.idleDetach?.markIdle(openedTabId);
        }
      }
      if (response) {
        const sendRes = ctx.replyDetailed(response);
        if (!sendRes.ok) {
          reportSendFailure(`response:${env.kind} (${sendRes.reason})`);
          if (
            (env.kind === "request" || env.kind === "upload_dispatch") &&
            sendRes.reason === "payload_too_large"
          ) {
            ctx.replyDetailed({
              v: 1,
              kind: "response",
              id: env.id,
              body: {
                status: "error",
                error: {
                  code: "PAYLOAD_TOO_LARGE",
                  message: "Response frame exceeded native messaging size limit.",
                  outcome: "completed",
                  retryable: false,
                },
              },
            });
          }
        }
      }
    },
    onDraining: () => {
      deps.refs.handlers?.abortAll("Host is draining.");
    },
    onRejectedMessage: () => {
      // Strict schema/admission rejection; do not crash the service worker.
    },
  };
}

interface TelemetryEnableDeps {
  tabScheduler: TabScheduler;
  attachmentCoordinator: AttachmentCoordinator;
  targetResolver: TargetResolver;
  cdpSessionTracker: CdpSessionTracker;
  consoleBuffer: ConsoleBuffer;
  networkBuffer: NetworkBuffer;
}

async function runWithPreparedTelemetrySessions(
  deps: TelemetryEnableDeps,
  tabId: number,
  lease: LeaseRecord,
  signal: AbortSignal,
  enableSession: (sessionId: string | null, opSignal: AbortSignal) => Promise<void>,
): Promise<void> {
  await deps.tabScheduler.raceWithDialogOpen(
    tabId,
    async (scopedCdp, opSignal) => {
      const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(
        tabId,
        lease,
        scopedCdp,
        opSignal,
      );
      const userToken = deps.attachmentCoordinator.registerUser(tabId, "read");
      try {
        if (!deps.targetResolver.hasFrameTree(tabId)) {
          await deps.targetResolver.refreshFrameTreeForAction(
            tabId,
            prepared.attachmentGeneration,
            scopedCdp,
            opSignal,
          );
        }
        const sessionIds = new Set<string | null>([
          null,
          ...deps.cdpSessionTracker.listSessionIds(tabId),
        ]);
        deps.cdpSessionTracker.onTabPrepared(tabId, prepared.physicalAttachId);
        deps.consoleBuffer.onTabPrepared(tabId, prepared.physicalAttachId);
        deps.networkBuffer.onTabPrepared(tabId, prepared.physicalAttachId);
        await Promise.all(
          Array.from(sessionIds, (sessionId) => enableSession(sessionId, opSignal)),
        );
      } finally {
        userToken.release();
      }
    },
    signal,
  );
}

export function createM1HandlerCallbacks(deps: {
  bridge: NativeBridge;
  settingsStore: SettingsStore;
  approvalStore: ApprovalStore;
  tabScheduler: TabScheduler;
  attachmentCoordinator: AttachmentCoordinator;
  targetResolver: TargetResolver;
  cdpSessionTracker: CdpSessionTracker;
  consoleBuffer: ConsoleBuffer;
  networkBuffer: NetworkBuffer;
  humanHandoff: HumanHandoffManager;
  overlaySync: OverlaySyncController;
  isEffectivelyPaused: () => boolean;
}): Pick<
  M1HandlersOptions,
  | "getScreenshotDefaults"
  | "ensureConsoleEnabled"
  | "ensureNetworkEnabled"
  | "onTabClaimed"
  | "onTabReleased"
  | "onLeaseChanged"
  | "onLeaseExpiryScheduled"
  | "onSessionDisplaced"
  | "getIdentity"
  | "getHostGeneration"
  | "isConnected"
  | "isPaused"
  | "getAutonomyMode"
> {
  return {
    getScreenshotDefaults: () => {
      const s = deps.settingsStore.get();
      return {
        format: s.screenshotDefaultFormat,
        maxDimension: s.screenshotMaxDimension,
      };
    },
    ensureConsoleEnabled: async (tabId, lease, signal) => {
      await deps.consoleBuffer.ensureInit();
      await runWithPreparedTelemetrySessions(
        deps,
        tabId,
        lease,
        signal,
        async (sessionId, opSignal) => {
          await Promise.all([
            deps.cdpSessionTracker.ensureLogEnabled(tabId, sessionId, opSignal),
            deps.cdpSessionTracker.isDomainEnabled(tabId, "runtime", sessionId)
              ? Promise.resolve()
              : deps.cdpSessionTracker.replayRuntime(tabId, sessionId, opSignal),
          ]);
        },
      );
    },
    ensureNetworkEnabled: async (tabId, lease, signal) => {
      await deps.networkBuffer.ensureInit();
      await runWithPreparedTelemetrySessions(
        deps,
        tabId,
        lease,
        signal,
        (sessionId, opSignal) =>
          deps.cdpSessionTracker.ensureNetworkEnabled(tabId, sessionId, opSignal),
      );
    },
    onTabClaimed: (tabId, url) => {
      void deps.humanHandoff.syncOverlayForTab(tabId, url).catch(() => undefined);
      broadcastUiStateChanged();
    },
    onTabReleased: (tabId, closed) => {
      if (!closed) {
        void deps.overlaySync.removeTab(tabId).catch(() => undefined);
      }
      broadcastUiStateChanged();
    },
    onLeaseChanged: (tabId, lease, reason, prevLeaseGeneration) => {
      if (prevLeaseGeneration !== undefined) {
        void deps.approvalStore
          .invalidateForLease(tabId, prevLeaseGeneration, reason)
          .catch(() => undefined);
      }
      if (lease === null && reason !== "tab_closed") {
        void deps.overlaySync.removeTab(tabId).catch(() => undefined);
      }
      deps.cdpSessionTracker.onLeaseChanged(tabId);
      deps.consoleBuffer.onLeaseChanged(tabId);
      deps.networkBuffer.onLeaseChanged(tabId);
      broadcastUiStateChanged();
    },
    onLeaseExpiryScheduled: scheduleLeaseExpiryAlarm,
    onSessionDisplaced: (lease, reason) => {
      const sent = deps.bridge.send({
        v: 1,
        kind: "session_closed",
        clientSessionId: lease.clientSessionId,
        session: lease.session,
        leaseGeneration: lease.leaseGeneration,
        reason,
        tabIds: [lease.tabId],
      });
      if (!sent) {
        reportSendFailure("session_closed");
      }
    },
    getIdentity: () => {
      const id = deps.bridge.getIdentity();
      const chromeGlobal = (
        globalThis as {
          chrome?: { runtime?: { getManifest?: () => { version?: string } } };
        }
      ).chrome;
      return {
        profileId: id?.profileId ?? "prof_pending",
        browserSessionId: id?.browserSessionId ?? "bs_pending",
        instanceId: id?.instanceId ?? "inst_pending",
        profileLabel: deps.settingsStore.get().profileLabel ?? null,
        extensionVersion: chromeGlobal?.runtime?.getManifest?.().version ?? "0.1.8",
      };
    },
    getHostGeneration: () => deps.bridge.getHostGeneration(),
    isConnected: () => deps.bridge.getState() === "READY",
    isPaused: deps.isEffectivelyPaused,
    getAutonomyMode: () => deps.settingsStore.get().autonomyMode,
  };
}

export function createLifecycleListeners(deps: {
  bridge: NativeBridge;
  handlers: M1Handlers;
  approvalStore: ApprovalStore;
  ensureInit: () => Promise<void>;
  hasPendingStartupReconcile: () => boolean;
  reconcileStartupHandoffGrants: () => Promise<void>;
  triggerEmergencyStop: (reason?: string) => void;
  onMenuSetup?: () => void;
}): {
  onInstalled: (details: chrome.runtime.InstalledDetails) => void;
  onStartup: () => void;
  onAlarm: (alarm: chrome.alarms.Alarm) => void;
  onCommand: (command: string) => void;
} {
  function onInstalled(_details: chrome.runtime.InstalledDetails): void {
    deps.onMenuSetup?.();
    void deps.bridge.connect();
  }

  function onStartup(): void {
    deps.onMenuSetup?.();
    void deps.bridge.connect();
  }

  function onAlarm(alarm: chrome.alarms.Alarm): void {
    if (deps.hasPendingStartupReconcile()) {
      void deps.reconcileStartupHandoffGrants();
    }
    if (alarm.name === APPROVAL_EXPIRY_ALARM_NAME) {
      void (async () => {
        try {
          await deps.ensureInit();
        } catch {
          const ready = await deps.approvalStore.waitForInFlightInit();
          if (!ready) {
            await deps.approvalStore.scheduleExpiryAlarmRetry();
            return;
          }
        }
        await deps.approvalStore.onExpiryAlarm();
      })().catch(() => undefined);
      return;
    }
    if (alarm.name === LEASE_EXPIRY_ALARM_NAME) {
      void deps.ensureInit()
        .then(() =>
          deps.handlers.sweepExpiredLeases((lease) => {
            const sent = deps.bridge.send({
              v: 1,
              kind: "session_closed",
              clientSessionId: lease.clientSessionId,
              session: lease.session,
              leaseGeneration: lease.leaseGeneration,
              reason: "grace_expired",
              tabIds: [lease.tabId],
            });
            if (!sent) {
              reportSendFailure("session_closed");
            }
          }),
        )
        .catch(() => undefined);
      return;
    }
    void deps.bridge.handleAlarm(alarm.name);
  }

  function onCommand(command: string): void {
    if (command === EMERGENCY_STOP_COMMAND) {
      deps.triggerEmergencyStop("emergency_stop_command");
    }
  }

  return {
    onInstalled,
    onStartup,
    onAlarm,
    onCommand,
  };
}
