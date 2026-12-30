/**
 * In-page takeover HUD overlay (closed Shadow-DOM pill, single IIFE bundle).
 *
 * Security invariants:
 * - Closed Shadow DOM (`attachShadow({ mode: "closed" })`).
 * - Idempotent mount guard prevents duplicate pills on reinjection.
 * - ONLY Pause and Stop buttons (ZERO Approve, Reject, or Resume controls/handlers).
 * - Document-scoped ref-counted suppression with short auto-expiry recovery
 *   timer (default 5000ms) so a dead SW never strands Pause/Stop disabled.
 * - Strictly CSP-clean: inline <style> inside closed Shadow DOM, zero innerHTML,
 *   zero remote assets/fonts, zero dynamic code.
 */

import { OVERLAY_SUPPRESSION_MAX_MS } from "../background/m4-constants.js";
import type { HandoffState } from "../background/m4-ports.js";

export const OVERLAY_HOST_TAG = "agy-chrome-overlay";
const OVERLAY_DATA_ATTR = "data-agy-overlay";
const DEFAULT_SUPPRESSION_MS = 5_000;
const MIN_SUPPRESSION_MS = 100;
const MOUNT_GUARD_KEY = "__agyChromeOverlayMountedV1";

interface OverlayStateMessage {
  type: "overlay.state_update" | "overlay.state";
  paused?: boolean;
  handoffState?: HandoffState;
  reason?: string;
  prompt?: string;
  unmount?: boolean;
}

interface OverlaySuppressMessage {
  type: "overlay.suppress";
  token: string;
  maxMs?: number;
  hidePixels?: boolean;
}

interface OverlayRestoreMessage {
  type: "overlay.restore";
  token: string;
}

interface OverlayUnmountMessage {
  type: "overlay.unmount";
}

type IncomingOverlayMessage =
  | OverlayStateMessage
  | OverlaySuppressMessage
  | OverlayRestoreMessage
  | OverlayUnmountMessage;

interface SuppressionEntry {
  timer: ReturnType<typeof setTimeout>;
  hidePixels: boolean;
}

interface OverlayController {
  unmount(): void;
}

declare global {
  var __agyChromeOverlayMountedV1: OverlayController | undefined;
}

const OVERLAY_STYLES = `
:host {
  all: initial;
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 2147483647;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  pointer-events: auto;
  display: block;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 12px;
  border-radius: 9999px;
  background: rgba(15, 23, 42, 0.94);
  color: #f8fafc;
  border: 1px solid rgba(148, 163, 184, 0.35);
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.35);
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  user-select: none;
  pointer-events: auto;
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 9999px;
  flex-shrink: 0;
  background: #22c55e;
}

.pill[data-mode="paused"] .dot {
  background: #f59e0b;
}

.pill[data-mode="action_needed"] .dot {
  background: #ef4444;
}

.label {
  white-space: nowrap;
  letter-spacing: 0.01em;
}

.actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: 2px;
}

button {
  appearance: none;
  border: 1px solid rgba(148, 163, 184, 0.4);
  border-radius: 9999px;
  padding: 4px 10px;
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  cursor: pointer;
  color: #f8fafc;
  background: rgba(51, 65, 85, 0.9);
  transition: background-color 120ms ease;
}

button:hover {
  background: rgba(71, 85, 105, 0.98);
}

button:focus-visible {
  outline: 2px solid #60a5fa;
  outline-offset: 1px;
}

button.stop {
  background: #dc2626;
  border-color: #ef4444;
}

button.stop:hover {
  background: #b91c1c;
}
`;

function resolveVisualState(
  paused: boolean,
  handoffState?: HandoffState,
): { mode: "active" | "paused" | "action_needed"; label: string } {
  if (handoffState === "waiting_for_human" || handoffState === "handoff_pending") {
    return { mode: "action_needed", label: "Action Needed" };
  }
  if (paused) {
    return { mode: "paused", label: "AGY Paused" };
  }
  return { mode: "active", label: "AGY Controlling" };
}

