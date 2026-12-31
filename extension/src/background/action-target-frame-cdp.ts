/**
 * Frame origin-policy guards, ancestor dependency checks, isolated-world
 * creation, CDP remote object lifecycle helpers, and child viewport metrics.
 */

import {
  JS_CHILD_VIEWPORT_METRICS_EXPRESSION,
  JS_IS_NODE_CONNECTED,
} from "./action-target-dom-scripts.js";
import type {
  CapturedFrameState,
  CdpDescribeNodeResult,
  CdpLayoutMetricsResult,
  CdpRuntimeEvalResult,
  ObjectCleanupHost,
  ResolveObjectResult,
} from "./action-target-types.js";
import {
  attrsArrayToMap,
  isEditableTag,
  isMissingNodeError,
  makeTarget,
  rethrowIfAborted,
  toFiniteOrZero,
  toPositiveFinite,
} from "./action-target-types.js";
import type { CdpPort } from "./debugger-transport.js";
import type { FrameEntry } from "./frame-reconciler.js";
import type {
  ActionTargetResolverPort,
  PinnedRefIdentity,
  RecipientAncestorDep,
  ValidatedRecipient,
} from "./m3-ports.js";
import type { AttachmentGeneration } from "../shared/generated/protocol.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { isSensitiveInputAttrs } from "./sensitive-input.js";

export interface FrameNodeScope {
  readonly cdp: CdpPort;
  readonly tabId: number;
  readonly sessionId: string | null;
  readonly frameId: string;
  readonly attachmentGeneration: AttachmentGeneration;
  readonly signal: AbortSignal;
  readonly cleanupHost?: ObjectCleanupHost;
}

export function sameSessionAndFrame(
  recipient: Pick<ValidatedRecipient, "frameId" | "sessionId" | "sessionIncarnation">,
  pinned: Pick<PinnedRefIdentity, "frameId" | "sessionId" | "sessionIncarnation">,
): boolean {
  return (
    recipient.frameId === pinned.frameId &&
    recipient.sessionId === pinned.sessionId &&
    recipient.sessionIncarnation === pinned.sessionIncarnation
  );
}

export function findOwnerSessionRootFrameId(
  resolver: ActionTargetResolverPort,
  tabId: number,
  frameId: string,
  fallbackRootFrameId: string,
): string {
  const start = resolver.getFrameEntry(tabId, frameId);
  if (!start || start.sessionId === null) return fallbackRootFrameId;
  let cur = start;
  const visited = new Set<string>([cur.frameId]);
  while (cur.parentFrameId !== null && !visited.has(cur.parentFrameId)) {
    const parent = resolver.getFrameEntry(tabId, cur.parentFrameId);
    if (!parent || parent.sessionId !== start.sessionId) {
      break;
    }
    visited.add(parent.frameId);
    cur = parent;
  }
  return cur.frameId;
}

export function ancestorDepsEqual(
  a: ReadonlyArray<RecipientAncestorDep>,
  b: ReadonlyArray<RecipientAncestorDep>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const da = a[i]!;
    const db = b[i]!;
    if (
      da.frameId !== db.frameId ||
      da.sessionId !== db.sessionId ||
      da.sessionIncarnation !== db.sessionIncarnation ||
      da.childDocRevision !== db.childDocRevision
    ) {
      return false;
    }
  }
  return true;
}

