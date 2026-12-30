import type { AttachmentGeneration } from "../shared/generated/protocol.js";

export const DEFAULT_IDLE_DETACH_MS = 300_000;

export interface IdleDetachControllerDeps {
  readonly idleMs?: number;
  readonly isAttached: (tabId: number) => boolean;
  readonly getAttachmentGeneration: (tabId: number) => AttachmentGeneration | undefined;
  readonly isBusy: (tabId: number) => boolean;
  readonly hasActiveTelemetryCapture: (tabId: number) => boolean;
  readonly detachTab: (
    tabId: number,
    reason: string,
    expectedLogicalGeneration: AttachmentGeneration,
  ) => Promise<boolean>;
  readonly onDetached?: (tabId: number) => void;
}

export type DetachNowResult =
  | { readonly ok: true; readonly detached: boolean }
  | { readonly ok: false; readonly error: string };

export interface IdleDetachController {
  markBusy(tabId: number): void;
  markIdle(tabId: number): void;
  clear(tabId: number): void;
  detachNow(tabId: number, reason?: string): Promise<DetachNowResult>;
}

const BUSY_TAB_MESSAGE =
  "Tab is currently busy or awaiting confirmation; wait a moment and try again.";

export function createIdleDetachController(
  deps: IdleDetachControllerDeps,
): IdleDetachController {
  const idleMs =
    typeof deps.idleMs === "number" && Number.isFinite(deps.idleMs) && deps.idleMs > 0
      ? deps.idleMs
      : DEFAULT_IDLE_DETACH_MS;
  const activeCountByTab = new Map<number, number>();
  const timersByTab = new Map<number, ReturnType<typeof setTimeout>>();

  function cancelTimer(tabId: number): void {
    const existing = timersByTab.get(tabId);
    if (existing !== undefined) {
      clearTimeout(existing);
      timersByTab.delete(tabId);
    }
  }

  function hasActiveRefs(tabId: number): boolean {
    return (activeCountByTab.get(tabId) ?? 0) > 0;
  }

  async function performProgrammaticDetach(tabId: number, reason: string): Promise<boolean> {
    if (!deps.isAttached(tabId)) {
      return false;
    }
    const gen = deps.getAttachmentGeneration(tabId);
    if (!gen) {
      return false;
    }
    const detached = await deps.detachTab(tabId, reason, gen);
    if (detached) {
      deps.onDetached?.(tabId);
    }
    return detached;
  }

  function scheduleIdleTimer(tabId: number): void {
    cancelTimer(tabId);
    if (!deps.isAttached(tabId)) {
      return;
    }
    const timer = setTimeout(() => {
      timersByTab.delete(tabId);
      if (hasActiveRefs(tabId) || !deps.isAttached(tabId)) {
        return;
      }
      if (deps.isBusy(tabId) || deps.hasActiveTelemetryCapture(tabId)) {
        scheduleIdleTimer(tabId);
        return;
      }
      void performProgrammaticDetach(tabId, "idle_auto_detach").catch(() => undefined);
    }, idleMs);
    timersByTab.set(tabId, timer);
  }

  function markBusy(tabId: number): void {
    cancelTimer(tabId);
    activeCountByTab.set(tabId, (activeCountByTab.get(tabId) ?? 0) + 1);
  }

  function markIdle(tabId: number): void {
    const next = (activeCountByTab.get(tabId) ?? 0) - 1;
    if (next > 0) {
      activeCountByTab.set(tabId, next);
      return;
    }
    activeCountByTab.delete(tabId);
    scheduleIdleTimer(tabId);
  }

  function clear(tabId: number): void {
    cancelTimer(tabId);
    activeCountByTab.delete(tabId);
  }

  async function detachNow(tabId: number, reason = "ui_hide_banner"): Promise<DetachNowResult> {
    if (!deps.isAttached(tabId)) {
      cancelTimer(tabId);
      return { ok: true, detached: false };
    }
    if (hasActiveRefs(tabId) || deps.isBusy(tabId)) {
      return { ok: false, error: BUSY_TAB_MESSAGE };
    }
    cancelTimer(tabId);
    const detached = await performProgrammaticDetach(tabId, reason);
    return { ok: true, detached };
  }

  return { markBusy, markIdle, clear, detachNow };
}
