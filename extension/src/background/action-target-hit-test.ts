/**
 * Recursive iframe/OOPIF hit-testing, isolated-world activeElement descent,
 * focus recipient verification, and ref-state inspection.
 */

import type {
  AttachmentGeneration,
  CoordinatePoint,
  DocumentGeneration,
  ElementRef,
} from "../shared/generated/protocol.js";
import {
  JS_ACTIVE_ELEMENT_EXPRESSION,
  JS_INSPECT_REF_STATE,
} from "./action-target-dom-scripts.js";
import type { FrameNodeScope } from "./action-target-frame-cdp.js";
import {
  assertAncestorDepsMatch,
  assertCapturedFrameStable,
  assertFrameAllowedOrThrow,
  captureFrameState,
  createIsolatedWorldContext,
  findOwnerSessionRootFrameId,
  readChildViewportMetrics,
  readNodeMetadataByBackend,
  releaseObjectQuietly,
  resolveObjectIdDetailed,
  sameSessionAndFrame,
} from "./action-target-frame-cdp.js";
import { checkTargetCorrespondence } from "./action-target-labels.js";
import type {
  CapturedFrameState,
  CdpBoxModelResult,
  CdpDescribeNodeResult,
  CdpNodeForLocationResult,
  CdpRuntimeEvalResult,
  ObjectCleanupHost,
} from "./action-target-types.js";
import {
  MAX_FOCUS_DEPTH,
  MAX_HIT_TEST_DEPTH,
  attrsArrayToMap,
  extractObjectId,
  isEditableTag,
  makeTarget,
  pointInConvexQuad,
  quadToBoundingBox,
  invertQuadPoint,
  requireAttachmentGen,
} from "./action-target-types.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionTargetResolverPort,
  OperationContext,
  PinnedRefIdentity,
  RefStateInspection,
  ResolveFocusedOptions,
  StrictViewportMetrics,
  ValidatedRecipient,
} from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { isSensitiveInputAttrs } from "./sensitive-input.js";
import type { OverlaySuppressor } from "./target-resolver.js";

export interface HitTestContext {
  readonly resolver: ActionTargetResolverPort;
  readonly overlaySuppressor?: OverlaySuppressor;
  readonly tabId: number;
  readonly attachmentGeneration: AttachmentGeneration;
  readonly documentGeneration: DocumentGeneration;
  readonly viewportPoint: CoordinatePoint;
  readonly startViewport: StrictViewportMetrics;
  readonly cdp: CdpPort;
  readonly signal: AbortSignal;
  readonly rootFrameId: string;
}

function buildIframeRecipient(
  ctx: HitTestContext,
  hitFrameId: string,
  hitCaptured: CapturedFrameState,
  backendNodeId: number,
  tagName: string,
): ValidatedRecipient {
  return {
    tabId: ctx.tabId,
    attachmentGeneration: ctx.attachmentGeneration,
    documentGeneration: ctx.documentGeneration,
    frameId: hitFrameId,
    sessionId: hitCaptured.sessionId,
    sessionIncarnation: hitCaptured.sessionIncarnation,
    origin: hitCaptured.origin,
    backendNodeId,
    childDocRevision: hitCaptured.childDocRevision,
    ancestorFrameDeps: hitCaptured.ancestorFrameDeps,
    point: ctx.viewportPoint,
    editable: false,
    tagName,
    inputType: "",
    sensitive: false,
  };
}