export function assertAncestorDepsMatch(
  resolver: ActionTargetResolverPort,
  tabId: number,
  deps: ReadonlyArray<RecipientAncestorDep>,
): void {
  for (const dep of deps) {
    const live = resolver.getFrameEntry(tabId, dep.frameId);
    if (
      !live ||
      !live.allowed ||
      live.provisional === true ||
      live.identityDegraded === true ||
      live.sessionId !== dep.sessionId ||
      live.sessionIncarnation !== dep.sessionIncarnation ||
      resolver.getChildDocRevision(tabId, dep.frameId) !== dep.childDocRevision
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Ancestor frame "${dep.frameId}" changed or became unavailable.`,
          "not_started",
          true,
        ),
      );
    }
  }
}

export function captureFrameState(
  resolver: ActionTargetResolverPort,
  tabId: number,
  frameId: string,
): CapturedFrameState {
  assertFrameAllowedOrThrow(resolver, tabId, frameId);
  const frame = resolver.getFrameEntry(tabId, frameId)!;
  return {
    frameId,
    sessionId: frame.sessionId,
    sessionIncarnation: frame.sessionIncarnation,
    origin: frame.origin,
    childDocRevision: resolver.getChildDocRevision(tabId, frameId),
    ancestorFrameDeps: resolver.captureAncestorFrameDeps(tabId, frameId),
  };
}

export function assertSingleFrameEntryAllowed(
  resolver: ActionTargetResolverPort,
  tabId: number,
  frameId: string,
): FrameEntry {
  const live = resolver.getFrameEntry(tabId, frameId);
  if (!live) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Frame "${frameId}" is no longer available.`,
        "not_started",
        true,
      ),
    );
  }
  if (live.blockedCode === "OWN_ORIGIN_BLOCKED") {
    throw new PolicyError(
      makeProtocolError(
        "OWN_ORIGIN_BLOCKED",
        `Frame "${frameId}" belongs to own extension origin.`,
        "not_started",
        false,
      ),
    );
  }
  if (live.hasProtectedEvidence === true) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        `Frame "${frameId}" has protected-origin evidence.`,
        "not_started",
        false,
      ),
    );
  }
  if (live.provisional === true || live.identityDegraded === true) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Frame "${frameId}" is provisional or degraded.`,
        "not_started",
        true,
      ),
    );
  }
  if (!live.allowed) {
    throw new PolicyError(
      makeProtocolError(
        live.blockedCode ?? "PROTECTED_ORIGIN",
        `Frame "${frameId}" is blocked by origin policy.`,
        "not_started",
        false,
      ),
    );
  }
  return live;
}

export function assertCapturedFrameStable(
  resolver: ActionTargetResolverPort,
  tabId: number,
  captured: CapturedFrameState,
): void {
  const checkDep = (
    dep: Omit<CapturedFrameState, "origin" | "ancestorFrameDeps">,
  ): void => {
    const live = assertSingleFrameEntryAllowed(resolver, tabId, dep.frameId);
    if (
      live.sessionId !== dep.sessionId ||
      live.sessionIncarnation !== dep.sessionIncarnation ||
      (dep.sessionId !== null &&
        resolver.getSessionIncarnation(tabId, dep.sessionId) !== dep.sessionIncarnation) ||
      resolver.getChildDocRevision(tabId, dep.frameId) !== dep.childDocRevision
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Frame "${dep.frameId}" changed during target inspection.`,
          "not_started",
          true,
        ),
      );
    }
  };
  checkDep(captured);
  for (const anc of captured.ancestorFrameDeps) {
    checkDep(anc);
  }
  if (!resolver.isFrameAndAncestorsAllowedById(tabId, captured.frameId)) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        `Frame "${captured.frameId}" or an ancestor is blocked by origin policy.`,
        "not_started",
        false,
      ),
    );
  }
}

export function assertFrameAllowedOrThrow(
  resolver: ActionTargetResolverPort,
  tabId: number,
  frameId: string,
): void {
  assertSingleFrameEntryAllowed(resolver, tabId, frameId);
  for (const anc of resolver.captureAncestorFrameDeps(tabId, frameId)) {
    assertSingleFrameEntryAllowed(resolver, tabId, anc.frameId);
  }
  if (!resolver.isFrameAndAncestorsAllowedById(tabId, frameId)) {
    throw new PolicyError(
      makeProtocolError(
        "PROTECTED_ORIGIN",
        `Frame "${frameId}" or an ancestor is blocked by origin policy.`,
        "not_started",
        false,
      ),
    );
  }
}

export async function createIsolatedWorldContext(
  scope: Omit<FrameNodeScope, "cleanupHost">,
  worldName = "agy-action-inspect",
): Promise<number> {
  const res = await scope.cdp.sendCommand<{ executionContextId?: number }>(
    makeTarget(scope.tabId, scope.sessionId),
    "Page.createIsolatedWorld",
    { frameId: scope.frameId, worldName },
    scope.attachmentGeneration,
    scope.signal,
  );
  if (typeof res?.executionContextId !== "number") {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `Failed to create isolated world for frame "${scope.frameId}".`,
        "not_started",
        true,
      ),
    );
  }
  return res.executionContextId;
}

export async function resolveObjectIdDetailed(
  scope: FrameNodeScope,
  backendNodeId: number,
  executionContextId?: number,
): Promise<ResolveObjectResult> {
  let ctxId = executionContextId;
  if (ctxId === undefined) {
    try {
      ctxId = await createIsolatedWorldContext(scope);
    } catch (err) {
      rethrowIfAborted(err, scope.signal);
      return { ok: false, reason: "session_inaccessible" };
    }
  }
  try {
    const res = await scope.cdp.sendCommand<{ object?: { objectId?: string } }>(
      makeTarget(scope.tabId, scope.sessionId),
      "DOM.resolveNode",
      { backendNodeId, executionContextId: ctxId },
      scope.attachmentGeneration,
      scope.signal,
    );
    const objectId = res?.object?.objectId;
    if (typeof objectId === "string" && objectId !== "") {
      if (scope.signal.aborted) {
        await releaseObjectQuietly(scope, objectId);
        return { ok: false, reason: "session_inaccessible" };
      }
      return { ok: true, objectId };
    }
    return { ok: false, reason: "session_inaccessible" };
  } catch (err) {
    rethrowIfAborted(err, scope.signal);
    return {
      ok: false,
      reason: isMissingNodeError(err) ? "not_found" : "session_inaccessible",
    };
  }
}

