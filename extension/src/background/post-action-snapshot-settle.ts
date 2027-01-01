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

function buildSettleOverlayHelpersSource(): string {
  return `    function isOverlaySelf(node) {
      if (!node || node.nodeType !== 1) return false;
      var tag = typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
      if (tag === "AGY-CHROME-OVERLAY") return true;
      try {
        if (typeof node.getAttribute === "function" && node.getAttribute("data-agy-overlay") === "1") {
          return true;
        }
      } catch (_err) {}
      return false;
    }
    function isOverlayNode(node) {
      var cur = node;
      var steps = 0;
      while (cur && steps <= 8) {
        if (isOverlaySelf(cur)) return true;
        cur = cur.parentNode || (cur.nodeType === 11 ? cur.host : null);
        steps += 1;
      }
      return false;
    }
    function isOverlayRecord(record) {
      if (!record || typeof record !== "object") return false;
      if (record.target && isOverlayNode(record.target)) return true;
      if (record.type === "childList") {
        var added = record.addedNodes;
        var removed = record.removedNodes;
        var hasNode = false;
        if (added && typeof added.length === "number") {
          for (var a = 0; a < added.length; a++) {
            hasNode = true;
            if (!isOverlayNode(added[a])) return false;
          }
        }
        if (removed && typeof removed.length === "number") {
          for (var r = 0; r < removed.length; r++) {
            hasNode = true;
            if (!isOverlayNode(removed[r])) return false;
          }
        }
        if (hasNode) return true;
      }
      return false;
    }
    function isModalElement(el) {
      if (!el || el.nodeType !== 1) return false;
      try {
        if (typeof el.matches === "function") {
          return Boolean(el.matches(MODAL_SELECTOR));
        }
      } catch (_err) {}
      try {
        var tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
        if (tag === "DIALOG" && typeof el.hasAttribute === "function" && el.hasAttribute("open")) {
          return true;
        }
        if (typeof el.getAttribute === "function") {
          var role = el.getAttribute("role");
          if (role === "dialog" || role === "alertdialog") return true;
          if (el.getAttribute("aria-modal") === "true") return true;
        }
      } catch (_err2) {}
      return false;
    }
    function hasOpenShadowModal(el, state) {
      if (!el || el.nodeType !== 1) return false;
      var sr = null;
      try { sr = el.shadowRoot || null; } catch (_err) {
        if (state) state.noShadowRoot.add(el);
        return false;
      }
      if (!sr) {
        if (state) state.noShadowRoot.add(el);
        return false;
      }
      if (typeof sr.querySelector !== "function") return false;
      try {
        return Boolean(sr.querySelector(MODAL_SELECTOR));
      } catch (_err2) {
        return false;
      }
    }
    function isInModalContext(node) {
      var cur = node;
      var steps = 0;
      while (cur && steps <= 8) {
        if (isModalElement(cur)) return true;
        cur = cur.parentNode || (cur.nodeType === 11 ? cur.host : null);
        steps += 1;
      }
      return false;
    }
    function getShadowDepth(node) {
      var depth = 0;
      var cur = node;
      while (cur && depth <= MAX_SHADOW_DEPTH) {
        if (cur.nodeType === 11 && cur.host) {
          depth += 1;
          cur = cur.host;
        } else {
          cur = cur.parentNode || null;
        }
      }
      return depth;
    }`;
}