async function resolveChildIframeCoords(
  ctx: HitTestContext,
  hitCaptured: CapturedFrameState,
  childFrameId: string,
  backendNodeId: number,
  docPoint: CoordinatePoint,
): Promise<CoordinatePoint | null> {
  // Enforce child frame origin policy & capture state BEFORE touching child session or box model.
  const childCaptured = captureFrameState(ctx.resolver, ctx.tabId, childFrameId);
  const boxRes = await ctx.cdp.sendCommand<CdpBoxModelResult>(
    makeTarget(ctx.tabId, hitCaptured.sessionId),
    "DOM.getBoxModel",
    { backendNodeId },
    ctx.attachmentGeneration,
    ctx.signal,
  );
  assertCapturedFrameStable(ctx.resolver, ctx.tabId, hitCaptured);
  assertCapturedFrameStable(ctx.resolver, ctx.tabId, childCaptured);

  const contentQuad = boxRes?.model?.content;
  const borderQuad = boxRes?.model?.border ?? contentQuad;
  const contentBox = contentQuad ? quadToBoundingBox(contentQuad) : null;
  if (
    !contentQuad ||
    contentQuad.length < 8 ||
    !contentBox ||
    contentBox.width <= 0 ||
    contentBox.height <= 0 ||
    !pointInConvexQuad(docPoint.x, docPoint.y, contentQuad) ||
    (borderQuad && !pointInConvexQuad(docPoint.x, docPoint.y, borderQuad))
  ) {
    return null;
  }

  const uv = invertQuadPoint(docPoint.x, docPoint.y, contentQuad);
  if (!uv || uv.u < 0 || uv.u > 1 || uv.v < 0 || uv.v > 1) {
    return null;
  }

  const ownerSessionRootFrameId = findOwnerSessionRootFrameId(
    ctx.resolver,
    ctx.tabId,
    childFrameId,
    ctx.rootFrameId,
  );
  const childViewport = await readChildViewportMetrics(
    {
      cdp: ctx.cdp,
      tabId: ctx.tabId,
      sessionId: childCaptured.sessionId,
      frameId: childFrameId,
      attachmentGeneration: ctx.attachmentGeneration,
      signal: ctx.signal,
    },
    ownerSessionRootFrameId,
    () => assertCapturedFrameStable(ctx.resolver, ctx.tabId, childCaptured),
  );
  assertCapturedFrameStable(ctx.resolver, ctx.tabId, childCaptured);
  return {
    x: uv.u * contentBox.width + childViewport.pageX,
    y: uv.v * contentBox.height + childViewport.pageY,
  };
}

