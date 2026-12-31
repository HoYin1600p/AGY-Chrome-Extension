import type { CdpPort } from "./debugger-transport.js";

export const INLINE_SNAPSHOT_QUIET_MS = 100;
export const INLINE_SNAPSHOT_MAX_SETTLE_MS = 450;
const HOST_SETTLE_TIMEOUT_BUFFER_MS = 100;
const SETTLE_ABORT_POLL_MS = 25;

export interface PostActionSnapshotSettleConfig {
  readonly quietMs?: number;
  readonly maxSettleMs?: number;
}

export interface SettleResult {
  readonly settled: boolean;
}

export interface SettleDomOptions {
  readonly tabId: number;
  readonly cdp: CdpPort;
  readonly attachmentGeneration?: string;
  readonly frameId?: string;
  readonly signal: AbortSignal;
  readonly remainingMs: number;
  readonly config?: PostActionSnapshotSettleConfig;
  readonly shouldAbortSettle?: () => boolean;
}

function clampFiniteMs(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

function buildQuietDomExpression(quietMs: number, maxSettleMs: number): string {
  const safeQuiet = clampFiniteMs(quietMs, 0);
  const safeMax = clampFiniteMs(maxSettleMs, 0);
  return `(function() {
  return new Promise(function(resolve) {
    var quietMs = ${safeQuiet};
    var maxMs = ${safeMax};
    var done = false;
    var quietTimer = null;
    var maxTimer = null;
    var observer = null;
    function finish(settled) {
      if (done) return;
      done = true;
      if (quietTimer !== null) clearTimeout(quietTimer);
      if (maxTimer !== null) clearTimeout(maxTimer);
      if (observer) {
        try { observer.disconnect(); } catch (_err) {}
        observer = null;
      }
      resolve({ settled: settled });
    }
    function scheduleQuiet() {
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = setTimeout(function() { finish(true); }, quietMs);
    }
    var target = document.documentElement || document;
    if (!target || typeof MutationObserver !== "function") {
      finish(true);
      return;
    }
    try {
      observer = new MutationObserver(function() { scheduleQuiet(); });
      observer.observe(target, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true
      });
    } catch (_err) {
      finish(false);
      return;
    }
    maxTimer = setTimeout(function() { finish(false); }, maxMs);
    scheduleQuiet();
  });
})()`;
}

/**
 * Runs a single bounded root-frame `Runtime.evaluate` (preferring an isolated
 * world when `frameId` is available) waiting for DOM mutations to settle for
 * `quietMs`, capped at `maxSettleMs` (and `remainingMs`) with a host-side
 * timer cap. Always disconnects the `MutationObserver` in cleanup and never
 * throws.
 */
export async function waitForDomQuiet(options: SettleDomOptions): Promise<SettleResult> {
  const quietMs = clampFiniteMs(
    options.config?.quietMs ?? INLINE_SNAPSHOT_QUIET_MS,
    INLINE_SNAPSHOT_QUIET_MS,
  );
  const maxConfigured = clampFiniteMs(
    options.config?.maxSettleMs ?? INLINE_SNAPSHOT_MAX_SETTLE_MS,
    0,
  );
  const safeRemainingMs = Number.isFinite(options.remainingMs)
    ? Math.max(0, options.remainingMs)
    : 0;
  const maxSettleMs = Math.min(maxConfigured, safeRemainingMs);

  if (maxSettleMs <= 0 || options.signal.aborted || options.shouldAbortSettle?.()) {
    return { settled: false };
  }

  let abortCleanup: (() => void) | undefined;
  let hostTimer: ReturnType<typeof setTimeout> | undefined;
  let abortPollTimer: ReturnType<typeof setInterval> | undefined;
  let hostTimedOut = false;
  let settleAborted = false;
  const isCancelled = (): boolean =>
    options.signal.aborted || hostTimedOut || settleAborted || Boolean(options.shouldAbortSettle?.());
  try {
    const runEval = async (): Promise<{ result?: { value?: unknown } } | null> => {
      let frameId = options.frameId;
      if (!frameId) {
        try {
          const treePromise = options.cdp.sendCommand<{ frameTree?: { frame?: { id?: string } } }>(
            { tabId: options.tabId },
            "Page.getFrameTree",
            {},
            options.attachmentGeneration,
            options.signal,
          );
          void treePromise.catch(() => undefined);
          const treeRes = await treePromise;
          if (typeof treeRes?.frameTree?.frame?.id === "string") {
            frameId = treeRes.frameTree.frame.id;
          }
        } catch {
          // Proceed to fallback below when root frame lookup is unsupported.
        }
      }
      if (isCancelled()) {
        return null;
      }
      let contextId: number | undefined;
      if (frameId) {
        try {
          const worldPromise = options.cdp.sendCommand<{ executionContextId?: number }>(
            { tabId: options.tabId },
            "Page.createIsolatedWorld",
            { frameId, worldName: "agy-dom-settle" },
            options.attachmentGeneration,
            options.signal,
          );
          void worldPromise.catch(() => undefined);
          const worldRes = await worldPromise;
          if (typeof worldRes?.executionContextId === "number") {
            contextId = worldRes.executionContextId;
          }
        } catch {
          // Fall back to default world when isolated world creation is unsupported.
        }
      }
      if (isCancelled()) {
        return null;
      }
      const evalParams: Record<string, unknown> = {
        expression: buildQuietDomExpression(quietMs, maxSettleMs),
        awaitPromise: true,
        returnByValue: true,
      };
      if (contextId !== undefined) {
        evalParams.contextId = contextId;
      }
      const evalPromise = options.cdp.sendCommand<{ result?: { value?: unknown } }>(
        { tabId: options.tabId },
        "Runtime.evaluate",
        evalParams,
        options.attachmentGeneration,
        options.signal,
      );
      // Attach a swallow handler so late rejections after abort/timeout never leak unhandled.
      void evalPromise.catch(() => undefined);
      return await evalPromise;
    };

    const evalTask = runEval();
    void evalTask.catch(() => undefined);

    const racePromises: Array<Promise<{ result?: { value?: unknown } } | null>> = [evalTask];
    const abortPromise = new Promise<null>((resolve) => {
      const onAbort = (): void => resolve(null);
      options.signal.addEventListener("abort", onAbort, { once: true });
      abortCleanup = () => options.signal.removeEventListener("abort", onAbort);
    });
    racePromises.push(abortPromise);
    const hostTimeoutPromise = new Promise<null>((resolve) => {
      hostTimer = setTimeout(() => {
        hostTimedOut = true;
        resolve(null);
      }, maxSettleMs + HOST_SETTLE_TIMEOUT_BUFFER_MS);
    });
    racePromises.push(hostTimeoutPromise);
    if (options.shouldAbortSettle) {
      racePromises.push(
        new Promise<null>((resolve) => {
          abortPollTimer = setInterval(() => {
            if (options.shouldAbortSettle?.()) {
              settleAborted = true;
              resolve(null);
            }
          }, SETTLE_ABORT_POLL_MS);
        }),
      );
    }

    const outcome = await Promise.race(racePromises);
    if (isCancelled() || outcome === null) {
      return { settled: false };
    }
    const val = outcome?.result?.value as { settled?: unknown } | undefined;
    return { settled: val?.settled === true };
  } catch {
    return { settled: false };
  } finally {
    if (abortPollTimer !== undefined) {
      clearInterval(abortPollTimer);
    }
    if (hostTimer !== undefined) {
      clearTimeout(hostTimer);
    }
    abortCleanup?.();
  }
}
