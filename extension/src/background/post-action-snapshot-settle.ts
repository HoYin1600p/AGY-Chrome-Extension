import type { CdpPort } from "./debugger-transport.js";

export const INLINE_SNAPSHOT_QUIET_MS = 100;
export const INLINE_SNAPSHOT_MAX_SETTLE_MS = 450;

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
  readonly signal: AbortSignal;
  readonly remainingMs: number;
  readonly config?: PostActionSnapshotSettleConfig;
}

function buildQuietDomExpression(quietMs: number, maxSettleMs: number): string {
  const safeQuiet = Math.max(0, Math.floor(quietMs));
  const safeMax = Math.max(0, Math.floor(maxSettleMs));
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
 * Runs a single bounded root-frame `Runtime.evaluate` waiting for DOM
 * mutations to settle for `quietMs`, capped at `maxSettleMs` (and
 * `remainingMs`). Always disconnects the `MutationObserver` in cleanup and
 * never throws.
 */
export async function waitForDomQuiet(options: SettleDomOptions): Promise<SettleResult> {
  const quietMs = options.config?.quietMs ?? INLINE_SNAPSHOT_QUIET_MS;
  const maxConfigured = options.config?.maxSettleMs ?? INLINE_SNAPSHOT_MAX_SETTLE_MS;
  const maxSettleMs = Math.min(maxConfigured, Math.max(0, options.remainingMs));

  if (maxSettleMs <= 0 || options.signal.aborted) {
    return { settled: false };
  }

  let abortCleanup: (() => void) | undefined;
  try {
    const evalPromise = options.cdp.sendCommand<{ result?: { value?: unknown } }>(
      { tabId: options.tabId },
      "Runtime.evaluate",
      {
        expression: buildQuietDomExpression(quietMs, maxSettleMs),
        awaitPromise: true,
        returnByValue: true,
      },
      options.attachmentGeneration,
      options.signal,
    );
    const abortPromise = new Promise<null>((resolve) => {
      const onAbort = (): void => resolve(null);
      options.signal.addEventListener("abort", onAbort, { once: true });
      abortCleanup = () => options.signal.removeEventListener("abort", onAbort);
    });
    // Attach a swallow handler so late rejections after abort never leak unhandled.
    void evalPromise.catch(() => undefined);

    const outcome = await Promise.race([evalPromise, abortPromise]);
    if (options.signal.aborted || outcome === null) {
      return { settled: false };
    }
    const val = outcome?.result?.value as { settled?: unknown } | undefined;
    return { settled: val?.settled === true };
  } catch {
    return { settled: false };
  } finally {
    abortCleanup?.();
  }
}