export async function hitTestRecursive(ctx: HitTestContext): Promise<ValidatedRecipient> {
  const { resolver, overlaySuppressor, tabId, attachmentGeneration, cdp, signal } = ctx;
  const visitedFrames = new Set<string>();
  let currentFrameId = ctx.rootFrameId;
  let docX = ctx.viewportPoint.x + ctx.startViewport.pageX;
  let docY = ctx.viewportPoint.y + ctx.startViewport.pageY;

  for (let depth = 0; depth < MAX_HIT_TEST_DEPTH; depth += 1) {
    const currentCaptured = captureFrameState(resolver, tabId, currentFrameId);
    if (visitedFrames.has(currentFrameId)) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `Cyclic iframe hit-test detected at frame "${currentFrameId}".`,
          "not_started",
          false,
        ),
      );
    }
    visitedFrames.add(currentFrameId);

    const releaseOverlay =
      depth === 0 && overlaySuppressor
        ? await overlaySuppressor.acquire(tabId, { hidePixels: false })
        : undefined;
    let loc: CdpNodeForLocationResult;
    try {
      loc = await cdp.sendCommand<CdpNodeForLocationResult>(
        makeTarget(tabId, currentCaptured.sessionId),
        "DOM.getNodeForLocation",
        { x: Math.round(docX), y: Math.round(docY), includeUserAgentShadowDOM: false },
        attachmentGeneration,
        signal,
      );
    } finally {
      releaseOverlay?.();
    }

    if (typeof loc?.backendNodeId !== "number") {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Hit-test at (${ctx.viewportPoint.x}, ${ctx.viewportPoint.y}) did not resolve a DOM element.`,
          "not_started",
          true,
        ),
      );
    }
    // Fail closed when CDP omits frameId on hit-test result.
    if (typeof loc.frameId !== "string" || loc.frameId === "") {
      throw new PolicyError(
        makeProtocolError(
          "PROTECTED_ORIGIN",
          "Hit-test returned no frameId and cannot be verified against origin policy.",
          "not_started",
          false,
        ),
      );
    }
    assertCapturedFrameStable(resolver, tabId, currentCaptured);

    const hitFrameId = loc.frameId;
    const hitCaptured = captureFrameState(resolver, tabId, hitFrameId);
    const meta = await readNodeMetadataByBackend(
      { cdp, tabId, sessionId: hitCaptured.sessionId, attachmentGeneration, signal },
      loc.backendNodeId,
    );
    assertCapturedFrameStable(resolver, tabId, hitCaptured);

    const upperName = meta.nodeName.toUpperCase();
    if (upperName === "IFRAME" || upperName === "FRAME") {
      if (!meta.frameId) {
        throw new PolicyError(
          makeProtocolError(
            "PROTECTED_ORIGIN",
            "Hit iframe has no verifiable frameId and cannot be entered.",
            "not_started",
            false,
          ),
        );
      }
      const nextDoc = await resolveChildIframeCoords(
        ctx,
        hitCaptured,
        meta.frameId,
        loc.backendNodeId,
        { x: docX, y: docY },
      );
      if (!nextDoc) {
        // Border/padding hit: treat the iframe element itself as the recipient.
        return buildIframeRecipient(
          ctx,
          hitFrameId,
          hitCaptured,
          loc.backendNodeId,
          upperName.toLowerCase(),
        );
      }
      currentFrameId = meta.frameId;
      docX = nextDoc.x;
      docY = nextDoc.y;
      continue;
    }

    return {
      tabId,
      attachmentGeneration,
      documentGeneration: ctx.documentGeneration,
      frameId: hitFrameId,
      sessionId: hitCaptured.sessionId,
      sessionIncarnation: hitCaptured.sessionIncarnation,
      origin: hitCaptured.origin,
      backendNodeId: loc.backendNodeId,
      childDocRevision: hitCaptured.childDocRevision,
      ancestorFrameDeps: hitCaptured.ancestorFrameDeps,
      point: ctx.viewportPoint,
      editable: meta.editable,
      tagName: upperName.toLowerCase(),
      inputType: meta.inputType,
      sensitive: meta.sensitive,
    };
  }

  throw new PolicyError(
    makeProtocolError(
      "CDP_COMMAND_FAILED",
      `Exceeded maximum nested iframe hit-test depth (${MAX_HIT_TEST_DEPTH}).`,
      "not_started",
      false,
    ),
  );
}

export interface DescendFocusParams {
  readonly resolver: ActionTargetResolverPort;
  readonly tabId: number;
  readonly attachmentGeneration: AttachmentGeneration;
  readonly documentGeneration: DocumentGeneration;
  readonly rootFrameId: string;
  readonly cdp: CdpPort;
  readonly signal: AbortSignal;
  readonly cleanupHost?: ObjectCleanupHost;
}

export async function descendActiveElement(
  params: DescendFocusParams,
): Promise<ValidatedRecipient> {
  const { resolver, tabId, attachmentGeneration, documentGeneration, cdp, signal, cleanupHost } =
    params;
  const visitedFrames = new Set<string>();
  let currentFrameId = params.rootFrameId;

  for (let depth = 0; depth < MAX_FOCUS_DEPTH; depth += 1) {
    if (visitedFrames.has(currentFrameId)) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `Cyclic iframe focus chain detected at frame "${currentFrameId}".`,
          "not_started",
          false,
        ),
      );
    }
    const currentCaptured = captureFrameState(resolver, tabId, currentFrameId);
    visitedFrames.add(currentFrameId);
    const scope: FrameNodeScope = {
      cdp,
      tabId,
      sessionId: currentCaptured.sessionId,
      frameId: currentFrameId,
      attachmentGeneration,
      signal,
      cleanupHost,
    };
    // Always inspect document.activeElement inside an isolated world so page
    // scripts overriding getters cannot spoof focus ownership.
    const contextId = await createIsolatedWorldContext(scope, "agy-focus");
    const evalRes = await cdp.sendCommand<CdpRuntimeEvalResult>(
      makeTarget(tabId, currentCaptured.sessionId),
      "Runtime.evaluate",
      { contextId, expression: JS_ACTIVE_ELEMENT_EXPRESSION, returnByValue: false },
      attachmentGeneration,
      signal,
    );
    const objectId = extractObjectId(evalRes);
    let desc: CdpDescribeNodeResult;
    try {
      if (!objectId || evalRes?.exceptionDetails) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            `Unable to inspect focused element in frame "${currentFrameId}".`,
            "not_started",
            true,
          ),
        );
      }
      desc = await cdp.sendCommand<CdpDescribeNodeResult>(
        makeTarget(tabId, currentCaptured.sessionId),
        "DOM.describeNode",
        { objectId, depth: 0 },
        attachmentGeneration,
        signal,
      );
    } finally {
      if (objectId) await releaseObjectQuietly(scope, objectId);
    }
    assertCapturedFrameStable(resolver, tabId, currentCaptured);
    const node = desc?.node;
    if (!node || typeof node.backendNodeId !== "number") {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `Unable to describe focused DOM node in frame "${currentFrameId}".`,
          "not_started",
          true,
        ),
      );
    }
    const upperName = typeof node.nodeName === "string" ? node.nodeName.toUpperCase() : "";
    if (upperName === "IFRAME" || upperName === "FRAME") {
      if (typeof node.frameId !== "string" || node.frameId === "") {
        throw new PolicyError(
          makeProtocolError(
            "PROTECTED_ORIGIN",
            "Focused iframe has no verifiable frameId and cannot be entered.",
            "not_started",
            false,
          ),
        );
      }
      // Enforce origin policy BEFORE descending into focused child frame.
      assertFrameAllowedOrThrow(resolver, tabId, node.frameId);
      currentFrameId = node.frameId;
      continue;
    }

    const attrMap = attrsArrayToMap(Array.isArray(node.attributes) ? node.attributes : undefined);
    const inputType = attrMap.type ?? "";
    return {
      tabId,
      attachmentGeneration,
      documentGeneration,
      frameId: currentFrameId,
      sessionId: currentCaptured.sessionId,
      sessionIncarnation: currentCaptured.sessionIncarnation,
      origin: currentCaptured.origin,
      backendNodeId: node.backendNodeId,
      childDocRevision: currentCaptured.childDocRevision,
      ancestorFrameDeps: currentCaptured.ancestorFrameDeps,
      editable: isEditableTag(upperName, inputType, attrMap.contenteditable),
      tagName: upperName.toLowerCase(),
      inputType,
      sensitive: isSensitiveInputAttrs(upperName, attrMap),
    };
  }

  throw new PolicyError(
    makeProtocolError(
      "CDP_COMMAND_FAILED",
      `Exceeded maximum nested iframe focus depth (${MAX_FOCUS_DEPTH}).`,
      "not_started",
      false,
    ),
  );
}

export async function resolveFocusedRecipient(
  resolver: ActionTargetResolverPort,
  tabId: number,
  documentGeneration: DocumentGeneration,
  options: ResolveFocusedOptions,
  ctx: OperationContext,
): Promise<ValidatedRecipient> {
  const outcome = ctx.progress.mutatingDispatched ? "unknown" : "not_started";
  ctx.assertActive();
  ctx.assertDocumentGeneration?.(documentGeneration);
  const attachmentGeneration = requireAttachmentGen(ctx);
  const rootFrame = await resolver.refreshFrameTreeForAction(
    tabId,
    attachmentGeneration,
    ctx.scopedCdp,
    ctx.signal,
  );
  const recipient = await descendActiveElement({
    resolver,
    tabId,
    attachmentGeneration,
    documentGeneration,
    rootFrameId: rootFrame.frameId,
    cdp: ctx.scopedCdp,
    signal: ctx.signal,
    cleanupHost: ctx,
  });
  ctx.assertDocumentGeneration?.(documentGeneration);
  if (options.requireEditable && !recipient.editable) {
    throw new PolicyError(
      makeProtocolError("INVALID_PARAMS", "Focused element is not editable.", outcome, false),
    );
  }
  if (options.expectedRecipient) {
    const exp = options.expectedRecipient;
    const exactMatch =
      recipient.backendNodeId === exp.backendNodeId && sameSessionAndFrame(recipient, exp);
    if (!exactMatch) {
      let ancestorMatch = false;
      const isNonEditableDocRoot =
        recipient.editable !== true &&
        (recipient.tagName === "body" || recipient.tagName === "html");
      if (
        options.allowAncestorMatch === true &&
        !isNonEditableDocRoot &&
        sameSessionAndFrame(recipient, exp)
      ) {
        ancestorMatch = (
          await checkTargetCorrespondence({
            scope: {
              cdp: ctx.scopedCdp,
              tabId,
              sessionId: recipient.sessionId,
              frameId: recipient.frameId,
              attachmentGeneration,
              signal: ctx.signal,
              cleanupHost: ctx,
            },
            targetBackendNodeId: recipient.backendNodeId,
            leafBackendNodeId: exp.backendNodeId,
            allowLabelHit: false,
          })
        ).matched;
      }
      if (!ancestorMatch) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Focused element no longer matches the expected recipient.",
            outcome,
            outcome === "not_started",
          ),
        );
      }
    }
  }
  if (options.expectedTarget?.type === "ref") {
    const pinned = resolver.pinRefIdentity(
      tabId,
      documentGeneration,
      options.expectedTarget.ref,
      options.expectedTarget.expectedAttachmentGeneration,
    );
    if (
      !sameSessionAndFrame(recipient, pinned) ||
      recipient.backendNodeId !== pinned.backendNodeId
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Focused element does not match target ref "${pinned.ref}".`,
          outcome,
          outcome === "not_started",
        ),
      );
    }
  }
  return recipient;
}