function buildSettleDiscoveryHelpersSource(): string {
  return `    function createScanState(maxNodes, deadlineMs) {
      return {
        scanned: new WeakSet(),
        probedShadowModal: new WeakSet(),
        noShadowRoot: new WeakSet(),
        scannedCount: 0,
        visitCount: 0,
        maxNodes: maxNodes,
        deadlineMs: deadlineMs,
        hitNodeCap: false,
        hitTimeCap: false,
        hitModalNodeCap: false,
        newlyAttached: 0
      };
    }
    function observeShadowRoot(sr) {
      if (!sr || typeof sr !== "object") return false;
      if (observedRoots.has(sr)) return false;
      if (shadowCount >= MAX_SHADOW_ROOTS) {
        rootOverflow = true;
        return false;
      }
      try {
        observer.observe(sr, obsOpts);
        observedRoots.add(sr);
        shadowCount += 1;
        return true;
      } catch (_err) {
        return false;
      }
    }
    function pushElementChildren(stack, container, depth, inModal) {
      var list = container && container.children;
      if (!list || typeof list.length !== "number") {
        list = container && container.childNodes;
      }
      if (!list || typeof list.length !== "number") return;
      for (var i = list.length - 1; i >= 0; i--) {
        var child = list[i];
        if (child && child.nodeType === 1) {
          stack.push({ node: child, depth: depth, inModal: inModal });
        }
      }
    }
    function isDiscoveryExpired(state, forceClockCheck) {
      if (state.deadlineMs === null) return false;
      if (!forceClockCheck && state.visitCount > 0 && (state.visitCount & 63) !== 0) return false;
      return Date.now() >= state.deadlineMs;
    }
    function tryChargeNode(el, state, forceClockCheck, markOverflowOnCap, inModal) {
      if (!el || typeof el !== "object") return false;
      if (state.hitNodeCap || state.hitTimeCap) return false;
      state.visitCount += 1;
      var alreadyCounted = state.scanned.has(el) || state.probedShadowModal.has(el);
      if (!alreadyCounted && state.scannedCount >= state.maxNodes) {
        state.hitNodeCap = true;
        if (inModal) state.hitModalNodeCap = true;
        if (markOverflowOnCap) nodeOverflow = true;
        return false;
      }
      if (isDiscoveryExpired(state, forceClockCheck)) {
        state.hitTimeCap = true;
        if (inModal) state.hitModalNodeCap = true;
        if (markOverflowOnCap) nodeOverflow = true;
        return false;
      }
      if (!alreadyCounted) {
        state.scannedCount += 1;
      }
      return true;
    }
    function scanSubtree(root, startDepth, startInModal, state) {
      if (done || !root || root.nodeType !== 1 || state.hitNodeCap || state.hitTimeCap) return;
      var stack = [{ node: root, depth: startDepth, inModal: startInModal }];
      while (stack.length > 0) {
        if (done) return;
        var item = stack.pop();
        var node = item.node;
        var depth = item.depth;
        var inModal = item.inModal;
        if (!node || typeof node !== "object" || state.scanned.has(node)) continue;
        if (!tryChargeNode(node, state, false, false, inModal)) break;
        state.scanned.add(node);
        if (isOverlaySelf(node)) continue;
        if (!inModal && isModalElement(node)) {
          inModal = true;
        }
        var sr = null;
        if (!state.noShadowRoot.has(node)) {
          try { sr = node.shadowRoot || null; } catch (_err) {}
        }
        if (sr) {
          if (depth >= MAX_SHADOW_DEPTH) {
            depthOverflow = true;
          } else {
            if (observeShadowRoot(sr)) {
              state.newlyAttached += 1;
            }
            pushElementChildren(stack, sr, depth + 1, inModal);
          }
        }
        pushElementChildren(stack, node, depth, inModal);
      }
    }
    function updateModalDiscoveryComplete() {
      modalDiscoveryComplete =
        !modalTruncated &&
        !nodeOverflow &&
        !rootOverflow &&
        !depthOverflow &&
        !batchOverflow &&
        !discoveryIncomplete;
    }
    function probeShadowModalCandidate(el, state, confirmedModalHosts, shadowModalHosts) {
      if (!el || el.nodeType !== 1) return true;
      if (confirmedModalHosts.has(el) || state.probedShadowModal.has(el)) return true;
      if (!tryChargeNode(el, state, true, true, false)) return false;
      state.probedShadowModal.add(el);
      if (hasOpenShadowModal(el, state)) {
        confirmedModalHosts.add(el);
        shadowModalHosts.push(el);
      }
      return true;
    }
    function discoverRoots() {
      var discoveryBudgetMs = maxMs < MAX_DISCOVERY_MS ? maxMs : MAX_DISCOVERY_MS;
      var state = createScanState(MAX_SCAN_NODES, Date.now() + discoveryBudgetMs);
      var confirmedModalHosts = new WeakSet();
      if (typeof document.querySelectorAll === "function") {
        try {
          var modals = document.querySelectorAll(MODAL_SELECTOR);
          if (modals && typeof modals.length === "number") {
            if (modals.length > MAX_MODAL_CANDIDATES) {
              modalTruncated = true;
            }
            var limit = modals.length < MAX_MODAL_CANDIDATES ? modals.length : MAX_MODAL_CANDIDATES;
            for (var m = 0; m < limit; m++) {
              if (done) break;
              if (state.hitNodeCap || state.hitTimeCap) {
                nodeOverflow = true;
                break;
              }
              var modalEl = modals[m];
              if (modalEl && modalEl.nodeType === 1) {
                confirmedModalHosts.add(modalEl);
                scanSubtree(modalEl, 0, true, state);
              }
            }
            if (state.hitModalNodeCap) {
              nodeOverflow = true;
            }
          }
        } catch (_err) {}
      }
      if (!done && !state.hitNodeCap && !state.hitTimeCap) {
        var shadowModalHosts = [];
        if (typeof document.querySelectorAll === "function") {
          try {
            var openEls = document.querySelectorAll("[open]");
            if (openEls && typeof openEls.length === "number") {
              for (var oe = 0; oe < openEls.length; oe++) {
                if (done || !probeShadowModalCandidate(openEls[oe], state, confirmedModalHosts, shadowModalHosts)) break;
              }
            }
          } catch (_errOpen) {}
        }
        var bodyForShadowModals = document.body;
        if (!done && !state.hitNodeCap && !state.hitTimeCap && bodyForShadowModals) {
          var bmChildren = bodyForShadowModals.children;
          if (!bmChildren || typeof bmChildren.length !== "number") {
            bmChildren = bodyForShadowModals.childNodes;
          }
          if (bmChildren && typeof bmChildren.length === "number") {
            for (var bm = bmChildren.length - 1; bm >= 0; bm--) {
              if (done || !probeShadowModalCandidate(bmChildren[bm], state, confirmedModalHosts, shadowModalHosts)) break;
            }
          }
        }
        if (shadowModalHosts.length > MAX_MODAL_CANDIDATES) {
          modalTruncated = true;
        }
        var smLimit = shadowModalHosts.length < MAX_MODAL_CANDIDATES ? shadowModalHosts.length : MAX_MODAL_CANDIDATES;
        for (var sm = 0; sm < smLimit; sm++) {
          if (done) break;
          if (state.hitNodeCap || state.hitTimeCap) {
            nodeOverflow = true;
            break;
          }
          scanSubtree(shadowModalHosts[sm], 0, true, state);
        }
        if (state.hitModalNodeCap) {
          nodeOverflow = true;
        }
      }
      var body = document.body;
      if (body && !done && !state.hitNodeCap && !state.hitTimeCap) {
        var bodySr = null;
        try { bodySr = body.shadowRoot || null; } catch (_err2) {}
        if (bodySr) {
          if (observeShadowRoot(bodySr)) {
            state.newlyAttached += 1;
          }
          var bodySrChildren = bodySr.children;
          if (!bodySrChildren || typeof bodySrChildren.length !== "number") {
            bodySrChildren = bodySr.childNodes;
          }
          if (bodySrChildren && typeof bodySrChildren.length === "number") {
            for (var bs = bodySrChildren.length - 1; bs >= 0; bs--) {
              if (done || state.hitNodeCap || state.hitTimeCap) break;
              var bsc = bodySrChildren[bs];
              if (bsc && bsc.nodeType === 1) {
                scanSubtree(bsc, 1, isModalElement(bsc), state);
              }
            }
          }
        }
        var bodyChildren = body.children;
        if (!bodyChildren || typeof bodyChildren.length !== "number") {
          bodyChildren = body.childNodes;
        }
        if (bodyChildren && typeof bodyChildren.length === "number") {
          for (var b = bodyChildren.length - 1; b >= 0; b--) {
            if (done || state.hitNodeCap || state.hitTimeCap) break;
            var bc = bodyChildren[b];
            if (bc && bc.nodeType === 1) {
              scanSubtree(bc, 0, isModalElement(bc), state);
            }
          }
        }
      } else if (!body && !done && !state.hitNodeCap && !state.hitTimeCap && document.documentElement && document.documentElement.nodeType === 1) {
        scanSubtree(document.documentElement, 0, false, state);
      }
      if (!state.hitTimeCap && isDiscoveryExpired(state, true)) {
        state.hitTimeCap = true;
      }
      if (state.hitNodeCap || state.hitTimeCap) {
        discoveryIncomplete = true;
      }
      updateModalDiscoveryComplete();
      return state.newlyAttached;
    }`;
}

