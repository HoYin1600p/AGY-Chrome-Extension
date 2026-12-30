import { DEFAULT_MCP_OUTPUT_BUDGET_BYTES } from "../shared/framing.js";
import type {
  AttachmentGeneration,
  ScreenshotInput,
  ScreenshotOutput,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import {
  assertScreenshotGuards,
  detachAndClearTargetIfCurrent,
  hasActiveDialogOnTab,
  isRecoveryEligibleForCaller,
  makeScreenshotUnavailableError,
} from "./read-handlers-guards.js";
import {
  buildScreenshotCdpParams,
  computeClipOrigin,
  readDevicePixelRatio,
} from "./read-handlers-metrics.js";
import {
  acquireScreenshotSlot,
  applyScrollDeltaToAnnotations,
  filterLiveAnnotations,
  prepareScreenshotAnnotations,
  readPostSlotScrollMetrics,
  runVerifyScreenshotPreflight,
} from "./read-handlers-screenshot-prep.js";
import {
  type ReadHandlerDeps,
  type ResolvedScreenshotOptions,
  type ScreenshotGuardContext,
  type ScreenshotLifecycle,
  type ScreenshotPhaseResult,
  type ScrollAndContentMetrics,
  createAbortError,
  isAbortError,
  raceWithSignal,
} from "./read-handlers-types.js";
import { type AnnotationBox, processScreenshotImage } from "./screenshot-capture.js";
import type { ElementRefEntry } from "./target-resolver.js";

export function createScreenshotLifecycle(
  deps: ReadHandlerDeps,
  tabId: number,
  ownTokenIds: ReadonlySet<string>,
): ScreenshotLifecycle {
  let releaseSlotFn: (() => void) | null = null;
  let orphanTimer: ReturnType<typeof setTimeout> | null = null;
  let encodeOrphanTimer: ReturnType<typeof setTimeout> | null = null;
  let permitOrphanReleased = false;
  let tabCleared = false;
  let explicitlyBlockedObserved = false;

  const orphanCeilingMs = Math.max(
    10,
    deps.screenshotOrphanCeilingMs ?? Math.min(2_000, deps.screenshotTimeoutMs),
  );

  const releaseGateSlot = (): void => {
    if (!releaseSlotFn) return;
    const fn = releaseSlotFn;
    releaseSlotFn = null;
    fn();
  };

  const clearInFlightTab = (): void => {
    if (tabCleared) return;
    tabCleared = true;
    deps.inFlightCaptureTabs.delete(tabId);
  };

  const lifecycle: ScreenshotLifecycle = {
    orphanCeilingMs,
    cdpPendingOnTab: false,
    cdpPendingAtTimeout: false,
    ownedAttachmentGen: undefined,
    captureSettled: true,
    encodeSettled: true,
    handlerDone: false,
    setReleaseSlotFn(fn) {
      releaseSlotFn = fn;
    },
    markPermitOrphanReleased() {
      permitOrphanReleased = true;
      lifecycle.maybeFinalizeResources();
    },
    clearOrphanTimer() {
      if (orphanTimer !== null) {
        clearTimeout(orphanTimer);
        orphanTimer = null;
      }
    },
    maybeFinalizeResources() {
      if (lifecycle.captureSettled || permitOrphanReleased) {
        // Decouple global screenshot permit release from modal-tab attachment recovery.
        releaseGateSlot();
      }
      if (lifecycle.captureSettled) {
        lifecycle.clearOrphanTimer();
      }
      if (lifecycle.encodeSettled && encodeOrphanTimer !== null) {
        clearTimeout(encodeOrphanTimer);
        encodeOrphanTimer = null;
      }
      if ((lifecycle.captureSettled || permitOrphanReleased) && lifecycle.encodeSettled && lifecycle.handlerDone) {
        clearInFlightTab();
      }
    },
    armEncodeOrphanCeiling() {
      if (lifecycle.encodeSettled || encodeOrphanTimer !== null) return;
      encodeOrphanTimer = setTimeout(() => {
        encodeOrphanTimer = null;
        if (!lifecycle.encodeSettled) {
          lifecycle.encodeSettled = true;
          lifecycle.maybeFinalizeResources();
        }
      }, orphanCeilingMs);
    },
    armOrphanCeiling() {
      if (lifecycle.captureSettled || orphanTimer !== null) return;
      orphanTimer = setTimeout(() => {
        orphanTimer = null;
        if (lifecycle.captureSettled) return;
        lifecycle.captureSettled = true;
        permitOrphanReleased = true;
        lifecycle.cdpPendingOnTab = false;
        // Decouple permit release from modal-tab recovery: only detach when no dialog is active.
        if (
          !hasActiveDialogOnTab(deps, tabId) &&
          isRecoveryEligibleForCaller(deps, tabId, ownTokenIds, lifecycle.handlerDone) &&
          lifecycle.ownedAttachmentGen !== undefined
        ) {
          detachAndClearTargetIfCurrent(
            deps,
            tabId,
            lifecycle.ownedAttachmentGen,
            "screenshot_orphan_timeout",
          );
        }
        lifecycle.maybeFinalizeResources();
      }, orphanCeilingMs);
    },
    trackCapturePromise(promise) {
      const onSettled = (): void => {
        lifecycle.captureSettled = true;
        lifecycle.cdpPendingOnTab = false;
        lifecycle.maybeFinalizeResources();
      };
      void promise.then(onSettled, onSettled);
    },
    trackEncodePromise(promise) {
      const onSettled = (): void => {
        lifecycle.encodeSettled = true;
        lifecycle.maybeFinalizeResources();
      };
      void promise.then(onSettled, onSettled);
    },
    isExplicitlyBlocked() {
      return explicitlyBlockedObserved;
    },
    setExplicitlyBlocked() {
      explicitlyBlockedObserved = true;
    },
  };
  return lifecycle;
}

function awaitCapturePayload(
  deps: ReadHandlerDeps,
  lifecycle: ScreenshotLifecycle,
  tabId: number,
  cdpPromise: Promise<{ data?: string }>,
  phaseSignal: AbortSignal,
  captureTimeoutMs: number,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const abortOrTimeout = (reason: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      phaseSignal.removeEventListener("abort", onAbort);
      // If dialog opened mid-capture, release global slot promptly without detaching modal tab.
      if (hasActiveDialogOnTab(deps, tabId)) {
        lifecycle.markPermitOrphanReleased();
      } else {
        lifecycle.armOrphanCeiling();
      }
      reject(reason);
    };
    const onAbort = (): void => abortOrTimeout(phaseSignal.reason ?? createAbortError());
    const timer = setTimeout(() => abortOrTimeout(new Error("SCREENSHOT_TIMEOUT")), captureTimeoutMs);

    if (phaseSignal.aborted) {
      onAbort();
      return;
    }
    phaseSignal.addEventListener("abort", onAbort, { once: true });

    cdpPromise.then(
      (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        phaseSignal.removeEventListener("abort", onAbort);
        if (!res || typeof res.data !== "string" || res.data.length === 0) {
          reject(new Error("Empty screenshot payload from CDP."));
          return;
        }
        resolve(res.data);
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        phaseSignal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function captureScreenshotCdp(
  deps: ReadHandlerDeps,
  lifecycle: ScreenshotLifecycle,
  activeCdp: CdpPort,
  tabId: number,
  attachmentGeneration: AttachmentGeneration,
  cdpParams: Record<string, unknown>,
  phaseSignal: AbortSignal,
  captureTimeoutMs: number,
): Promise<string> {
  const releaseOverlay = deps.overlaySuppressor
    ? await deps.overlaySuppressor.acquire(tabId, { hidePixels: true })
    : undefined;
  try {
    lifecycle.captureSettled = false;
    lifecycle.cdpPendingOnTab = true;
    // Pass undefined signal so cdpPromise tracks Chrome's true underlying
    // settlement while armOrphanCeiling caps permit hold duration.
    const cdpPromise = activeCdp.sendCommand<{ data?: string }>(
      { tabId },
      "Page.captureScreenshot",
      cdpParams,
      attachmentGeneration,
      undefined,
    );
    lifecycle.trackCapturePromise(cdpPromise);
    return await awaitCapturePayload(
      deps,
      lifecycle,
      tabId,
      cdpPromise,
      phaseSignal,
      captureTimeoutMs,
    );
  } catch (err) {
    if (err instanceof PolicyError || phaseSignal.aborted || isAbortError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw makeScreenshotUnavailableError(`Screenshot unavailable: ${message}`);
  } finally {
    releaseOverlay?.();
  }
}

export async function runScreenshotCdpPhase(
  guards: ScreenshotGuardContext,
  lifecycle: ScreenshotLifecycle,
  params: ScreenshotInput,
  effectiveOptions: ResolvedScreenshotOptions,
  deadlineAt: number,
  cdp: CdpPort | undefined,
  phaseSignal: AbortSignal,
): Promise<ScreenshotPhaseResult> {
  const { deps, tabId } = guards;
  const activeCdp = cdp ?? deps.debuggerTransport;

  // Mandatory preflight for ALL screenshots (unannotated, annotated, clip, fullPage).
  const attachmentGeneration = await runVerifyScreenshotPreflight(guards, lifecycle, phaseSignal, cdp);
  assertScreenshotGuards(guards, phaseSignal, attachmentGeneration);

  // Read real devicePixelRatio BEFORE acquiring the global screenshot slot.
  lifecycle.cdpPendingOnTab = true;
  let devicePixelRatio: number;
  try {
    devicePixelRatio = await readDevicePixelRatio(deps, tabId, phaseSignal, cdp);
  } finally {
    lifecycle.cdpPendingOnTab = false;
  }
  assertScreenshotGuards(guards, phaseSignal, attachmentGeneration, false);

  // Prepare annotations and fresh bounding boxes OUTSIDE the screenshot
  // concurrency slot so slow DOM/AX snapshots never starve other captures.
  let annotations: AnnotationBox[] | undefined;
  let annotationEntries: ElementRefEntry[] = [];
  let boxScrollBaseline: ScrollAndContentMetrics | null = null;
  if (params.annotate === true) {
    const prepared = await prepareScreenshotAnnotations(
      guards,
      lifecycle,
      attachmentGeneration,
      phaseSignal,
      cdp,
    );
    annotations = prepared.annotations;
    annotationEntries = prepared.annotationEntries;
    boxScrollBaseline = prepared.boxScrollBaseline;
  }

  await acquireScreenshotSlot(deps, lifecycle, phaseSignal, deadlineAt);
  assertScreenshotGuards(guards, phaseSignal, attachmentGeneration);

  // Re-read scroll offset, document contentSize, and pinch-zoom right before
  // Page.captureScreenshot after acquiring the slot.
  const postSlotScroll = await readPostSlotScrollMetrics(
    guards,
    lifecycle,
    params,
    attachmentGeneration,
    boxScrollBaseline,
    phaseSignal,
    cdp,
  );
  const pageX = postSlotScroll?.pageX ?? 0;
  const pageY = postSlotScroll?.pageY ?? 0;
  const contentWidth = postSlotScroll?.contentWidth ?? 0;
  const contentHeight = postSlotScroll?.contentHeight ?? 0;
  const zoom = postSlotScroll?.zoom ?? 1;

  annotations = applyScrollDeltaToAnnotations(annotations, boxScrollBaseline, postSlotScroll);

  const captureTimeoutMs = Math.max(
    10,
    Math.min(deps.screenshotTimeoutMs, deadlineAt - deps.now()),
  );
  const cdpParams = buildScreenshotCdpParams(params, effectiveOptions, {
    pageX,
    pageY,
    contentWidth,
    contentHeight,
    zoom,
  });
  const rawBase64 = await captureScreenshotCdp(
    deps,
    lifecycle,
    activeCdp,
    tabId,
    attachmentGeneration,
    cdpParams,
    phaseSignal,
    captureTimeoutMs,
  );

  return {
    attachmentGeneration,
    devicePixelRatio,
    annotations,
    annotationEntries,
    pageX,
    pageY,
    rawBase64,
  };
}

export async function encodeAndFinalizeScreenshot(
  guards: ScreenshotGuardContext,
  lifecycle: ScreenshotLifecycle,
  params: ScreenshotInput,
  effectiveOptions: ResolvedScreenshotOptions,
  phase: ScreenshotPhaseResult,
  opSignal: AbortSignal,
): Promise<ScreenshotOutput> {
  const { deps, tabId, startDocGen } = guards;
  assertScreenshotGuards(guards, opSignal, phase.attachmentGeneration);

  const annotations = filterLiveAnnotations(
    deps,
    tabId,
    startDocGen,
    phase.annotations,
    phase.annotationEntries,
  );
  const clipOrigin = computeClipOrigin(params, phase.pageX, phase.pageY);

  lifecycle.cdpPendingOnTab = false;
  lifecycle.encodeSettled = false;
  const encodePromise = processScreenshotImage(
    phase.rawBase64,
    effectiveOptions.format,
    effectiveOptions.format,
    effectiveOptions.maxDimension,
    effectiveOptions.quality,
    annotations && annotations.length > 0
      ? {
          annotations,
          devicePixelRatio: phase.devicePixelRatio,
          clipOrigin,
        }
      : undefined,
  );
  lifecycle.trackEncodePromise(encodePromise);

  const processed = await raceWithSignal(encodePromise, opSignal);
  assertScreenshotGuards(guards, opSignal, phase.attachmentGeneration);

  if (processed.dataBase64.length > DEFAULT_MCP_OUTPUT_BUDGET_BYTES) {
    throw new PolicyError(
      makeProtocolError(
        "PAYLOAD_TOO_LARGE",
        `Screenshot encoded size (${processed.dataBase64.length} bytes) exceeds budget (${DEFAULT_MCP_OUTPUT_BUDGET_BYTES} bytes).`,
        "not_started",
        false,
      ),
    );
  }

  return {
    annotated: params.annotate === true ? processed.annotated : false,
    byteLength: processed.byteLength,
    dataBase64: processed.dataBase64,
    devicePixelRatio: phase.devicePixelRatio,
    documentGeneration: startDocGen,
    format: processed.format,
    height: processed.height,
    mimeType: processed.mimeType,
    tabId,
    width: processed.width,
  };
}

export function handleScreenshotError(
  deps: ReadHandlerDeps,
  lifecycle: ScreenshotLifecycle,
  tabId: number,
  ownTokenIds: ReadonlySet<string>,
  opTimedOut: boolean,
  externalSignalAborted: boolean,
  err: unknown,
): never {
  const isDialogActive =
    err instanceof PolicyError &&
    typeof err.protocolError.details === "object" &&
    err.protocolError.details !== null &&
    (err.protocolError.details as { reason?: unknown }).reason === "dialog_active";
  if (isDialogActive) {
    lifecycle.clearOrphanTimer();
    lifecycle.markPermitOrphanReleased();
    throw err;
  }
  if (opTimedOut && !externalSignalAborted) {
    if (
      lifecycle.cdpPendingAtTimeout &&
      lifecycle.ownedAttachmentGen !== undefined &&
      lifecycle.captureSettled &&
      !hasActiveDialogOnTab(deps, tabId) &&
      isRecoveryEligibleForCaller(deps, tabId, ownTokenIds, lifecycle.handlerDone)
    ) {
      detachAndClearTargetIfCurrent(
        deps,
        tabId,
        lifecycle.ownedAttachmentGen,
        "screenshot_timeout",
      );
    }
    throw makeScreenshotUnavailableError("Screenshot unavailable: SCREENSHOT_TIMEOUT");
  }
  throw err;
}
