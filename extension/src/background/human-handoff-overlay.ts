/**
 * Dynamic programmatic overlay injector/updater/remover using
 * `chrome.scripting.executeScript` and `chrome.tabs.sendMessage`.
 */

import { OVERLAY_SUPPRESSION_MAX_MS } from "./m4-constants.js";
import type { OverlayMessage } from "./m4-ports.js";
import type {
  OverlayStatePayload,
  OverlaySyncController,
  OverlaySyncControllerOptions,
  ScriptingApiLike,
  TabsMessagingApiLike,
} from "./human-handoff-types.js";

const UNINJECTABLE_SCHEMES = new Set<string>([
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "chrome-search:",
  "edge:",
  "brave:",
  "devtools:",
  "view-source:",
  "file:",
  "about:",
  "javascript:",
  "data:",
  "blob:",
]);

const UNINJECTABLE_HOSTS = new Set<string>([
  "chromewebstore.google.com",
  "chrome.google.com",
]);

export function isInjectableTabUrl(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (UNINJECTABLE_SCHEMES.has(parsed.protocol)) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (UNINJECTABLE_HOSTS.has(parsed.hostname)) {
    if (parsed.hostname === "chromewebstore.google.com") return false;
    if (parsed.pathname.startsWith("/webstore")) return false;
  }
  return true;
}

/**
 * Creates a dynamic overlay sync controller that cleanly ignores protected or
 * uninjectable origins.
 */
export function createOverlaySyncController(
  options: OverlaySyncControllerOptions = {},
): OverlaySyncController {
  const scripting =
    options.scripting ??
    (globalThis as { chrome?: { scripting?: ScriptingApiLike } }).chrome?.scripting;
  const tabs =
    options.tabs ?? (globalThis as { chrome?: { tabs?: TabsMessagingApiLike } }).chrome?.tabs;
  const overlayScriptFile = options.overlayScriptFile ?? "content/overlay.js";
  const isHudEnabled = options.isHudEnabled ?? (() => true);
  const isUrlAllowed = options.isUrlAllowed;

  async function canInjectTab(tabId: number, knownUrl?: string): Promise<boolean> {
    let url = knownUrl;
    if (url === undefined) {
      if (typeof tabs?.get !== "function") return false;
      try {
        const tab = await tabs.get(tabId);
        url = tab?.url;
      } catch {
        return false;
      }
    }
    if (!isInjectableTabUrl(url)) return false;
    if (isUrlAllowed) {
      try {
        if (!isUrlAllowed(url!)) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  async function trySendMessage(
    tabId: number,
    message: OverlayMessage | { type: "overlay.state_update"; paused: boolean; unmount: true },
  ): Promise<boolean> {
    if (typeof tabs?.sendMessage !== "function") return false;
    try {
      await tabs.sendMessage(tabId, message);
      return true;
    } catch {
      return false;
    }
  }

  return {
    async syncTab(tabId: number, state: OverlayStatePayload, knownUrl?: string): Promise<boolean> {
      if (state.unmount || !isHudEnabled()) {
        await trySendMessage(tabId, {
          type: "overlay.state_update",
          paused: state.paused,
          unmount: true,
        });
        return false;
      }

      if (!(await canInjectTab(tabId, knownUrl))) {
        return false;
      }

      const message: OverlayMessage = {
        type: "overlay.state_update",
        paused: state.paused,
        handoffState: state.handoffState,
        reason: state.reason,
        prompt: state.prompt,
      };

      // Fast path: update already-mounted overlay without re-injecting.
      if (await trySendMessage(tabId, message)) {
        return true;
      }

      // Inject idempotent closed Shadow-DOM overlay bundle and push initial state.
      if (typeof scripting?.executeScript !== "function") {
        return false;
      }
      try {
        await scripting.executeScript({
          target: { tabId },
          files: [overlayScriptFile],
        });
      } catch {
        return false;
      }

      return trySendMessage(tabId, message);
    },

    async removeTab(tabId: number): Promise<void> {
      await trySendMessage(tabId, {
        type: "overlay.state_update",
        paused: false,
        unmount: true,
      });
    },

    async suppress(tabId: number, token: string, maxMs = 5_000, hidePixels = true): Promise<void> {
      const clampedMs = Math.max(100, Math.min(OVERLAY_SUPPRESSION_MAX_MS, maxMs));
      const payload: OverlayMessage & { hidePixels?: boolean } = {
        type: "overlay.suppress",
        token,
        maxMs: clampedMs,
        hidePixels,
      };
      await trySendMessage(tabId, payload);
    },

    async restore(tabId: number, token: string): Promise<void> {
      await trySendMessage(tabId, {
        type: "overlay.restore",
        token,
      });
    },
  };
}
