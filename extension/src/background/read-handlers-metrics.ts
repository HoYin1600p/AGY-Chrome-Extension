import type {
  AttachmentGeneration,
  ScreenshotFormat,
  ScreenshotInput,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import { PolicyError } from "./min-policy.js";
import { makeScreenshotUnavailableError } from "./read-handlers-guards.js";
import {
  type CdpFullLayoutMetrics,
  type LayoutMetricsMode,
  type ReadHandlerDeps,
  type ResolvedScreenshotOptions,
  type ScrollAndContentMetrics,
  isAbortError,
} from "./read-handlers-types.js";

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function resolveEffectiveScreenshotOptions(
  deps: ReadHandlerDeps,
  params: ScreenshotInput,
): ResolvedScreenshotOptions {
  const defaults = deps.getScreenshotDefaults?.();
  const format: ScreenshotFormat = params.format ?? defaults?.format ?? "png";
  const maxDimension = isPositiveFinite(params.maxDimension)
    ? params.maxDimension
    : isPositiveFinite(defaults?.maxDimension)
      ? defaults.maxDimension
      : undefined;
  const quality =
    typeof params.quality === "number"
      ? Math.min(100, Math.max(1, Math.round(params.quality)))
      : 80;
  return { format, maxDimension, quality };
}

export function getLayoutMetricsMode(params: ScreenshotInput): LayoutMetricsMode {
  if (params.clip && params.fullPage) return "clip_and_fullPage";
  if (params.clip) return "clip";
  if (params.fullPage) return "fullPage";
  return "optional";
}

function extractRawScrollAndContent(raw: CdpFullLayoutMetrics | undefined): {
  rawPageX: number | undefined;
  rawPageY: number | undefined;
  rawContentWidth: number | undefined;
  rawContentHeight: number | undefined;
  zoom: number;
} {
  const rawPageX = raw?.cssVisualViewport?.pageX ?? raw?.visualViewport?.pageX;
  const rawPageY = raw?.cssVisualViewport?.pageY ?? raw?.visualViewport?.pageY;
  const rawContentWidth = raw?.cssContentSize?.width ?? raw?.contentSize?.width;
  const rawContentHeight = raw?.cssContentSize?.height ?? raw?.contentSize?.height;
  const rawZoom = raw?.cssVisualViewport?.zoom ?? raw?.visualViewport?.zoom ?? 1;
  return {
    rawPageX,
    rawPageY,
    rawContentWidth,
    rawContentHeight,
    zoom: isPositiveFinite(rawZoom) ? rawZoom : 1,
  };
}

function buildValidatedScrollAndContent(
  raw: CdpFullLayoutMetrics | undefined,
  mode: LayoutMetricsMode,
): ScrollAndContentMetrics | null {
  const needsClip = mode === "clip" || mode === "clip_and_fullPage";
  const needsFullPage = mode === "fullPage" || mode === "clip_and_fullPage";
  const { rawPageX, rawPageY, rawContentWidth, rawContentHeight, zoom } =
    extractRawScrollAndContent(raw);

  const hasFiniteScroll = isFiniteNumber(rawPageX) && isFiniteNumber(rawPageY);
  const hasPositiveContent =
    isPositiveFinite(rawContentWidth) && isPositiveFinite(rawContentHeight);

  if (mode === "optional") {
    if (!hasFiniteScroll) return null;
    return {
      pageX: rawPageX,
      pageY: rawPageY,
      contentWidth: hasPositiveContent ? rawContentWidth : 0,
      contentHeight: hasPositiveContent ? rawContentHeight : 0,
      zoom,
    };
  }
  if (needsClip && !hasFiniteScroll) {
    throw makeScreenshotUnavailableError(
      "Unable to read viewport scroll offset for clipped screenshot.",
    );
  }
  if (needsFullPage && !hasPositiveContent) {
    throw makeScreenshotUnavailableError(
      "Unable to read document content size for fullPage screenshot.",
    );
  }
  return {
    pageX: hasFiniteScroll ? rawPageX : 0,
    pageY: hasFiniteScroll ? rawPageY : 0,
    contentWidth: hasPositiveContent ? rawContentWidth : 0,
    contentHeight: hasPositiveContent ? rawContentHeight : 0,
    zoom,
  };
}

export async function readScrollAndContentMetrics(
  deps: ReadHandlerDeps,
  tabId: number,
  attachmentGeneration: AttachmentGeneration | undefined,
  signal: AbortSignal,
  mode: LayoutMetricsMode,
  cdp?: CdpPort,
): Promise<ScrollAndContentMetrics | null> {
  const activeCdp = cdp ?? deps.debuggerTransport;
  try {
    const raw = await activeCdp.sendCommand<CdpFullLayoutMetrics>(
      { tabId },
      "Page.getLayoutMetrics",
      undefined,
      attachmentGeneration,
      signal,
    );
    return buildValidatedScrollAndContent(raw, mode);
  } catch (err) {
    if (signal.aborted || isAbortError(err) || err instanceof PolicyError) {
      throw err;
    }
    if (mode === "optional") {
      return null;
    }
    throw makeScreenshotUnavailableError(
      "Unable to read layout metrics for clipped/fullPage screenshot.",
    );
  }
}

export async function readDevicePixelRatio(
  deps: ReadHandlerDeps,
  tabId: number,
  signal: AbortSignal,
  cdp: CdpPort | undefined,
): Promise<number> {
  try {
    const metrics =
      cdp !== undefined
        ? await deps.targetResolver.getLayoutMetrics(tabId, signal, cdp)
        : await deps.targetResolver.getLayoutMetrics(tabId, signal);
    if (metrics && isPositiveFinite(metrics.devicePixelRatio)) {
      return metrics.devicePixelRatio;
    }
  } catch (err) {
    if (signal.aborted || isAbortError(err)) {
      throw err;
    }
  }
  return 1;
}

export function buildScreenshotCdpParams(
  params: ScreenshotInput,
  effectiveOptions: ResolvedScreenshotOptions,
  metrics: { pageX: number; pageY: number; contentWidth: number; contentHeight: number; zoom: number },
): Record<string, unknown> {
  const { format: requestedFormat, quality } = effectiveOptions;
  const cdpParams: Record<string, unknown> = { format: requestedFormat };
  if (requestedFormat === "jpeg" || requestedFormat === "webp") {
    cdpParams.quality = quality;
  }
  if (params.fullPage) {
    cdpParams.captureBeyondViewport = true;
  }
  if (params.clip) {
    // ViewportRect is visual-viewport CSS pixels; CDP clip is document CSS pixels scaled by zoom.
    cdpParams.clip = {
      x: (params.clip.x + metrics.pageX) * metrics.zoom,
      y: (params.clip.y + metrics.pageY) * metrics.zoom,
      width: params.clip.width * metrics.zoom,
      height: params.clip.height * metrics.zoom,
      scale: 1,
    };
  } else if (params.fullPage && metrics.contentWidth > 0 && metrics.contentHeight > 0) {
    cdpParams.clip = {
      x: 0,
      y: 0,
      width: metrics.contentWidth * metrics.zoom,
      height: metrics.contentHeight * metrics.zoom,
      scale: 1,
    };
  }
  return cdpParams;
}

export function computeClipOrigin(
  params: ScreenshotInput,
  pageX: number,
  pageY: number,
): { x: number; y: number } | undefined {
  // Coordinate origin for viewport-relative SoM boxes:
  // - clip: shift by (clip.x, clip.y) in visual-viewport pixels
  // - fullPage without clip: image origin is document (0, 0), so shift by (-pageX, -pageY)
  // - plain viewport: (0, 0)
  if (params.clip) {
    return { x: params.clip.x, y: params.clip.y };
  }
  if (params.fullPage) {
    return { x: -pageX, y: -pageY };
  }
  return undefined;
}

export function subscribeExplicitlyBlocked(
  deps: ReadHandlerDeps,
  tabId: number,
  onBlocked: () => void,
): (() => void) | undefined {
  if (
    typeof deps.debuggerTransport.onEvent !== "function" ||
    typeof deps.policy.isExplicitlyBlockedUrl !== "function"
  ) {
    return undefined;
  }
  return deps.debuggerTransport.onEvent((event) => {
    if (event.source.tabId !== tabId) return;
    const p = event.params as
      | { frame?: { url?: unknown }; targetInfo?: { url?: unknown } }
      | undefined;
    const candidate =
      event.method === "Page.frameNavigated"
        ? p?.frame?.url
        : event.method === "Target.attachedToTarget" ||
            event.method === "Target.targetInfoChanged"
          ? p?.targetInfo?.url
          : undefined;
    if (typeof candidate === "string" && deps.policy.isExplicitlyBlockedUrl?.(candidate)) {
      onBlocked();
    }
  });
}