export async function getFocusedRef(
  resolver: ActionTargetResolverPort,
  tabId: number,
  documentGeneration: DocumentGeneration,
  cdp: CdpPort,
  signal: AbortSignal,
  cleanupHost?: ObjectCleanupHost,
): Promise<ElementRef | null> {
  if (
    typeof resolver.hasPublishedRefsForDoc === "function" &&
    !resolver.hasPublishedRefsForDoc(tabId, documentGeneration)
  ) {
    return null;
  }
  const attachmentGeneration = await resolver.ensureTabPrepared(tabId, signal, { cdp });
  const rootFrame = await resolver.refreshFrameTreeForAction(
    tabId,
    attachmentGeneration,
    cdp,
    signal,
  );
  const focused = await descendActiveElement({
    resolver,
    tabId,
    attachmentGeneration,
    documentGeneration,
    rootFrameId: rootFrame.frameId,
    cdp,
    signal,
    cleanupHost,
  });
  const activeRef = resolver.findActiveRefByBackendNode(
    tabId,
    documentGeneration,
    focused.frameId,
    focused.backendNodeId,
  );
  return activeRef?.ref ?? null;
}

function makeInvalidRefState(
  frameId: string,
  reason: "doc_replaced" | "session_inaccessible",
  origin?: string,
): RefStateInspection {
  return {
    exists: false,
    attached: false,
    visible: false,
    enabled: false,
    frameId,
    ...(origin !== undefined ? { origin } : {}),
    reason,
  };
}