function buildSettleObserverBodySource(): string {
  return `    function handleMutations(records) {
      if (done) return;
      var hasRecords = records && typeof records.length === "number" && records.length > 0;
      var anyRelevant = !hasRecords;
      var batchState = null;
      if (hasRecords) {
        for (var i = 0; i < records.length; i++) {
          var rec = records[i];
          if (isOverlayRecord(rec)) continue;
          anyRelevant = true;
          var added = rec && rec.addedNodes;
          if (added && typeof added.length === "number" && added.length > 0) {
            if (!batchState) {
              batchState = createScanState(MAX_BATCH_SCAN_NODES, null);
            }
            for (var j = 0; j < added.length; j++) {
              if (done || batchState.hitNodeCap) break;
              var addedNode = added[j];
              if (addedNode && addedNode.nodeType === 1) {
                scanSubtree(addedNode, getShadowDepth(addedNode), isInModalContext(addedNode), batchState);
              }
            }
            if (batchState.hitNodeCap || batchState.hitModalNodeCap) {
              batchOverflow = true;
              batchOverflowWave += 1;
            }
          }
        }
        if (batchState) {
          updateModalDiscoveryComplete();
        }
      }
      if (!anyRelevant) return;
      scheduleQuiet();
    }
    function scheduleQuiet() {
      if (done) return;
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = setTimeout(function() {
        quietTimer = null;
        if (done) return;
        if (!didQuietRescan || (batchOverflow && rescannedOverflowWave !== batchOverflowWave)) {
          var wasBatchOverflow = batchOverflow;
          var rescanWave = batchOverflowWave;
          didQuietRescan = true;
          if (wasBatchOverflow) {
            rescannedOverflowWave = rescanWave;
          }
          var newlyAttached = discoverRoots();
          if (done) return;
          if (
            wasBatchOverflow &&
            batchOverflowWave === rescanWave &&
            !nodeOverflow &&
            !rootOverflow &&
            !depthOverflow &&
            !modalTruncated &&
            !discoveryIncomplete
          ) {
            batchOverflow = false;
            updateModalDiscoveryComplete();
          }
          if (newlyAttached > 0) {
            scheduleQuiet();
            return;
          }
        }
        updateModalDiscoveryComplete();
        if (maxMs > 0 && Date.now() >= settleDeadlineMs) {
          finish(false);
          return;
        }
        finish(modalDiscoveryComplete);
      }, quietMs);
    }
    var target = document.documentElement || document;
    if (!target || typeof MutationObserver !== "function") {
      finish(true);
      return;
    }
    // Install maxTimer before initial shadow-root discovery so discovery is bounded by maxMs.
    var settleDeadlineMs = Date.now() + maxMs;
    maxTimer = setTimeout(function() { finish(false); }, maxMs);
    try {
      observer = new MutationObserver(handleMutations);
      observer.observe(target, obsOpts);
      observedRoots.add(target);
    } catch (_err) {
      finish(false);
      return;
    }
    discoverRoots();
    if (!done) {
      scheduleQuiet();
    }`;
}