function sendDowngradeMessage(type: "overlay.pause" | "overlay.stop"): void {
  try {
    const maybePromise = chrome.runtime?.sendMessage?.({ type });
    if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === "function") {
      (maybePromise as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // Ignore extension context invalidation when SW restarts or extension reloads.
  }
}

export function mountOverlay(): OverlayController | null {
  if (typeof document === "undefined") return null;

  const existingController = globalThis[MOUNT_GUARD_KEY];
  if (existingController) return existingController;

  // Rely strictly on isolated-world guard; remove any pre-existing or spoofed hosts.
  if (typeof document.querySelectorAll === "function") {
    const staleHosts = document.querySelectorAll(OVERLAY_HOST_TAG);
    for (let i = 0; i < staleHosts.length; i++) {
      staleHosts[i]?.remove();
    }
  } else if (typeof document.querySelector === "function") {
    document.querySelector(OVERLAY_HOST_TAG)?.remove();
  }

  const parent = document.documentElement ?? document.body;
  if (!parent) return null;

  const host = document.createElement(OVERLAY_HOST_TAG);
  host.setAttribute(OVERLAY_DATA_ATTR, "1");
  host.style.position = "fixed";
  host.style.right = "16px";
  host.style.bottom = "16px";
  host.style.zIndex = "2147483647";
  host.style.pointerEvents = "auto";
  host.style.visibility = "visible";
  host.style.opacity = "1";

  const shadow = host.attachShadow({ mode: "closed" });

  const styleEl = document.createElement("style");
  styleEl.textContent = OVERLAY_STYLES;

  const pill = document.createElement("div");
  pill.className = "pill";
  pill.setAttribute("role", "status");
  pill.setAttribute("aria-live", "polite");
  pill.setAttribute("data-mode", "active");

  const dot = document.createElement("span");
  dot.className = "dot";
  dot.setAttribute("aria-hidden", "true");

  const label = document.createElement("span");
  label.className = "label";
  label.textContent = "AGY Controlling";

  const actions = document.createElement("div");
  actions.className = "actions";

  // Strictly downgrade-only controls: Pause and Stop ONLY.
  const pauseButton = document.createElement("button");
  pauseButton.type = "button";
  pauseButton.className = "pause";
  pauseButton.textContent = "Pause";
  pauseButton.setAttribute("aria-label", "Pause AGY control");
  const onPauseClick = (ev: MouseEvent) => {
    ev.stopPropagation();
    sendDowngradeMessage("overlay.pause");
  };
  pauseButton.addEventListener("click", onPauseClick);

  const stopButton = document.createElement("button");
  stopButton.type = "button";
  stopButton.className = "stop";
  stopButton.textContent = "Stop";
  stopButton.setAttribute("aria-label", "Emergency stop AGY control");
  const onStopClick = (ev: MouseEvent) => {
    ev.stopPropagation();
    sendDowngradeMessage("overlay.stop");
  };
  stopButton.addEventListener("click", onStopClick);

  actions.appendChild(pauseButton);
  actions.appendChild(stopButton);
  pill.appendChild(dot);
  pill.appendChild(label);
  pill.appendChild(actions);
  shadow.appendChild(styleEl);
  shadow.appendChild(pill);
  parent.appendChild(host);

  const suppressions = new Map<string, SuppressionEntry>();
  let unmounted = false;

  function applySuppressionStyles(): void {
    if (suppressions.size === 0) {
      host.style.pointerEvents = "auto";
      pill.style.pointerEvents = "auto";
      host.style.visibility = "visible";
      host.style.opacity = "1";
      return;
    }

    host.style.pointerEvents = "none";
    pill.style.pointerEvents = "none";

    let shouldHidePixels = false;
    for (const entry of suppressions.values()) {
      if (entry.hidePixels) {
        shouldHidePixels = true;
        break;
      }
    }

    if (shouldHidePixels) {
      host.style.visibility = "hidden";
      host.style.opacity = "0";
    } else {
      host.style.visibility = "visible";
      host.style.opacity = "1";
    }
  }

  function clearSuppressionToken(token: string): void {
    const existing = suppressions.get(token);
    if (!existing) return;
    clearTimeout(existing.timer);
    suppressions.delete(token);
    applySuppressionStyles();
  }

  function addSuppressionToken(token: string, maxMs?: number, hidePixels = true): void {
    if (typeof token !== "string" || token.length === 0) return;
    const prev = suppressions.get(token);
    if (prev) clearTimeout(prev.timer);

    const rawDuration =
      typeof maxMs === "number" && Number.isFinite(maxMs) ? maxMs : DEFAULT_SUPPRESSION_MS;
    const durationMs = Math.max(
      MIN_SUPPRESSION_MS,
      Math.min(OVERLAY_SUPPRESSION_MAX_MS, rawDuration),
    );

    const timer = setTimeout(() => {
      if (unmounted) return;
      suppressions.delete(token);
      applySuppressionStyles();
    }, durationMs);

    suppressions.set(token, { timer, hidePixels: hidePixels !== false });
    applySuppressionStyles();
  }

  function updateState(paused: boolean, handoffState?: HandoffState, reason?: string): void {
    const visual = resolveVisualState(paused, handoffState);
    pill.setAttribute("data-mode", visual.mode);
    label.textContent = visual.label;
    if (typeof reason === "string" && reason.length > 0) {
      pill.title = reason;
    } else {
      pill.removeAttribute("title");
    }
  }

  function unmount(): void {
    if (unmounted) return;
    unmounted = true;

    for (const entry of suppressions.values()) {
      clearTimeout(entry.timer);
    }
    suppressions.clear();

    pauseButton.removeEventListener("click", onPauseClick);
    stopButton.removeEventListener("click", onStopClick);

    try {
      chrome.runtime?.onMessage?.removeListener?.(onMessage);
    } catch {
      // Ignore invalidation during teardown.
    }

    host.remove();
    if (globalThis[MOUNT_GUARD_KEY] === controller) {
      delete globalThis[MOUNT_GUARD_KEY];
    }
  }

  const onMessage = (message: unknown): void => {
    if (unmounted || !message || typeof message !== "object") return;
    const msg = message as Partial<IncomingOverlayMessage>;
    if (typeof msg.type !== "string") return;

    if (msg.type === "overlay.unmount") {
      unmount();
      return;
    }

    if (msg.type === "overlay.state_update" || msg.type === "overlay.state") {
      if (msg.unmount) {
        unmount();
        return;
      }
      updateState(Boolean(msg.paused), msg.handoffState, msg.reason);
      return;
    }

    if (msg.type === "overlay.suppress") {
      addSuppressionToken(
        typeof msg.token === "string" ? msg.token : "",
        msg.maxMs,
        msg.hidePixels,
      );
      return;
    }

    if (msg.type === "overlay.restore") {
      if (typeof msg.token === "string") {
        clearSuppressionToken(msg.token);
      }
    }
  };

  try {
    chrome.runtime?.onMessage?.addListener?.(onMessage);
  } catch {
    // Non-fatal in non-extension contexts.
  }

  const controller: OverlayController = { unmount };
  globalThis[MOUNT_GUARD_KEY] = controller;
  return controller;
}

// Auto-mount only when injected into a real document with extension runtime messaging.
if (
  typeof document !== "undefined" &&
  typeof chrome !== "undefined" &&
  typeof chrome.runtime?.onMessage?.addListener === "function"
) {
  mountOverlay();
}