function validatePinnedFrameState(
  resolver: ActionTargetResolverPort,
  tabId: number,
  pinned: PinnedRefIdentity,
  documentGeneration: DocumentGeneration,
): RefStateInspection | null {
  if (documentGeneration !== pinned.documentGeneration) {
    return makeInvalidRefState(pinned.frameId, "doc_replaced", pinned.origin);
  }
  const liveFrame = resolver.getFrameEntry(tabId, pinned.frameId);
  if (
    !liveFrame ||
    !liveFrame.allowed ||
    liveFrame.provisional === true ||
    liveFrame.identityDegraded === true ||
    !resolver.isFrameAndAncestorsAllowedById(tabId, pinned.frameId)
  ) {
    return makeInvalidRefState(pinned.frameId, "session_inaccessible");
  }
  if (
    liveFrame.sessionId !== pinned.sessionId ||
    liveFrame.sessionIncarnation !== pinned.sessionIncarnation ||
    resolver.getChildDocRevision(tabId, pinned.frameId) !== pinned.childDocRevision
  ) {
    return makeInvalidRefState(pinned.frameId, "doc_replaced", liveFrame.origin);
  }
  try {
    assertAncestorDepsMatch(resolver, tabId, pinned.ancestorFrameDeps);
  } catch {
    return makeInvalidRefState(pinned.frameId, "doc_replaced", liveFrame.origin);
  }
  return null;
}

