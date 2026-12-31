import type {
  AttachmentGeneration,
  DocumentGeneration,
  ScreenshotInput,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import {
  assertScreenshotGuards,
  makeScreenshotUnavailableError,
} from "./read-handlers-guards.js";
import { getLayoutMetricsMode, readScrollAndContentMetrics } from "./read-handlers-metrics.js";
import {
  type ReadHandlerDeps,
  type ScreenshotGuardContext,
  type ScreenshotLifecycle,
  type ScrollAndContentMetrics,
  isAbortError,
} from "./read-handlers-types.js";
import type { AnnotationBox } from "./screenshot-capture.js";
import type { ElementRefEntry } from "./target-resolver.js";

export async function runVerifyScreenshotPreflight(
  guards: ScreenshotGuardContext,
  lifecycle: ScreenshotLifecycle,
  phaseSignal: AbortSignal,
  cdp: CdpPort | undefined,
): Promise<AttachmentGeneration> {
  lifecycle.cdpPendingOnTab = true;
  try {
    const preflight =
      cdp !== undefined
        ? await guards.deps.targetResolver.verifyScreenshotFramePolicy(
            guards.tabId,
            phaseSignal,
            cdp,
          )
        : await guards.deps.targetResolver.verifyScreenshotFramePolicy(guards.tabId, phaseSignal);
    if (
      lifecycle.ownedAttachmentGen !== undefined &&
      preflight.attachmentGeneration !== lifecycle.ownedAttachmentGen
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Attachment generation changed during screenshot preflight.",
          "not_started",
          true,
        ),
      );
    }
    if (lifecycle.ownedAttachmentGen === undefined) {
      lifecycle.ownedAttachmentGen = preflight.attachmentGeneration;
    }
    return preflight.attachmentGeneration;
  } finally {
    lifecycle.cdpPendingOnTab = false;
  }
}

async function refreshRefBoxesWithPending(
  refreshRefBoxes: NonNullable<ReadHandlerDeps["targetResolver"]["refreshRefBoxes"]>,
  lifecycle: ScreenshotLifecycle,
  tabId: number,
  startDocGen: DocumentGeneration,
  refs: ElementRefEntry[],
  phaseSignal: AbortSignal,
  cdp: CdpPort | undefined,
): Promise<ElementRefEntry[]> {
  lifecycle.cdpPendingOnTab = true;
  try {
    return cdp !== undefined
      ? await refreshRefBoxes(tabId, startDocGen, refs, phaseSignal, cdp)
      : await refreshRefBoxes(tabId, startDocGen, refs, phaseSignal);
  } finally {
    lifecycle.cdpPendingOnTab = false;
  }
}

async function measureScrollOptional(
  deps: ReadHandlerDeps,
  lifecycle: ScreenshotLifecycle,
  tabId: number,
  attachmentGeneration: AttachmentGeneration,
  phaseSignal: AbortSignal,
  cdp: CdpPort | undefined,
): Promise<ScrollAndContentMetrics | null> {
  lifecycle.cdpPendingOnTab = true;
  try {
    return await readScrollAndContentMetrics(
      deps,
      tabId,
      attachmentGeneration,
      phaseSignal,
      "optional",
      cdp,
    );
  } finally {
    lifecycle.cdpPendingOnTab = false;
  }
}

function scrollMatches(a: ScrollAndContentMetrics | null, b: ScrollAndContentMetrics | null): boolean {
  return a !== null && b !== null && a.pageX === b.pageX && a.pageY === b.pageY;
}

function buildAnnotationLists(visibleRefs: ElementRefEntry[]): {
  annotations: AnnotationBox[];
  annotationEntries: ElementRefEntry[];
} {
  const annotations: AnnotationBox[] = [];
  const annotationEntries: ElementRefEntry[] = [];
  for (const entry of visibleRefs) {
    if (!entry.boundingBox) continue;
    annotationEntries.push(entry);
    annotations.push({
      ref: entry.ref,
      x: entry.boundingBox.x,
      y: entry.boundingBox.y,
      width: entry.boundingBox.width,
      height: entry.boundingBox.height,
    });
  }
  return { annotations, annotationEntries };
}