export type NodeConnectednessStatus =
  | "connected"
  | "disconnected"
  | "not_found"
  | "indeterminate";

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error && signal.reason.name === "AbortError") {
    return signal.reason;
  }
  const err = new Error(
    typeof signal.reason === "string" && signal.reason !== ""
      ? signal.reason
      : "Operation aborted.",
  );
  err.name = "AbortError";
  return err;
}

/**
 * Strict error-preserving probe checking whether a backend node is still
 * connected to the DOM. Rethrows `AbortError`, `PolicyError`, and unexpected
 * CDP transport errors instead of collapsing them to `"indeterminate"`.
 */
export async function probeNodeConnectedness(
  scope: FrameNodeScope,
  backendNodeId: number,
): Promise<NodeConnectednessStatus> {
  if (scope.signal.aborted) {
    throw createAbortError(scope.signal);
  }
  let objectId: string | undefined;
  try {
    const ctxId = await createIsolatedWorldContext(scope);
    const resolved = await scope.cdp.sendCommand<{ object?: { objectId?: string } }>(
      makeTarget(scope.tabId, scope.sessionId),
      "DOM.resolveNode",
      { backendNodeId, executionContextId: ctxId },
      scope.attachmentGeneration,
      scope.signal,
    );
    const rawId = resolved?.object?.objectId;
    if (typeof rawId !== "string" || rawId === "") {
      return "indeterminate";
    }
    objectId = rawId;
    if (scope.signal.aborted) {
      throw createAbortError(scope.signal);
    }
    const evalRes = await scope.cdp.sendCommand<CdpRuntimeEvalResult>(
      makeTarget(scope.tabId, scope.sessionId),
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration: JS_IS_NODE_CONNECTED,
        returnByValue: true,
      },
      scope.attachmentGeneration,
      scope.signal,
    );
    if (evalRes?.exceptionDetails) {
      return "indeterminate";
    }
    if (evalRes?.result?.value === true) return "connected";
    if (evalRes?.result?.value === false) return "disconnected";
    return "indeterminate";
  } catch (err) {
    rethrowIfAborted(err, scope.signal);
    if (err instanceof PolicyError) {
      throw err;
    }
    if (isMissingNodeError(err)) {
      return "not_found";
    }
    throw err;
  } finally {
    if (objectId !== undefined) {
      await releaseObjectQuietly(scope, objectId);
    }
  }
}

export async function resolveObjectId(
  scope: FrameNodeScope,
  backendNodeId: number,
  executionContextId?: number,
): Promise<string | null> {
  const res = await resolveObjectIdDetailed(scope, backendNodeId, executionContextId);
  return res.ok ? res.objectId : null;
}

function makeReleaseTimeoutSignal(): AbortSignal {
  return typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(500)
    : new AbortController().signal;
}

export function registerDeferredObjectRelease(
  cleanupHost: ObjectCleanupHost,
  tabId: number,
  sessionId: string | null,
  objectId: string,
): void {
  cleanupHost.registerCleanup(
    `release:${tabId}:${sessionId ?? "root"}:${objectId}`,
    async (c) => {
      const gen = c.getCurrentAttachmentGeneration();
      if (!gen) return;
      await c.cdp
        .sendCommand(
          makeTarget(tabId, sessionId),
          "Runtime.releaseObject",
          { objectId },
          gen,
          makeReleaseTimeoutSignal(),
        )
        .catch(() => undefined);
    },
  );
}

export async function releaseObjectQuietly(
  scope: Pick<
    FrameNodeScope,
    "cdp" | "tabId" | "sessionId" | "attachmentGeneration" | "signal" | "cleanupHost"
  >,
  objectId: string,
): Promise<void> {
  if (scope.signal.aborted && scope.cleanupHost) {
    registerDeferredObjectRelease(
      scope.cleanupHost,
      scope.tabId,
      scope.sessionId,
      objectId,
    );
    return;
  }
  const releaseSignal = scope.signal.aborted ? makeReleaseTimeoutSignal() : scope.signal;
  try {
    await scope.cdp.sendCommand(
      makeTarget(scope.tabId, scope.sessionId),
      "Runtime.releaseObject",
      { objectId },
      scope.attachmentGeneration,
      releaseSignal,
    );
  } catch {
    if (scope.signal.aborted && scope.cleanupHost) {
      registerDeferredObjectRelease(
        scope.cleanupHost,
        scope.tabId,
        scope.sessionId,
        objectId,
      );
    }
  }
}