export async function inspectRefState(
  resolver: ActionTargetResolverPort,
  tabId: number,
  documentGeneration: DocumentGeneration,
  pinned: PinnedRefIdentity,
  cdp: CdpPort,
  signal: AbortSignal,
): Promise<RefStateInspection> {
  const preInvalid = validatePinnedFrameState(resolver, tabId, pinned, documentGeneration);
  if (preInvalid) return preInvalid;
  const frameOrigin = resolver.getFrameEntry(tabId, pinned.frameId)!.origin;
  const scope: FrameNodeScope = {
    cdp,
    tabId,
    sessionId: pinned.sessionId,
    frameId: pinned.frameId,
    attachmentGeneration: pinned.attachmentGeneration,
    signal,
  };
  const resolved = await resolveObjectIdDetailed(scope, pinned.backendNodeId);
  const postResolveInvalid = validatePinnedFrameState(resolver, tabId, pinned, documentGeneration);
  if (postResolveInvalid) {
    if (resolved.ok) await releaseObjectQuietly(scope, resolved.objectId);
    return postResolveInvalid;
  }
  if (!resolved.ok) {
    return {
      exists: false,
      attached: false,
      visible: false,
      enabled: false,
      frameId: pinned.frameId,
      origin: frameOrigin,
      reason: resolved.reason,
    };
  }
  let inspection: RefStateInspection;
  try {
    const res = await cdp.sendCommand<CdpRuntimeEvalResult>(
      makeTarget(tabId, pinned.sessionId),
      "Runtime.callFunctionOn",
      { objectId: resolved.objectId, functionDeclaration: JS_INSPECT_REF_STATE, returnByValue: true },
      pinned.attachmentGeneration,
      signal,
    );
    const val = res?.result?.value as
      | { attached?: boolean; visible?: boolean; enabled?: boolean; reason?: RefStateInspection["reason"] }
      | undefined;
    inspection =
      res?.exceptionDetails || !val || typeof val.attached !== "boolean"
        ? {
            exists: false,
            attached: false,
            visible: false,
            enabled: false,
            frameId: pinned.frameId,
            origin: frameOrigin,
            reason: "session_inaccessible",
          }
        : {
            exists: val.attached,
            attached: val.attached,
            visible: Boolean(val.visible),
            enabled: Boolean(val.enabled),
            frameId: pinned.frameId,
            origin: frameOrigin,
            reason: val.reason ?? (val.attached ? "ok" : "disconnected"),
          };
  } finally {
    await releaseObjectQuietly(scope, resolved.objectId);
  }
  return validatePinnedFrameState(resolver, tabId, pinned, documentGeneration) ?? inspection;
}