export async function prepareScreenshotAnnotations(
  guards: ScreenshotGuardContext,
  lifecycle: ScreenshotLifecycle,
  attachmentGeneration: AttachmentGeneration,
  phaseSignal: AbortSignal,
  cdp: CdpPort | undefined,
): Promise<{
  annotations: AnnotationBox[];
  annotationEntries: ElementRefEntry[];
  boxScrollBaseline: ScrollAndContentMetrics | null;
}> {
  const { deps, tabId, startDocGen } = guards;
  const boxScrollBefore = await measureScrollOptional(
    deps,
    lifecycle,
    tabId,
    attachmentGeneration,
    phaseSignal,
    cdp,
  );
  let visibleRefs = deps.targetResolver.getVisibleRefs(tabId, startDocGen);
  if (visibleRefs.length === 0) {
    // captureSnapshot may wait on a shared per-tab withSnapshotLock; keep
    // cdpPendingOnTab = false so a timeout while queued does not detach a
    // shared debugger owned by another snapshot.
    lifecycle.cdpPendingOnTab = false;
    const captured =
      cdp !== undefined
        ? await deps.targetResolver.captureSnapshot(
            tabId,
            startDocGen,
            { interactiveOnly: true, reuseCachedIfPresent: true, compact: true },
            phaseSignal,
            cdp,
          )
        : await deps.targetResolver.captureSnapshot(
            tabId,
            startDocGen,
            { interactiveOnly: true, reuseCachedIfPresent: true, compact: true },
            phaseSignal,
          );
    visibleRefs = captured.visibleRefs;
    const missingBoxRefs = visibleRefs.filter((entry) => entry.boundingBox === undefined);
    if (deps.targetResolver.refreshRefBoxes && missingBoxRefs.length > 0) {
      const refreshed = await refreshRefBoxesWithPending(
        deps.targetResolver.refreshRefBoxes.bind(deps.targetResolver),
        lifecycle,
        tabId,
        startDocGen,
        missingBoxRefs,
        phaseSignal,
        cdp,
      );
      const refreshedByRef = new Map(refreshed.map((entry) => [entry.ref, entry]));
      visibleRefs = visibleRefs.map((entry) => refreshedByRef.get(entry.ref) ?? entry);
    }
  } else if (deps.targetResolver.refreshRefBoxes) {
    visibleRefs = await refreshRefBoxesWithPending(
      deps.targetResolver.refreshRefBoxes.bind(deps.targetResolver),
      lifecycle,
      tabId,
      startDocGen,
      visibleRefs,
      phaseSignal,
      cdp,
    );
  }
  const boxScrollAfter = await measureScrollOptional(
    deps,
    lifecycle,
    tabId,
    attachmentGeneration,
    phaseSignal,
    cdp,
  );

  let boxScrollBaseline: ScrollAndContentMetrics | null = null;
  if (scrollMatches(boxScrollBefore, boxScrollAfter)) {
    boxScrollBaseline = boxScrollAfter;
  } else if (
    boxScrollBefore !== null &&
    boxScrollAfter !== null &&
    deps.targetResolver.refreshRefBoxes &&
    visibleRefs.length > 0
  ) {
    // Page scrolled mid-measurement; retry box measurement once with a fresh bracket.
    const before2 = await measureScrollOptional(
      deps,
      lifecycle,
      tabId,
      attachmentGeneration,
      phaseSignal,
      cdp,
    );
    visibleRefs = await refreshRefBoxesWithPending(
      deps.targetResolver.refreshRefBoxes.bind(deps.targetResolver),
      lifecycle,
      tabId,
      startDocGen,
      visibleRefs,
      phaseSignal,
      cdp,
    );
    const after2 = await measureScrollOptional(
      deps,
      lifecycle,
      tabId,
      attachmentGeneration,
      phaseSignal,
      cdp,
    );
    boxScrollBaseline = scrollMatches(before2, after2) ? after2 : null;
  }

  assertScreenshotGuards(guards, phaseSignal, attachmentGeneration);
  const { annotations, annotationEntries } = buildAnnotationLists(visibleRefs);
  return { annotations, annotationEntries, boxScrollBaseline };
}

