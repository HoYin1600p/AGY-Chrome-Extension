// Shared constants, lightweight helpers, and contracts for the MV3 service worker.

import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { createHumanHandoffManager } from "./human-handoff.js";
import type { M1Handlers } from "./m1-handlers.js";
import type { NativeBridge } from "./native-bridge.js";
import type { TabScheduler } from "./tab-scheduler.js";

export const EMERGENCY_STOP_COMMAND = "emergency-stop";
export const LEASE_EXPIRY_ALARM_NAME = "agy_m1_lease_expiry";
export const MAX_NOTIFIED_APPROVAL_IDS = 1_000;

export type HumanHandoffManager = ReturnType<typeof createHumanHandoffManager>;

/**
 * Late-bound singleton references used by callbacks registered before all
 * service-worker collaborators have finished constructing at top level.
 */
export interface SwMutableRefs {
  bridge: NativeBridge | null;
  handlers: M1Handlers | null;
  cdpSessionTracker: CdpSessionTracker | null;
  humanHandoff: HumanHandoffManager | null;
  tabScheduler: TabScheduler | null;
}

export function reportSendFailure(context: string): void {
  console.warn(`[agy-chrome] failed to deliver ${context} over native bridge`);
}

export function broadcastUiStateChanged(): void {
  try {
    const res = chrome.runtime?.sendMessage?.({ type: "ui.state_changed" });
    if (res && typeof (res as Promise<unknown>).catch === "function") {
      void (res as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // No Popup or Side Panel currently open.
  }
}

export function scheduleLeaseExpiryAlarm(whenMs: number): void {
  try {
    void chrome.alarms?.create?.(LEASE_EXPIRY_ALARM_NAME, {
      when: Math.max(Date.now() + 100, whenMs),
    });
  } catch {
    // Non-fatal in environments without alarms API.
  }
}

export function resolveOriginFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : url;
  } catch {
    return url;
  }
}
