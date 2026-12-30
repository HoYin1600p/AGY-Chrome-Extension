import { useEffect, useState } from "preact/hooks";
import type { ExtendedUiMessage, UiStateSnapshot } from "../../background/human-handoff.js";

export interface SwActionResponse {
  ok?: boolean;
  state?: UiStateSnapshot;
  error?: string | { message?: string };
}

export function formatError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg.length > 0) return msg;
  }
  return "Request failed.";
}

export function sendUiMessage(message: ExtendedUiMessage): Promise<SwActionResponse> {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response: unknown) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message ?? "Extension runtime error."));
          return;
        }
        resolve((response ?? {}) as SwActionResponse);
      });
    } catch (err) {
      reject(err);
    }
  });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatCountdown(expiresAtMs: number, nowMs: number): string {
  const remaining = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000));
  if (remaining === 0) return "Expired";
  const mins = Math.floor(remaining / 60);
  const secs = remaining % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function truncateText(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

export function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function useUiStateSubscription(
  refreshState: () => Promise<void>,
  options?: { withClock?: boolean; onMount?: () => void },
): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const withClock = options?.withClock === true;
  const onMount = options?.onMount;

  useEffect(() => {
    onMount?.();
    void refreshState();
    const pollTimer = window.setInterval(() => {
      void refreshState();
    }, 2000);
    const clockTimer = withClock
      ? window.setInterval(() => {
          setNowMs(Date.now());
        }, 1000)
      : null;

    const onMessage = (msg: unknown) => {
      if (
        msg &&
        typeof msg === "object" &&
        (msg as { type?: unknown }).type === "ui.state_changed"
      ) {
        void refreshState();
      }
    };
    chrome.runtime?.onMessage?.addListener?.(onMessage);

    return () => {
      window.clearInterval(pollTimer);
      if (clockTimer !== null) window.clearInterval(clockTimer);
      chrome.runtime?.onMessage?.removeListener?.(onMessage);
    };
  }, [refreshState, withClock, onMount]);

  return nowMs;
}