export async function readNodeMetadataByBackend(
  scope: Omit<FrameNodeScope, "frameId" | "cleanupHost">,
  backendNodeId: number,
): Promise<{
  nodeName: string;
  frameId?: string;
  attributes?: string[];
  editable: boolean;
  inputType: string;
  sensitive: boolean;
}> {
  const desc = await scope.cdp.sendCommand<CdpDescribeNodeResult>(
    makeTarget(scope.tabId, scope.sessionId),
    "DOM.describeNode",
    { backendNodeId, depth: 0 },
    scope.attachmentGeneration,
    scope.signal,
  );
  const node = desc?.node;
  const nodeName = typeof node?.nodeName === "string" ? node.nodeName : "";
  const attributes = Array.isArray(node?.attributes) ? node.attributes : undefined;
  const attrMap = attrsArrayToMap(attributes);
  const inputType = attrMap.type ?? "";
  return {
    nodeName,
    ...(typeof node?.frameId === "string" && node.frameId !== ""
      ? { frameId: node.frameId }
      : {}),
    ...(attributes ? { attributes } : {}),
    inputType,
    editable: isEditableTag(nodeName, inputType, attrMap.contenteditable),
    sensitive: isSensitiveInputAttrs(nodeName, attrMap),
  };
}

function buildOptionalSize(
  width: unknown,
  height: unknown,
): { width?: number; height?: number } {
  const w = toPositiveFinite(width);
  const h = toPositiveFinite(height);
  return {
    ...(w !== undefined ? { width: w } : {}),
    ...(h !== undefined ? { height: h } : {}),
  };
}

export async function readChildViewportMetrics(
  scope: Omit<FrameNodeScope, "cleanupHost">,
  ownerSessionRootFrameId: string,
  onAfterIsolatedWorld?: () => void,
): Promise<{ pageX: number; pageY: number; width?: number; height?: number }> {
  if (scope.frameId === ownerSessionRootFrameId && scope.sessionId !== null) {
    const metrics = await scope.cdp.sendCommand<CdpLayoutMetricsResult>(
      makeTarget(scope.tabId, scope.sessionId),
      "Page.getLayoutMetrics",
      undefined,
      scope.attachmentGeneration,
      scope.signal,
    );
    const layout = metrics?.cssLayoutViewport ?? metrics?.layoutViewport;
    const visual = metrics?.cssVisualViewport ?? metrics?.visualViewport;
    const pageX = visual?.pageX;
    const pageY = visual?.pageY;
    if (
      typeof pageX === "number" &&
      Number.isFinite(pageX) &&
      typeof pageY === "number" &&
      Number.isFinite(pageY)
    ) {
      // Match target-resolver.ts getSessionViewport priority so hit-test
      // inversion is the exact inverse of projectBoxToRoot.
      const rawWidth =
        layout?.clientWidth ??
        metrics?.layoutViewport?.clientWidth ??
        visual?.clientWidth ??
        metrics?.visualViewport?.clientWidth;
      const rawHeight =
        layout?.clientHeight ??
        metrics?.layoutViewport?.clientHeight ??
        visual?.clientHeight ??
        metrics?.visualViewport?.clientHeight;
      return { pageX, pageY, ...buildOptionalSize(rawWidth, rawHeight) };
    }
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `Unable to read scroll offset for child OOPIF frame "${scope.frameId}".`,
        "not_started",
        true,
      ),
    );
  }
  const contextId = await createIsolatedWorldContext(scope, "agy-hit-scroll");
  onAfterIsolatedWorld?.();
  const evalRes = await scope.cdp.sendCommand<CdpRuntimeEvalResult>(
    makeTarget(scope.tabId, scope.sessionId),
    "Runtime.evaluate",
    {
      contextId,
      expression: JS_CHILD_VIEWPORT_METRICS_EXPRESSION,
      returnByValue: true,
    },
    scope.attachmentGeneration,
    scope.signal,
  );
  const val = evalRes?.result?.value as
    | { pageX?: unknown; pageY?: unknown; width?: unknown; height?: unknown }
    | undefined;
  return {
    pageX: toFiniteOrZero(val?.pageX),
    pageY: toFiniteOrZero(val?.pageY),
    ...buildOptionalSize(val?.width, val?.height),
  };
}