function buildQuietDomExpression(quietMs: number, maxSettleMs: number): string {
  const safeQuiet = clampFiniteMs(quietMs, 0);
  const safeMax = clampFiniteMs(maxSettleMs, 0);
  return `(function() {
  return new Promise(function(resolve) {
    var MAX_SHADOW_ROOTS = 1024;
    var MAX_SCAN_NODES = 50000;
    var MAX_DISCOVERY_MS = 20;
    var MAX_BATCH_SCAN_NODES = 256;
    var MAX_SHADOW_DEPTH = 12;
    var MAX_MODAL_CANDIDATES = 32;
    var MODAL_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
    var quietMs = ${safeQuiet};
    var maxMs = ${safeMax};
    var done = false;
    var quietTimer = null;
    var maxTimer = null;
    var observer = null;
    var observedRoots = new WeakSet();
    var shadowCount = 0;
    var rootOverflow = false;
    var depthOverflow = false;
    var nodeOverflow = false;
    var batchOverflow = false;
    var modalTruncated = false;
    var discoveryIncomplete = false;
    var modalDiscoveryComplete = true;
    var didQuietRescan = false;
    var batchOverflowWave = 0;
    var rescannedOverflowWave = 0;
    var obsOpts = {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true
    };
    function finish(settled) {
      if (done) return;
      done = true;
      if (quietTimer !== null) {
        clearTimeout(quietTimer);
        quietTimer = null;
      }
      if (maxTimer !== null) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
      if (observer) {
        try { observer.disconnect(); } catch (_err) {}
        observer = null;
      }
      resolve({ settled: settled });
    }
${buildSettleOverlayHelpersSource()}
${buildSettleDiscoveryHelpersSource()}
${buildSettleObserverBodySource()}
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
          if (typeof treeRes.frameTree?.frame?.id === "string") {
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
          if (typeof worldRes.executionContextId === "number") {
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

    // When host abort/timeout wins the race, the in-page script still cleans up
    // its timers and disconnects its single MutationObserver under maxTimer.
    const outcome = await Promise.race(racePromises);
    if (isCancelled() || outcome === null) {
      return { settled: false };
    }
    const val = outcome.result?.value as { settled?: unknown } | undefined;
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