export async function acquireScreenshotSlot(
  deps: ReadHandlerDeps,
  lifecycle: ScreenshotLifecycle,
  phaseSignal: AbortSignal,
  deadlineAt: number,
): Promise<void> {
  const remainingTimeoutMs = Math.max(
    10,
    Math.min(deps.screenshotTimeoutMs, deadlineAt - deps.now()),
  );
  lifecycle.cdpPendingOnTab = false;
  try {
    const release = await deps.screenshotGate.acquire(phaseSignal, remainingTimeoutMs);
    lifecycle.setReleaseSlotFn(release);
  } catch (err) {
    if (phaseSignal.aborted || isAbortError(err)) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw makeScreenshotUnavailableError(`Screenshot unavailable: ${message}`);
  }
}

export async function readPostSlotScrollMetrics(
  guards: ScreenshotGuardContext,
  lifecycle: ScreenshotLifecycle,
  params: ScreenshotInput,
  attachmentGeneration: AttachmentGeneration,
  boxScrollBaseline: ScrollAndContentMetrics | null,
  phaseSignal: AbortSignal,
  cdp: CdpPort | undefined,
): Promise<ScrollAndContentMetrics | null> {
  const metricsMode = getLayoutMetricsMode(params);
  if (metricsMode === "optional" && !(params.annotate === true && boxScrollBaseline !== null)) {
    return null;
  }
  lifecycle.cdpPendingOnTab = true;
  let postSlotScroll: ScrollAndContentMetrics | null;
  try {
    postSlotScroll = await readScrollAndContentMetrics(
      guards.deps,
      guards.tabId,
      attachmentGeneration,
      phaseSignal,
      metricsMode,
      cdp,
    );
  } finally {
    lifecycle.cdpPendingOnTab = false;
  }
  assertScreenshotGuards(guards, phaseSignal, attachmentGeneration);
  return postSlotScroll;
}

export function applyScrollDeltaToAnnotations(
  annotations: AnnotationBox[] | undefined,
  boxScrollBaseline: ScrollAndContentMetrics | null,
  postSlotScroll: ScrollAndContentMetrics | null,
): AnnotationBox[] | undefined {
  if (
    !annotations ||
    annotations.length === 0 ||
    boxScrollBaseline === null ||
    postSlotScroll === null
  ) {
    return annotations;
  }
  const dx = boxScrollBaseline.pageX - postSlotScroll.pageX;
  const dy = boxScrollBaseline.pageY - postSlotScroll.pageY;
  if (dx === 0 && dy === 0) {
    return annotations;
  }
  return annotations.map((box) => ({
    ...box,
    x: box.x + dx,
    y: box.y + dy,
  }));
}

export function filterLiveAnnotations(
  deps: ReadHandlerDeps,
  tabId: number,
  startDocGen: DocumentGeneration,
  annotations: AnnotationBox[] | undefined,
  annotationEntries: ElementRefEntry[],
): AnnotationBox[] | undefined {
  if (
    !annotations ||
    annotations.length === 0 ||
    annotationEntries.length === 0 ||
    !deps.targetResolver.filterLiveRefs
  ) {
    return annotations;
  }
  const liveRefs = new Set(
    deps.targetResolver
      .filterLiveRefs(tabId, startDocGen, annotationEntries)
      .map((entry) => entry.ref),
  );
  return annotations.filter((box) => liveRefs.has(box.ref));
}
