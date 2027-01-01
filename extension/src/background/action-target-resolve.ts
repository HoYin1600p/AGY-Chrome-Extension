/**
 * Pointer target resolution (with geometry settling, mandatory recursive
 * hit-testing, and correspondence checks) and pre-dispatch revalidation.
 */

import type {
  AttachmentGeneration,
  CoordinatePoint,
  DocumentGeneration,
  RefTarget,
} from "../shared/generated/protocol.js";
import type { FrameNodeScope } from "./action-target-frame-cdp.js";
import {
  ancestorDepsEqual,
  assertAncestorDepsMatch,
  assertFrameAllowedOrThrow,
  probeNodeConnectedness,
  sameSessionAndFrame,
} from "./action-target-frame-cdp.js";
import { hitTestRecursive } from "./action-target-hit-test.js";
import {
  checkCorrespondenceSafe,
  checkTargetCorrespondence,
  enrichEnclosingLabelRecipient,
  finalizeMatchedLabelRecipient,
  findNearestEnclosingLabel,
  resolveLabelAssociatedControl,
} from "./action-target-labels.js";
import type { CdpBoxModelResult } from "./action-target-types.js";
import {
  GEOMETRY_SETTLE_BUDGET_MS,
  GEOMETRY_SETTLE_MAX_ITERATIONS,
  TRANSIENT_VISIBILITY_MAX_RETRIES,
  TRANSIENT_VISIBILITY_POLL_MS,
  TRANSIENT_VISIBILITY_RETRY_BUDGET_MS,
  boxesClose,
  isBoxModelUnavailableError,
  isMissingNodeError,
  isScrollUnavailableError,
  makeTarget,
  quadToBoundingBox,
  requireAttachmentGen,
  rethrowIfAborted,
} from "./action-target-types.js";
import type {
  ActionTargetResolverPort,
  OperationContext,
  PinnedRefIdentity,
  ResolvePointerOptions,
  StrictViewportMetrics,
  ValidatedRecipient,
} from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { isSensitiveInputAttrs } from "./sensitive-input.js";
import type { BoundingBox, OverlaySuppressor } from "./target-resolver.js";

function makeScope(
  ctx: OperationContext,
  tabId: number,
  attachmentGeneration: AttachmentGeneration,
  target: { readonly sessionId: string | null; readonly frameId: string },
): FrameNodeScope {
  return {
    cdp: ctx.scopedCdp,
    tabId,
    sessionId: target.sessionId,
    frameId: target.frameId,
    attachmentGeneration,
    signal: ctx.signal,
    cleanupHost: ctx,
  };
}

function makeStale(message: string, outcome: "not_started" | "unknown"): PolicyError {
  return new PolicyError(
    makeProtocolError("STALE_ELEMENT_REF", message, outcome, outcome === "not_started"),
  );
}

function assertPinnedFrameStable(
  resolver: ActionTargetResolverPort,
  tabId: number,
  attachmentGeneration: AttachmentGeneration,
  documentGeneration: DocumentGeneration,
  pinned: PinnedRefIdentity,
  ctx: OperationContext,
): void {
  ctx.assertActive();
  ctx.assertDocumentGeneration?.(documentGeneration);
  if (requireAttachmentGen(ctx) !== attachmentGeneration) {
    throw makeStale("Attachment generation changed during target resolution.", "not_started");
  }
  assertFrameAllowedOrThrow(resolver, tabId, pinned.frameId);
  assertAncestorDepsMatch(resolver, tabId, pinned.ancestorFrameDeps);
  const liveFrame = resolver.getFrameEntry(tabId, pinned.frameId);
  if (
    !liveFrame ||
    liveFrame.sessionId !== pinned.sessionId ||
    liveFrame.sessionIncarnation !== pinned.sessionIncarnation ||
    resolver.getChildDocRevision(tabId, pinned.frameId) !== pinned.childDocRevision
  ) {
    throw makeStale(
      `Frame "${pinned.frameId}" changed during target resolution.`,
      "not_started",
    );
  }
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    const err =
      signal.reason instanceof Error && signal.reason.name === "AbortError"
        ? signal.reason
        : Object.assign(new Error("Operation aborted."), { name: "AbortError" });
    return Promise.reject(err);
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err =
        signal.reason instanceof Error && signal.reason.name === "AbortError"
          ? signal.reason
          : Object.assign(new Error("Operation aborted."), { name: "AbortError" });
      reject(err);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function tryScrollIntoViewIfNeeded(
  ctx: OperationContext,
  tabId: number,
  attachmentGeneration: AttachmentGeneration,
  pinned: PinnedRefIdentity,
): Promise<void> {
  try {
    await ctx.scopedCdp.sendCommand(
      makeTarget(tabId, pinned.sessionId),
      "DOM.scrollIntoViewIfNeeded",
      { backendNodeId: pinned.backendNodeId },
      attachmentGeneration,
      ctx.signal,
    );
  } catch (err) {
    rethrowIfAborted(err, ctx.signal);
    if (err instanceof PolicyError) {
      throw err;
    }
    if (!isMissingNodeError(err) && !isScrollUnavailableError(err)) {
      throw err;
    }
  }
}

async function settleRefBoundingBox(
  resolver: ActionTargetResolverPort,
  tabId: number,
  attachmentGeneration: AttachmentGeneration,
  documentGeneration: DocumentGeneration,
  pinned: PinnedRefIdentity,
  ctx: OperationContext,
  options: {
    readonly allowScroll: boolean;
    readonly allowVisibilityRetry: boolean;
  },
): Promise<BoundingBox> {
  const visibilityDeadline = Math.min(
    ctx.deadlineAtMs,
    Date.now() + TRANSIENT_VISIBILITY_RETRY_BUDGET_MS,
  );
  let settleDeadline: number | null = null;
  let prevBox: BoundingBox | null = null;
  let visibilityRetries = 0;
  let settleIterations = 0;
  const pinnedScope = makeScope(ctx, tabId, attachmentGeneration, pinned);

  while (
    visibilityRetries <= TRANSIENT_VISIBILITY_MAX_RETRIES &&
    settleIterations < GEOMETRY_SETTLE_MAX_ITERATIONS
  ) {
    assertPinnedFrameStable(
      resolver,
      tabId,
      attachmentGeneration,
      documentGeneration,
      pinned,
      ctx,
    );
    let localBox: BoundingBox | null = null;
    let boxUnavailable = false;
    try {
      const boxRes = await ctx.scopedCdp.sendCommand<CdpBoxModelResult>(
        makeTarget(tabId, pinned.sessionId),
        "DOM.getBoxModel",
        { backendNodeId: pinned.backendNodeId },
        attachmentGeneration,
        ctx.signal,
      );
      const localQuad = boxRes.model?.border ?? boxRes.model?.content;
      localBox = localQuad ? quadToBoundingBox(localQuad) : null;
      if (!localBox || localBox.width <= 0 || localBox.height <= 0) {
        boxUnavailable = true;
      }
    } catch (err) {
      rethrowIfAborted(err, ctx.signal);
      if (err instanceof PolicyError) {
        throw err;
      }
      if (isMissingNodeError(err)) {
        throw makeStale(
          `Element ref "${pinned.ref}" is no longer present in the document.`,
          "not_started",
        );
      }
      if (isBoxModelUnavailableError(err)) {
        boxUnavailable = true;
      } else {
        throw err;
      }
    }

    if (boxUnavailable) {
      prevBox = null;
      settleDeadline = null;
      assertPinnedFrameStable(
        resolver,
        tabId,
        attachmentGeneration,
        documentGeneration,
        pinned,
        ctx,
      );
      if (
        !options.allowVisibilityRetry ||
        Date.now() >= visibilityDeadline ||
        visibilityRetries >= TRANSIENT_VISIBILITY_MAX_RETRIES
      ) {
        throw new PolicyError(
          makeProtocolError(
            "ELEMENT_NOT_VISIBLE",
            `Element ref "${pinned.ref}" has no visible layout box.`,
            "not_started",
            true,
          ),
        );
      }
      const connectedness = await probeNodeConnectedness(
        pinnedScope,
        pinned.backendNodeId,
      );
      assertPinnedFrameStable(
        resolver,
        tabId,
        attachmentGeneration,
        documentGeneration,
        pinned,
        ctx,
      );
      if (connectedness === "not_found") {
        throw makeStale(
          `Element ref "${pinned.ref}" is no longer present in the document.`,
          "not_started",
        );
      }
      if (connectedness !== "connected") {
        throw new PolicyError(
          makeProtocolError(
            "ELEMENT_NOT_VISIBLE",
            `Element ref "${pinned.ref}" has no visible layout box.`,
            "not_started",
            true,
          ),
        );
      }
      const remainingMs = visibilityDeadline - Date.now();
      if (remainingMs <= 0 || visibilityRetries >= TRANSIENT_VISIBILITY_MAX_RETRIES) {
        throw new PolicyError(
          makeProtocolError(
            "ELEMENT_NOT_VISIBLE",
            `Element ref "${pinned.ref}" has no visible layout box.`,
            "not_started",
            true,
          ),
        );
      }
      const sleepMs = Math.min(TRANSIENT_VISIBILITY_POLL_MS, Math.max(1, remainingMs));
      await ctx.trackRawOperation("visibility_retry", () =>
        sleepWithAbort(sleepMs, ctx.signal),
      );
      assertPinnedFrameStable(
        resolver,
        tabId,
        attachmentGeneration,
        documentGeneration,
        pinned,
        ctx,
      );
      if (Date.now() >= visibilityDeadline) {
        throw new PolicyError(
          makeProtocolError(
            "ELEMENT_NOT_VISIBLE",
            `Element ref "${pinned.ref}" has no visible layout box.`,
            "not_started",
            true,
          ),
        );
      }
      if (options.allowScroll) {
        await tryScrollIntoViewIfNeeded(ctx, tabId, attachmentGeneration, pinned);
        assertPinnedFrameStable(
          resolver,
          tabId,
          attachmentGeneration,
          documentGeneration,
          pinned,
          ctx,
        );
        if (Date.now() >= visibilityDeadline) {
          throw new PolicyError(
            makeProtocolError(
              "ELEMENT_NOT_VISIBLE",
              `Element ref "${pinned.ref}" has no visible layout box.`,
              "not_started",
              true,
            ),
          );
        }
      }
      visibilityRetries += 1;
      continue;
    }

    const rootBox = await resolver.projectBoxToRoot(
      tabId,
      pinned.frameId,
      localBox!,
      ctx.scopedCdp,
      ctx.signal,
    );
    assertPinnedFrameStable(
      resolver,
      tabId,
      attachmentGeneration,
      documentGeneration,
      pinned,
      ctx,
    );
    if (!rootBox || rootBox.width <= 0 || rootBox.height <= 0) {
      throw makeStale(
        `Element ref "${pinned.ref}" geometry could not be projected to root viewport.`,
        "not_started",
      );
    }
    if (settleDeadline === null) {
      settleDeadline = Math.min(
        ctx.deadlineAtMs,
        Date.now() + GEOMETRY_SETTLE_BUDGET_MS,
      );
    }
    settleIterations += 1;
    if (
      (prevBox && boxesClose(prevBox, rootBox)) ||
      Date.now() >= settleDeadline ||
      settleIterations >= GEOMETRY_SETTLE_MAX_ITERATIONS
    ) {
      return rootBox;
    }
    prevBox = rootBox;
    await ctx.trackRawOperation("geometry_settle", () =>
      sleepWithAbort(16, ctx.signal),
    );
  }
  throw new PolicyError(
    makeProtocolError(
      "ELEMENT_NOT_VISIBLE",
      `Element ref "${pinned.ref}" has no visible layout box.`,
      "not_started",
      true,
    ),
  );
}

function isPointInsideViewport(
  point: CoordinatePoint,
  vp: StrictViewportMetrics,
): boolean {
  return (
    Number.isFinite(point.x) &&
    Number.isFinite(point.y) &&
    point.x >= 0 &&
    point.x <= vp.viewportWidth &&
    point.y >= 0 &&
    point.y <= vp.viewportHeight
  );
}

async function resolveCoordsPointerTarget(
  resolver: ActionTargetResolverPort,
  overlaySuppressor: OverlaySuppressor | undefined,
  tabId: number,
  attachmentGeneration: AttachmentGeneration,
  documentGeneration: DocumentGeneration,
  target: Extract<RefTarget, { type: "coords" }>,
  viewport: StrictViewportMetrics,
  rootFrameId: string,
  ctx: OperationContext,
): Promise<ValidatedRecipient> {
  if (target.expectedDocumentGeneration !== documentGeneration) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Coordinate target documentGeneration mismatch (expected ${target.expectedDocumentGeneration}, current ${documentGeneration}).`,
        "not_started",
        false,
      ),
    );
  }
  if (!Number.isFinite(target.x) || !Number.isFinite(target.y)) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "Coordinates x and y must be finite numbers.",
        "not_started",
        false,
      ),
    );
  }
  if (
    target.x < 0 ||
    target.x > viewport.viewportWidth ||
    target.y < 0 ||
    target.y > viewport.viewportHeight
  ) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        `Coordinates (${target.x}, ${target.y}) are outside viewport (${viewport.viewportWidth}x${viewport.viewportHeight}).`,
        "not_started",
        false,
      ),
    );
  }
  // Coordinate targets NEVER scroll.
  const coordRecipient = await hitTestRecursive({
    resolver,
    overlaySuppressor,
    tabId,
    attachmentGeneration,
    documentGeneration,
    viewportPoint: { x: target.x, y: target.y },
    startViewport: viewport,
    cdp: ctx.scopedCdp,
    signal: ctx.signal,
    rootFrameId,
  });
  return enrichEnclosingLabelRecipient(
    makeScope(ctx, tabId, attachmentGeneration, coordRecipient),
    coordRecipient,
  );
}

export async function resolvePointerTarget(
  resolver: ActionTargetResolverPort,
  overlaySuppressor: OverlaySuppressor | undefined,
  tabId: number,
  documentGeneration: DocumentGeneration,
  target: RefTarget,
  options: ResolvePointerOptions,
  ctx: OperationContext,
): Promise<ValidatedRecipient> {
  ctx.assertActive();
  const attachmentGeneration = requireAttachmentGen(ctx);
  const rootFrame = await resolver.refreshFrameTreeForAction(
    tabId,
    attachmentGeneration,
    ctx.scopedCdp,
    ctx.signal,
  );
  assertFrameAllowedOrThrow(resolver, tabId, rootFrame.frameId);

  if (target.type === "coords") {
    const viewport = await resolver.getStrictViewport(tabId, ctx.scopedCdp, ctx.signal);
    return resolveCoordsPointerTarget(
      resolver,
      overlaySuppressor,
      tabId,
      attachmentGeneration,
      documentGeneration,
      target,
      viewport,
      rootFrame.frameId,
      ctx,
    );
  }

  // Ref target path: identity & frame policy -> optional scroll -> 2x geometry -> hit-test -> correspondence.
  if (
    target.expectedDocumentGeneration !== undefined &&
    target.expectedDocumentGeneration !== null &&
    target.expectedDocumentGeneration !== documentGeneration
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Element ref "${target.ref}" documentGeneration mismatch.`,
        "not_started",
        false,
      ),
    );
  }
  const pinned = resolver.pinRefIdentity(
    tabId,
    documentGeneration,
    target.ref,
    target.expectedAttachmentGeneration,
  );
  if (
    target.frameId !== undefined &&
    target.frameId !== null &&
    target.frameId !== pinned.frameId
  ) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Element ref "${target.ref}" does not belong to frame "${target.frameId}".`,
        "not_started",
        false,
      ),
    );
  }
  assertFrameAllowedOrThrow(resolver, tabId, pinned.frameId);
  assertAncestorDepsMatch(resolver, tabId, pinned.ancestorFrameDeps);

  const allowScroll = options.allowScroll !== false;
  const allowVisibilityRetry = options.allowVisibilityRetry !== false;

  if (allowScroll) {
    await tryScrollIntoViewIfNeeded(ctx, tabId, attachmentGeneration, pinned);
  }

  let settledBox = await settleRefBoundingBox(
    resolver,
    tabId,
    attachmentGeneration,
    documentGeneration,
    pinned,
    ctx,
    { allowScroll, allowVisibilityRetry },
  );
  let latestViewport = await resolver.getStrictViewport(tabId, ctx.scopedCdp, ctx.signal);
  let point: CoordinatePoint = {
    x: settledBox.x + settledBox.width / 2,
    y: settledBox.y + settledBox.height / 2,
  };
  if (!isPointInsideViewport(point, latestViewport) && allowScroll && Date.now() < ctx.deadlineAtMs) {
    await tryScrollIntoViewIfNeeded(ctx, tabId, attachmentGeneration, pinned);
    assertPinnedFrameStable(
      resolver,
      tabId,
      attachmentGeneration,
      documentGeneration,
      pinned,
      ctx,
    );
    settledBox = await settleRefBoundingBox(
      resolver,
      tabId,
      attachmentGeneration,
      documentGeneration,
      pinned,
      ctx,
      { allowScroll: false, allowVisibilityRetry: false },
    );
    latestViewport = await resolver.getStrictViewport(tabId, ctx.scopedCdp, ctx.signal);
    point = {
      x: settledBox.x + settledBox.width / 2,
      y: settledBox.y + settledBox.height / 2,
    };
  }
  if (!isPointInsideViewport(point, latestViewport)) {
    throw new PolicyError(
      makeProtocolError(
        "ELEMENT_NOT_VISIBLE",
        `Element ref "${pinned.ref}" center (${point.x}, ${point.y}) is outside the viewport.`,
        "not_started",
        true,
      ),
    );
  }

  // Mandatory recursive recipient hit-test (NEVER skipped even when force: true).
  const recipient = await hitTestRecursive({
    resolver,
    overlaySuppressor,
    tabId,
    attachmentGeneration,
    documentGeneration,
    viewportPoint: point,
    startViewport: latestViewport,
    cdp: ctx.scopedCdp,
    signal: ctx.signal,
    rootFrameId: rootFrame.frameId,
  });
  const pinnedScope = makeScope(ctx, tabId, attachmentGeneration, pinned);

  if (!options.force) {
    if (!sameSessionAndFrame(recipient, pinned)) {
      throw new PolicyError(
        makeProtocolError(
          "ELEMENT_OCCLUDED",
          `Element ref "${pinned.ref}" is obscured by frame "${recipient.frameId}".`,
          "not_started",
          true,
        ),
      );
    }
    const corr = await checkTargetCorrespondence({
      scope: pinnedScope,
      targetBackendNodeId: pinned.backendNodeId,
      leafBackendNodeId: recipient.backendNodeId,
      allowLabelHit: options.allowLabelHit === true,
      labelForBackendNodeId: options.labelForBackendNodeId,
    });
    if (corr.indeterminate === true) {
      throw makeStale("Target correspondence could not be inspected.", "not_started");
    }
    if (!corr.matched) {
      throw new PolicyError(
        makeProtocolError(
          "ELEMENT_OCCLUDED",
          `Element ref "${pinned.ref}" is obscured by another element.`,
          "not_started",
          true,
        ),
      );
    }
    const pinnedIsLabel =
      recipient.backendNodeId === pinned.backendNodeId
        ? recipient.tagName === "label"
        : corr.targetIsLabel;
    return finalizeMatchedLabelRecipient(pinnedScope, pinned, recipient, corr, pinnedIsLabel);
  }

  if (sameSessionAndFrame(recipient, pinned)) {
    if (recipient.backendNodeId === pinned.backendNodeId) {
      const pinnedRecipient: ValidatedRecipient = {
        ...recipient,
        pinnedBackendNodeId: pinned.backendNodeId,
        ...(recipient.tagName === "label" ? { pinnedLabelBackendNodeId: pinned.backendNodeId } : {}),
      };
      return enrichEnclosingLabelRecipient(pinnedScope, pinnedRecipient);
    }
    const corr = await checkCorrespondenceSafe({
      scope: pinnedScope,
      targetBackendNodeId: pinned.backendNodeId,
      leafBackendNodeId: recipient.backendNodeId,
      allowLabelHit: options.allowLabelHit === true,
      labelForBackendNodeId: options.labelForBackendNodeId,
    });
    if (corr.indeterminate === true) {
      throw makeStale("Target correspondence could not be inspected.", "not_started");
    }
    if (corr.matched) {
      return finalizeMatchedLabelRecipient(pinnedScope, pinned, recipient, corr, corr.targetIsLabel);
    }
  }

  return enrichEnclosingLabelRecipient(
    makeScope(ctx, tabId, attachmentGeneration, recipient),
    recipient,
  );
}

async function revalidatePinnedLabel(
  scope: FrameNodeScope,
  recipient: ValidatedRecipient,
  fresh: ValidatedRecipient,
  options: ResolvePointerOptions,
  outcome: "not_started" | "unknown",
): Promise<{ associatedControlBackendNodeId?: number; controlSensitive: boolean }> {
  const freshLabel = await findNearestEnclosingLabel(scope, fresh.backendNodeId, fresh.tagName);
  if (freshLabel.status === "error") {
    throw makeStale("Target enclosing label could not be inspected.", outcome);
  }
  const pinnedLabelNodeId = recipient.pinnedLabelBackendNodeId;
  if (pinnedLabelNodeId === undefined) {
    if (freshLabel.status === "found") {
      throw makeStale("Target enclosing label changed before action dispatch.", outcome);
    }
    return { controlSensitive: false };
  }
  if (freshLabel.status !== "found" || freshLabel.labelBackendNodeId !== pinnedLabelNodeId) {
    throw makeStale("Target enclosing label changed before action dispatch.", outcome);
  }
  if (fresh.tagName !== "label") {
    const corr = await checkCorrespondenceSafe({
      scope,
      targetBackendNodeId: pinnedLabelNodeId,
      leafBackendNodeId: fresh.backendNodeId,
      allowLabelHit: options.allowLabelHit === true,
      labelForBackendNodeId: options.labelForBackendNodeId,
    });
    if (
      !corr.matched ||
      !corr.targetIsLabel ||
      corr.labelActivationBlocked === true ||
      corr.indeterminate === true
    ) {
      throw makeStale("Target pinned label correspondence changed before action dispatch.", outcome);
    }
  }
  const lookup = await resolveLabelAssociatedControl(scope, pinnedLabelNodeId);
  if (lookup.status === "error") {
    throw makeStale("Target label associated control could not be inspected.", outcome);
  }
  const freshControlBackendNodeId =
    lookup.status === "found" ? lookup.controlBackendNodeId : undefined;
  if (freshControlBackendNodeId !== recipient.associatedControlBackendNodeId) {
    throw makeStale("Target label associated control changed before action dispatch.", outcome);
  }
  return {
    ...(lookup.status === "found" ? { associatedControlBackendNodeId: lookup.controlBackendNodeId } : {}),
    controlSensitive: lookup.status === "found" && isSensitiveInputAttrs(lookup.nodeName, lookup.attrMap),
  };
}

async function revalidateActionableOwner(
  scope: FrameNodeScope,
  recipient: ValidatedRecipient,
  fresh: ValidatedRecipient,
  freshActionableOwner: number | undefined,
  associatedControlBackendNodeId: number | undefined,
  outcome: "not_started" | "unknown",
): Promise<number | undefined> {
  if (recipient.pinnedBackendNodeId !== undefined) {
    const effective = associatedControlBackendNodeId === undefined ? freshActionableOwner : undefined;
    if (effective !== recipient.actionableOwnerBackendNodeId) {
      throw makeStale("Target actionable owner changed before action dispatch.", outcome);
    }
    return effective;
  }
  if (recipient.actionableOwnerBackendNodeId === undefined) return undefined;
  if (fresh.backendNodeId === recipient.actionableOwnerBackendNodeId) {
    return recipient.actionableOwnerBackendNodeId;
  }
  const ownerCorr = await checkCorrespondenceSafe({
    scope,
    targetBackendNodeId: recipient.actionableOwnerBackendNodeId,
    leafBackendNodeId: fresh.backendNodeId,
    allowLabelHit: false,
  });
  if (
    ownerCorr.indeterminate === true ||
    !ownerCorr.matched ||
    ownerCorr.matchedActionableOwnerBackendNodeId !== undefined
  ) {
    throw makeStale("Target actionable owner changed before action dispatch.", outcome);
  }
  return recipient.actionableOwnerBackendNodeId;
}

export async function revalidatePointerTarget(
  resolver: ActionTargetResolverPort,
  overlaySuppressor: OverlaySuppressor | undefined,
  tabId: number,
  recipient: ValidatedRecipient,
  options: ResolvePointerOptions,
  ctx: OperationContext,
): Promise<ValidatedRecipient> {
  const outcome = ctx.progress.mutatingDispatched ? "unknown" : "not_started";
  ctx.assertActive();
  ctx.assertDocumentGeneration?.(recipient.documentGeneration);
  const attachmentGeneration = requireAttachmentGen(ctx);
  if (recipient.attachmentGeneration !== attachmentGeneration) {
    throw makeStale("Attachment generation changed before action dispatch.", outcome);
  }
  if (!recipient.point) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        "Validated recipient has no viewport point for revalidation.",
        outcome,
        false,
      ),
    );
  }
  assertFrameAllowedOrThrow(resolver, tabId, recipient.frameId);
  assertAncestorDepsMatch(resolver, tabId, recipient.ancestorFrameDeps);
  if (resolver.getChildDocRevision(tabId, recipient.frameId) !== recipient.childDocRevision) {
    throw makeStale(`Frame "${recipient.frameId}" changed before action dispatch.`, outcome);
  }
  const rootFrame = await resolver.refreshFrameTreeForAction(
    tabId,
    attachmentGeneration,
    ctx.scopedCdp,
    ctx.signal,
  );
  const viewport = await resolver.getStrictViewport(tabId, ctx.scopedCdp, ctx.signal);
  const fresh = await hitTestRecursive({
    resolver,
    overlaySuppressor,
    tabId,
    attachmentGeneration,
    documentGeneration: recipient.documentGeneration,
    viewportPoint: recipient.point,
    startViewport: viewport,
    cdp: ctx.scopedCdp,
    signal: ctx.signal,
    rootFrameId: rootFrame.frameId,
  });
  ctx.assertDocumentGeneration?.(recipient.documentGeneration);
  assertFrameAllowedOrThrow(resolver, tabId, fresh.frameId);
  assertAncestorDepsMatch(resolver, tabId, recipient.ancestorFrameDeps);
  const identityMismatch =
    !sameSessionAndFrame(fresh, recipient) ||
    fresh.childDocRevision !== recipient.childDocRevision ||
    !ancestorDepsEqual(fresh.ancestorFrameDeps, recipient.ancestorFrameDeps) ||
    (options.allowDifferentNode !== true && fresh.backendNodeId !== recipient.backendNodeId);
  if (identityMismatch) {
    throw makeStale("Target leaf changed or became obscured before action dispatch.", outcome);
  }
  const scope = makeScope(ctx, tabId, attachmentGeneration, fresh);
  let freshActionableOwner: number | undefined;
  if (
    recipient.pinnedBackendNodeId !== undefined &&
    fresh.backendNodeId !== recipient.pinnedBackendNodeId
  ) {
    const corr = await checkCorrespondenceSafe({
      scope,
      targetBackendNodeId: recipient.pinnedBackendNodeId,
      leafBackendNodeId: fresh.backendNodeId,
      allowLabelHit: options.allowLabelHit === true,
      labelForBackendNodeId: options.labelForBackendNodeId,
    });
    if (corr.indeterminate === true || !corr.matched) {
      throw makeStale("Target ref correspondence changed before action dispatch.", outcome);
    }
    freshActionableOwner = corr.matchedActionableOwnerBackendNodeId;
  }
  const labelState = await revalidatePinnedLabel(scope, recipient, fresh, options, outcome);
  const actionableOwnerBackendNodeId = await revalidateActionableOwner(
    scope,
    recipient,
    fresh,
    freshActionableOwner,
    labelState.associatedControlBackendNodeId,
    outcome,
  );
  return {
    ...fresh,
    ...(recipient.pinnedBackendNodeId !== undefined
      ? { pinnedBackendNodeId: recipient.pinnedBackendNodeId }
      : {}),
    ...(recipient.pinnedLabelBackendNodeId !== undefined
      ? { pinnedLabelBackendNodeId: recipient.pinnedLabelBackendNodeId }
      : {}),
    ...(labelState.associatedControlBackendNodeId !== undefined
      ? { associatedControlBackendNodeId: labelState.associatedControlBackendNodeId }
      : {}),
    ...(actionableOwnerBackendNodeId !== undefined ? { actionableOwnerBackendNodeId } : {}),
    sensitive: fresh.sensitive === true || labelState.controlSensitive,
  };
}
