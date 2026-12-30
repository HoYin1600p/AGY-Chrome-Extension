/**
 * Leaf-verified pointer, focus, form, scroll, and wait-state targeting
 * built strictly against `ActionTargetResolverPort`.
 *
 * Security invariants:
 * - Frame origin policy is ALWAYS verified before descending into any iframe
 *   or OOPIF session (never touches disallowed, provisional, or degraded frames).
 * - Mandatory recursive recipient hit-testing runs even when `force: true`.
 * - Coordinate targets never scroll and require finite viewport coordinates.
 * - `resolveFocusedRecipient` inspects focus state directly and never clicks.
 */

import type {
  AttachmentGeneration,
  CoordinatePoint,
  DocumentGeneration,
  ElementRef,
  RefTarget,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type { FrameEntry } from "./frame-reconciler.js";
import type {
  ActionTargetPort,
  ActionTargetResolverPort,
  FormControlInspection,
  InspectFormControlOptions,
  OperationContext,
  PinnedRefIdentity,
  RecipientAncestorDep,
  RefStateInspection,
  ResolveFocusedOptions,
  ResolvePointerOptions,
  ScrollTargetInspection,
  SelectOptionInfo,
  StrictViewportMetrics,
  ValidatedRecipient,
  VerifySelectionOptions,
} from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { isSensitiveInputAttrs } from "./sensitive-input.js";
import type { BoundingBox, OverlaySuppressor } from "./target-resolver.js";

export interface CreateActionTargetOptions {
  readonly overlaySuppressor?: OverlaySuppressor;
  readonly getDocumentGeneration?: (tabId: number) => DocumentGeneration | undefined;
  readonly cdp?: CdpPort;
}

const MAX_HIT_TEST_DEPTH = 16;
const MAX_FOCUS_DEPTH = 16;
const GEOMETRY_SETTLE_BUDGET_MS = 150;
const GEOMETRY_TOLERANCE_PX = 2;

interface CdpBoxModelResult {
  model?: {
    content?: number[];
    border?: number[];
  };
}

interface CdpDescribeNodeResult {
  node?: {
    nodeId?: number;
    backendNodeId?: number;
    nodeName?: string;
    frameId?: string;
    attributes?: string[];
  };
}

interface CdpRuntimeEvalResult {
  result?: {
    type?: string;
    subtype?: string;
    value?: unknown;
    objectId?: string;
  };
  exceptionDetails?: unknown;
}

interface CdpLayoutMetricsResult {
  cssLayoutViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  layoutViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number; scale?: number };
  visualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number; scale?: number };
}

interface CdpNodeForLocationResult {
  backendNodeId?: number;
  frameId?: string;
  nodeId?: number;
}

function makeTarget(tabId: number, sessionId: string | null): chrome.debugger.DebuggerSession {
  return sessionId ? { tabId, sessionId } : { tabId };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function quadToBoundingBox(quad: ReadonlyArray<number>): BoundingBox | null {
  if (quad.length < 8) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < 8; i += 2) {
    const x = quad[i]!;
    const y = quad[i + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const width = maxX - minX;
  const height = maxY - minY;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0) {
    return null;
  }
  return { x: minX, y: minY, width, height };
}

function cross2d(ax: number, ay: number, bx: number, by: number): number {
  return ax * by - ay * bx;
}

function pointInConvexQuad(px: number, py: number, quad: ReadonlyArray<number>): boolean {
  if (quad.length < 8) return false;
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const j = (i + 1) % 4;
    const x0 = quad[i * 2]!;
    const y0 = quad[i * 2 + 1]!;
    const x1 = quad[j * 2]!;
    const y1 = quad[j * 2 + 1]!;
    const c = cross2d(x1 - x0, y1 - y0, px - x0, py - y0);
    if (Math.abs(c) < 1e-9) continue;
    const s = c > 0 ? 1 : -1;
    if (sign === 0) {
      sign = s;
    } else if (sign !== s) {
      return false;
    }
  }
  return true;
}

function mapBilinearPoint(
  u: number,
  v: number,
  quad: ReadonlyArray<number>,
): { x: number; y: number } {
  const x0 = quad[0]!;
  const y0 = quad[1]!;
  const x1 = quad[2]!;
  const y1 = quad[3]!;
  const x2 = quad[4]!;
  const y2 = quad[5]!;
  const x3 = quad[6]!;
  const y3 = quad[7]!;
  const x =
    (1 - u) * (1 - v) * x0 + u * (1 - v) * x1 + u * v * x2 + (1 - u) * v * x3;
  const y =
    (1 - u) * (1 - v) * y0 + u * (1 - v) * y1 + u * v * y2 + (1 - u) * v * y3;
  return { x, y };
}

/**
 * Inverts a point `(px, py)` inside a convex quad into normalized `(u, v) in [0, 1]^2`
 * using damped Newton-Raphson iterations. Returns `null` if degenerate.
 */
function invertQuadPoint(
  px: number,
  py: number,
  quad: ReadonlyArray<number>,
): { u: number; v: number } | null {
  if (quad.length < 8) return null;
  let u = 0.5;
  let v = 0.5;
  const x0 = quad[0]!;
  const y0 = quad[1]!;
  const x1 = quad[2]!;
  const y1 = quad[3]!;
  const x2 = quad[4]!;
  const y2 = quad[5]!;
  const x3 = quad[6]!;
  const y3 = quad[7]!;

  for (let iter = 0; iter < 10; iter += 1) {
    const cur = mapBilinearPoint(u, v, quad);
    const ex = cur.x - px;
    const ey = cur.y - py;
    if (Math.abs(ex) < 1e-6 && Math.abs(ey) < 1e-6) {
      return { u, v };
    }
    const dxdu = (1 - v) * (x1 - x0) + v * (x2 - x3);
    const dydu = (1 - v) * (y1 - y0) + v * (y2 - y3);
    const dxdv = (1 - u) * (x3 - x0) + u * (x2 - x1);
    const dydv = (1 - u) * (y3 - y0) + u * (y2 - y1);
    const det = dxdu * dydv - dxdv * dydu;
    if (Math.abs(det) < 1e-10) {
      return null;
    }
    const du = (dydv * ex - dxdv * ey) / det;
    const dv = (-dydu * ex + dxdu * ey) / det;
    u -= du;
    v -= dv;
  }
  return { u, v };
}

function boxesClose(a: BoundingBox, b: BoundingBox, tolerance = GEOMETRY_TOLERANCE_PX): boolean {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

function attrsArrayToMap(attributes: ReadonlyArray<string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!attributes) return out;
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    const key = attributes[i];
    const value = attributes[i + 1];
    if (typeof key === "string" && typeof value === "string") {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

function pickApprovalLabel(attrs: Record<string, string>): string | undefined {
  const candidate = attrs["aria-label"] || attrs.placeholder || attrs.name || attrs.title || "";
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : undefined;
}

async function readApprovalLabel(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  frameId: string,
  backendNodeId: number,
  nodeName: string,
  attrMap: Record<string, string>,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
  cleanupHost?: ObjectCleanupHost,
): Promise<string | undefined> {
  const fromAttrs = pickApprovalLabel(attrMap);
  if (fromAttrs) return fromAttrs;
  if (isSensitiveInputAttrs(nodeName, attrMap)) {
    return undefined;
  }
  const lowerTag = nodeName.toLowerCase();
  if (lowerTag === "input") {
    const t = (attrMap.type ?? "text").toLowerCase();
    if (t === "button" || t === "submit" || t === "reset") {
      const val = (attrMap.value ?? "").trim();
      if (val.length > 0) return val.slice(0, 128);
    }
  } else if (lowerTag !== "textarea" && lowerTag !== "select") {
    try {
      const objId = await resolveObjectId(
        cdp,
        tabId,
        sessionId,
        frameId,
        backendNodeId,
        attachmentGeneration,
        signal,
        undefined,
        cleanupHost,
      );
      if (objId) {
        try {
          const evalRes = await cdp.sendCommand<CdpRuntimeEvalResult>(
            makeTarget(tabId, sessionId),
            "Runtime.callFunctionOn",
            {
              objectId: objId,
              functionDeclaration: `function() {
                const el = this;
                if (!el) return "";
                const tag = (el.tagName || "").toLowerCase();
                if (tag === "input" || tag === "textarea" || tag === "select") return "";
                const raw = (typeof el.innerText === "string" && el.innerText.trim())
                  ? el.innerText
                  : (el.textContent || "");
                return raw.replace(/\\s+/g, " ").trim().slice(0, 128);
              }`,
              returnByValue: true,
            },
            attachmentGeneration,
            signal,
          );
          const text =
            typeof evalRes?.result?.value === "string" ? evalRes.result.value.trim() : "";
          if (text.length > 0) {
            return text.slice(0, 128);
          }
        } finally {
          await releaseObjectQuietly(
            cdp,
            tabId,
            sessionId,
            objId,
            attachmentGeneration,
            signal,
            cleanupHost,
          );
        }
      }
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw err;
      // Fall back to role/tag label when read-only text inspection fails.
    }
  }
  const role = (attrMap.role ?? "").trim().toLowerCase();
  const fallback = role || lowerTag;
  return fallback.length > 0 ? fallback.slice(0, 128) : undefined;
}

function isContentEditableAttrValue(value: string | undefined): boolean {
  if (value === undefined) return false;
  const lower = value.trim().toLowerCase();
  return lower === "" || lower === "true" || lower === "plaintext-only";
}

function isEditableTag(
  tagName: string,
  inputType: string,
  contentEditableAttr: string | undefined,
): boolean {
  const lower = tagName.toLowerCase();
  if (lower === "textarea") return true;
  if (lower === "input") {
    const t = inputType.toLowerCase();
    return (
      t !== "button" &&
      t !== "submit" &&
      t !== "reset" &&
      t !== "checkbox" &&
      t !== "radio" &&
      t !== "image" &&
      t !== "file" &&
      t !== "range" &&
      t !== "color" &&
      t !== "hidden"
    );
  }
  return isContentEditableAttrValue(contentEditableAttr);
}

function isMissingNodeError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("no node with given id") ||
    msg.includes("could not find node") ||
    msg.includes("does not belong to the document") ||
    msg.includes("node is detached")
  );
}

function isBoxModelUnavailableError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("could not compute box model") ||
    msg.includes("no box model")
  );
}

function findOwnerSessionRootFrameId(
  resolver: ActionTargetResolverPort,
  tabId: number,
  frameId: string,
  fallbackRootFrameId: string,
): string {
  const start = resolver.getFrameEntry(tabId, frameId);
  if (!start) return fallbackRootFrameId;
  if (start.sessionId === null) return fallbackRootFrameId;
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

function ancestorDepsEqual(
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

function assertAncestorDepsMatch(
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

interface CapturedFrameState {
  frameId: string;
  sessionId: string | null;
  sessionIncarnation: number | null;
  origin: string;
  childDocRevision: number;
  ancestorFrameDeps: ReadonlyArray<RecipientAncestorDep>;
}

function captureFrameState(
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

function assertSingleFrameEntryAllowed(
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

function assertCapturedFrameStable(
  resolver: ActionTargetResolverPort,
  tabId: number,
  captured: CapturedFrameState,
): void {
  const checkDep = (dep: Omit<CapturedFrameState, "origin" | "ancestorFrameDeps">): void => {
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

function assertFrameAllowedOrThrow(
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

function requireAttachmentGen(ctx: OperationContext): AttachmentGeneration {
  const gen = ctx.getAttachmentGeneration();
  if (!gen) {
    throw new PolicyError(
      makeProtocolError(
        "STALE_ELEMENT_REF",
        `Tab ${ctx.tabId} has no active attachment generation.`,
        "not_started",
        true,
      ),
    );
  }
  return gen;
}

type ResolveObjectResult =
  | { readonly ok: true; readonly objectId: string }
  | { readonly ok: false; readonly reason: "not_found" | "session_inaccessible" };

async function createIsolatedWorldContext(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  frameId: string,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
  worldName = "agy-action-inspect",
): Promise<number> {
  const res = await cdp.sendCommand<{ executionContextId?: number }>(
    makeTarget(tabId, sessionId),
    "Page.createIsolatedWorld",
    { frameId, worldName },
    attachmentGeneration,
    signal,
  );
  if (typeof res?.executionContextId !== "number") {
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `Failed to create isolated world for frame "${frameId}".`,
        "not_started",
        true,
      ),
    );
  }
  return res.executionContextId;
}

async function resolveObjectIdDetailed(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  frameId: string,
  backendNodeId: number,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
  executionContextId?: number,
  cleanupHost?: ObjectCleanupHost,
): Promise<ResolveObjectResult> {
  let ctxId = executionContextId;
  if (ctxId === undefined) {
    try {
      ctxId = await createIsolatedWorldContext(
        cdp,
        tabId,
        sessionId,
        frameId,
        attachmentGeneration,
        signal,
      );
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw err;
      return { ok: false, reason: "session_inaccessible" };
    }
  }
  try {
    const res = await cdp.sendCommand<{ object?: { objectId?: string } }>(
      makeTarget(tabId, sessionId),
      "DOM.resolveNode",
      { backendNodeId, executionContextId: ctxId },
      attachmentGeneration,
      signal,
    );
    if (typeof res?.object?.objectId === "string" && res.object.objectId !== "") {
      if (signal.aborted) {
        await releaseObjectQuietly(
          cdp,
          tabId,
          sessionId,
          res.object.objectId,
          attachmentGeneration,
          signal,
          cleanupHost,
        );
        return { ok: false, reason: "session_inaccessible" };
      }
      return { ok: true, objectId: res.object.objectId };
    }
    return { ok: false, reason: "session_inaccessible" };
  } catch (err) {
    if (isAbortError(err) || signal.aborted) throw err;
    if (isMissingNodeError(err)) {
      return { ok: false, reason: "not_found" };
    }
    return { ok: false, reason: "session_inaccessible" };
  }
}

async function resolveObjectId(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  frameId: string,
  backendNodeId: number,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
  executionContextId?: number,
  cleanupHost?: ObjectCleanupHost,
): Promise<string | null> {
  const res = await resolveObjectIdDetailed(
    cdp,
    tabId,
    sessionId,
    frameId,
    backendNodeId,
    attachmentGeneration,
    signal,
    executionContextId,
    cleanupHost,
  );
  return res.ok ? res.objectId : null;
}

type ObjectCleanupHost = Pick<OperationContext, "registerCleanup" | "unregisterCleanup">;

function makeReleaseTimeoutSignal(): AbortSignal {
  return typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(500)
    : new AbortController().signal;
}

function registerDeferredObjectRelease(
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

async function releaseObjectQuietly(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  objectId: string,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
  cleanupHost?: ObjectCleanupHost,
): Promise<void> {
  if (signal.aborted && cleanupHost) {
    registerDeferredObjectRelease(cleanupHost, tabId, sessionId, objectId);
    return;
  }
  const releaseSignal = signal.aborted ? makeReleaseTimeoutSignal() : signal;
  try {
    await cdp.sendCommand(
      makeTarget(tabId, sessionId),
      "Runtime.releaseObject",
      { objectId },
      attachmentGeneration,
      releaseSignal,
    );
  } catch {
    if (signal.aborted && cleanupHost) {
      registerDeferredObjectRelease(cleanupHost, tabId, sessionId, objectId);
    }
  }
}

async function readNodeMetadataByBackend(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  backendNodeId: number,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
): Promise<{
  nodeName: string;
  frameId?: string;
  attributes?: string[];
  editable: boolean;
  inputType: string;
  sensitive: boolean;
}> {
  const desc = await cdp.sendCommand<CdpDescribeNodeResult>(
    makeTarget(tabId, sessionId),
    "DOM.describeNode",
    { backendNodeId, depth: 0 },
    attachmentGeneration,
    signal,
  );
  const node = desc?.node;
  const nodeName = typeof node?.nodeName === "string" ? node.nodeName : "";
  const attributes = Array.isArray(node?.attributes) ? node.attributes : undefined;
  const attrMap = attrsArrayToMap(attributes);
  const inputType = attrMap.type ?? "";
  const contentEditableAttr = attrMap.contenteditable;
  return {
    nodeName,
    ...(typeof node?.frameId === "string" && node.frameId !== "" ? { frameId: node.frameId } : {}),
    ...(attributes ? { attributes } : {}),
    inputType,
    editable: isEditableTag(nodeName, inputType, contentEditableAttr),
    sensitive: isSensitiveInputAttrs(nodeName, attrMap),
  };
}

async function readChildViewportMetrics(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  frameId: string,
  ownerSessionRootFrameId: string,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
  onAfterIsolatedWorld?: () => void,
): Promise<{ pageX: number; pageY: number; width?: number; height?: number }> {
  if (frameId === ownerSessionRootFrameId && sessionId !== null) {
    const metrics = await cdp.sendCommand<CdpLayoutMetricsResult>(
      makeTarget(tabId, sessionId),
      "Page.getLayoutMetrics",
      undefined,
      attachmentGeneration,
      signal,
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
      const width =
        typeof rawWidth === "number" && Number.isFinite(rawWidth) && rawWidth > 0
          ? rawWidth
          : undefined;
      const height =
        typeof rawHeight === "number" && Number.isFinite(rawHeight) && rawHeight > 0
          ? rawHeight
          : undefined;
      return { pageX, pageY, ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) };
    }
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `Unable to read scroll offset for child OOPIF frame "${frameId}".`,
        "not_started",
        true,
      ),
    );
  }
  const contextId = await createIsolatedWorldContext(
    cdp,
    tabId,
    sessionId,
    frameId,
    attachmentGeneration,
    signal,
    "agy-hit-scroll",
  );
  onAfterIsolatedWorld?.();
  const evalRes = await cdp.sendCommand<CdpRuntimeEvalResult>(
    makeTarget(tabId, sessionId),
    "Runtime.evaluate",
    {
      contextId,
      expression:
        "({ pageX: window.scrollX || 0, pageY: window.scrollY || 0, width: document.documentElement?.clientWidth || window.innerWidth || 0, height: document.documentElement?.clientHeight || window.innerHeight || 0 })",
      returnByValue: true,
    },
    attachmentGeneration,
    signal,
  );
  const val = evalRes?.result?.value as
    | { pageX?: unknown; pageY?: unknown; width?: unknown; height?: unknown }
    | undefined;
  const width =
    typeof val?.width === "number" && Number.isFinite(val.width) && val.width > 0
      ? val.width
      : undefined;
  const height =
    typeof val?.height === "number" && Number.isFinite(val.height) && val.height > 0
      ? val.height
      : undefined;
  return {
    pageX: typeof val?.pageX === "number" && Number.isFinite(val.pageX) ? val.pageX : 0,
    pageY: typeof val?.pageY === "number" && Number.isFinite(val.pageY) ? val.pageY : 0,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

type LabelControlLookupResult =
  | {
      readonly status: "found";
      readonly controlBackendNodeId: number;
      readonly nodeName: string;
      readonly attrMap: Record<string, string>;
    }
  | { readonly status: "none" }
  | { readonly status: "error" };

type EnclosingLabelLookupResult =
  | { readonly status: "found"; readonly labelBackendNodeId: number }
  | { readonly status: "none" }
  | { readonly status: "error" };

type TargetCorrespondenceResult = {
  matched: boolean;
  targetIsLabel: boolean;
  matchedViaCoveringLabel?: boolean;
  matchedLabelBackendNodeId?: number;
  matchedActionableOwnerBackendNodeId?: number;
  labelActivationBlocked?: boolean;
  readonly indeterminate?: boolean;
};

const JS_INTERACTIVE_LABEL_STOP_HELPER = `
  const isInteractiveStop = (el) => {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (
      tag === 'button' ||
      tag === 'select' ||
      tag === 'textarea' ||
      tag === 'embed' ||
      tag === 'iframe'
    ) {
      return true;
    }
    if (tag === 'details' || tag === 'summary') {
      return !el.isContentEditable;
    }
    if (tag === 'input') {
      return (el.type || '').toLowerCase() !== 'hidden';
    }
    if (tag === 'a') {
      if (el.isContentEditable) return false;
      return typeof el.hasAttribute === 'function'
        ? el.hasAttribute('href')
        : ('href' in el && el.href !== undefined && el.href !== null);
    }
    if (tag === 'audio' || tag === 'video') {
      return typeof el.hasAttribute === 'function'
        ? el.hasAttribute('controls')
        : Boolean(el.controls);
    }
    if (tag === 'img') {
      if (el.isContentEditable) return false;
      return typeof el.hasAttribute === 'function'
        ? el.hasAttribute('usemap')
        : Boolean(el.useMap);
    }
    return false;
  };
  const labelOwnsNode = (labelEl, el) =>
    'control' in labelEl
      ? labelEl.control === el
      : Boolean(el.id && labelEl.htmlFor && labelEl.htmlFor === el.id);
`;

async function findNearestEnclosingLabel(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  frameId: string,
  leafBackendNodeId: number,
  knownTagName: string | undefined,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
  cleanupHost?: ObjectCleanupHost,
): Promise<EnclosingLabelLookupResult> {
  if (knownTagName?.toLowerCase() === "label") {
    return { status: "found", labelBackendNodeId: leafBackendNodeId };
  }
  const objId = await resolveObjectId(
    cdp,
    tabId,
    sessionId,
    frameId,
    leafBackendNodeId,
    attachmentGeneration,
    signal,
    undefined,
    cleanupHost,
  );
  if (!objId) return { status: "error" };
  try {
    let lblRes: CdpRuntimeEvalResult | undefined;
    try {
      lblRes = await cdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, sessionId),
        "Runtime.callFunctionOn",
        {
          objectId: objId,
          functionDeclaration: `function() {
            ${JS_INTERACTIVE_LABEL_STOP_HELPER}
            let cur = this;
            let firstInteractive = null;
            for (let i = 0; i < 128 && cur; i++) {
              if (cur.tagName && cur.tagName.toLowerCase() === 'label') {
                return !firstInteractive || labelOwnsNode(cur, firstInteractive) ? cur : null;
              }
              if (!firstInteractive && isInteractiveStop(cur)) {
                firstInteractive = cur;
              }
              if (cur.parentNode) {
                cur = cur.parentNode;
              } else if (cur.nodeType === 11 && cur.host) {
                cur = cur.host;
              } else {
                return null;
              }
            }
            return cur ? '__exhausted' : null;
          }`,
          returnByValue: false,
        },
        attachmentGeneration,
        signal,
      );
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw err;
      return { status: "error" };
    }
    const lblObjectId =
      typeof lblRes?.result?.objectId === "string" && lblRes.result.objectId !== ""
        ? lblRes.result.objectId
        : undefined;
    try {
      if (!lblRes || lblRes.exceptionDetails || lblRes.result === undefined) {
        return { status: "error" };
      }
      if (lblObjectId) {
        let lblDesc: CdpDescribeNodeResult | undefined;
        try {
          lblDesc = await cdp.sendCommand<CdpDescribeNodeResult>(
            makeTarget(tabId, sessionId),
            "DOM.describeNode",
            { objectId: lblObjectId, depth: 0 },
            attachmentGeneration,
            signal,
          );
        } catch (err) {
          if (isAbortError(err) || signal.aborted) throw err;
          return { status: "error" };
        }
        if (typeof lblDesc?.node?.backendNodeId !== "number") {
          return { status: "error" };
        }
        return { status: "found", labelBackendNodeId: lblDesc.node.backendNodeId };
      }
      if (lblRes.result.value === "__exhausted" || lblRes.result.type === "string") {
        return { status: "error" };
      }
      if (
        lblRes.result.value === null ||
        (lblRes.result as { subtype?: unknown }).subtype === "null"
      ) {
        return { status: "none" };
      }
      return { status: "error" };
    } finally {
      if (lblObjectId) {
        await releaseObjectQuietly(
          cdp,
          tabId,
          sessionId,
          lblObjectId,
          attachmentGeneration,
          signal,
          cleanupHost,
        );
      }
    }
  } finally {
    await releaseObjectQuietly(
      cdp,
      tabId,
      sessionId,
      objId,
      attachmentGeneration,
      signal,
      cleanupHost,
    );
  }
}

async function resolveLabelAssociatedControl(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  frameId: string,
  labelBackendNodeId: number,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
  cleanupHost?: ObjectCleanupHost,
): Promise<LabelControlLookupResult> {
  const objId = await resolveObjectId(
    cdp,
    tabId,
    sessionId,
    frameId,
    labelBackendNodeId,
    attachmentGeneration,
    signal,
    undefined,
    cleanupHost,
  );
  if (!objId) return { status: "error" };
  try {
    let ctrlRes: CdpRuntimeEvalResult | undefined;
    try {
      ctrlRes = await cdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, sessionId),
        "Runtime.callFunctionOn",
        {
          objectId: objId,
          functionDeclaration: `function() {
            const lbl = this;
            if (!lbl || !lbl.tagName || lbl.tagName.toLowerCase() !== 'label') return null;
            if ('control' in lbl) return lbl.control || null;
            if (lbl.htmlFor) {
              const root = lbl.getRootNode ? lbl.getRootNode() : document;
              const el = (root && root.getElementById ? root.getElementById(lbl.htmlFor) : null) || document.getElementById(lbl.htmlFor);
              if (!el || !el.tagName) return null;
              const tag = el.tagName.toLowerCase();
              if (
                tag === 'button' ||
                tag === 'meter' ||
                tag === 'output' ||
                tag === 'progress' ||
                tag === 'select' ||
                tag === 'textarea' ||
                (tag === 'input' && (el.type || '').toLowerCase() !== 'hidden')
              ) {
                return el;
              }
              return null;
            }
            return null;
          }`,
          returnByValue: false,
        },
        attachmentGeneration,
        signal,
      );
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw err;
      return { status: "error" };
    }
    const ctrlObjectId =
      typeof ctrlRes?.result?.objectId === "string" && ctrlRes.result.objectId !== ""
        ? ctrlRes.result.objectId
        : undefined;
    try {
      if (!ctrlRes || ctrlRes.exceptionDetails || ctrlRes.result === undefined) {
        return { status: "error" };
      }
      if (ctrlObjectId) {
        let ctrlDesc: CdpDescribeNodeResult | undefined;
        try {
          ctrlDesc = await cdp.sendCommand<CdpDescribeNodeResult>(
            makeTarget(tabId, sessionId),
            "DOM.describeNode",
            { objectId: ctrlObjectId, depth: 0 },
            attachmentGeneration,
            signal,
          );
        } catch (err) {
          if (isAbortError(err) || signal.aborted) throw err;
          return { status: "error" };
        }
        if (typeof ctrlDesc?.node?.backendNodeId !== "number") {
          return { status: "error" };
        }
        return {
          status: "found",
          controlBackendNodeId: ctrlDesc.node.backendNodeId,
          nodeName: typeof ctrlDesc.node.nodeName === "string" ? ctrlDesc.node.nodeName : "",
          attrMap: attrsArrayToMap(ctrlDesc.node.attributes),
        };
      }
      if (
        ctrlRes.result.value === null ||
        (ctrlRes.result as { subtype?: unknown }).subtype === "null"
      ) {
        return { status: "none" };
      }
      return { status: "error" };
    } finally {
      if (ctrlObjectId) {
        await releaseObjectQuietly(
          cdp,
          tabId,
          sessionId,
          ctrlObjectId,
          attachmentGeneration,
          signal,
          cleanupHost,
        );
      }
    }
  } finally {
    await releaseObjectQuietly(
      cdp,
      tabId,
      sessionId,
      objId,
      attachmentGeneration,
      signal,
      cleanupHost,
    );
  }
}

/**
 * Checks whether `leafBackendNodeId` corresponds to `targetBackendNodeId`:
 * exact match, ordinary/open-shadow descendant, OR associated `<label>` for
 * checkbox/radio inputs when `allowLabelHit` is enabled.
 */
async function checkTargetCorrespondence(
  cdp: CdpPort,
  tabId: number,
  sessionId: string | null,
  frameId: string,
  targetBackendNodeId: number,
  leafBackendNodeId: number,
  allowLabelHit: boolean,
  labelForBackendNodeId: number | undefined,
  attachmentGeneration: AttachmentGeneration,
  signal: AbortSignal,
  cleanupHost?: ObjectCleanupHost,
): Promise<TargetCorrespondenceResult> {
  if (leafBackendNodeId === targetBackendNodeId) {
    return { matched: true, targetIsLabel: false };
  }
  let ctxId: number;
  try {
    ctxId = await createIsolatedWorldContext(
      cdp,
      tabId,
      sessionId,
      frameId,
      attachmentGeneration,
      signal,
    );
  } catch (err) {
    if (isAbortError(err) || signal.aborted) throw err;
    return { matched: false, targetIsLabel: false, indeterminate: true };
  }
  let targetObjectId: string | null = null;
  let leafObjectId: string | null = null;
  try {
    targetObjectId = await resolveObjectId(
      cdp,
      tabId,
      sessionId,
      frameId,
      targetBackendNodeId,
      attachmentGeneration,
      signal,
      ctxId,
      cleanupHost,
    );
    if (!targetObjectId) {
      return { matched: false, targetIsLabel: false, indeterminate: true };
    }
    leafObjectId = await resolveObjectId(
      cdp,
      tabId,
      sessionId,
      frameId,
      leafBackendNodeId,
      attachmentGeneration,
      signal,
      ctxId,
      cleanupHost,
    );
    if (!targetObjectId || !leafObjectId) {
      return { matched: false, targetIsLabel: false, indeterminate: true };
    }
    const targetObjId = targetObjectId;
    const leafObjId = leafObjectId;
    const recoverLabelBackendNodeId = async (
      functionDeclaration: string,
      errorMessage: string,
    ): Promise<number> => {
      let labelObjectId: string | undefined;
      try {
        const lblRes = await cdp.sendCommand<CdpRuntimeEvalResult>(
          makeTarget(tabId, sessionId),
          "Runtime.callFunctionOn",
          {
            objectId: targetObjId,
            arguments: [{ objectId: leafObjId }],
            functionDeclaration,
            returnByValue: false,
          },
          attachmentGeneration,
          signal,
        );
        labelObjectId =
          typeof lblRes?.result?.objectId === "string" && lblRes.result.objectId !== ""
            ? lblRes.result.objectId
            : undefined;
        if (lblRes?.exceptionDetails || !labelObjectId) {
          throw new PolicyError(
            makeProtocolError("STALE_ELEMENT_REF", errorMessage, "not_started", true),
          );
        }
        const lblDesc = await cdp.sendCommand<CdpDescribeNodeResult>(
          makeTarget(tabId, sessionId),
          "DOM.describeNode",
          { objectId: labelObjectId, depth: 0 },
          attachmentGeneration,
          signal,
        );
        if (typeof lblDesc?.node?.backendNodeId !== "number") {
          throw new PolicyError(
            makeProtocolError("STALE_ELEMENT_REF", errorMessage, "not_started", true),
          );
        }
        return lblDesc.node.backendNodeId;
      } catch (err) {
        if (isAbortError(err) || signal.aborted || err instanceof PolicyError) throw err;
        throw new PolicyError(
          makeProtocolError("STALE_ELEMENT_REF", errorMessage, "not_started", true),
        );
      } finally {
        if (labelObjectId) {
          await releaseObjectQuietly(
            cdp,
            tabId,
            sessionId,
            labelObjectId,
            attachmentGeneration,
            signal,
            cleanupHost,
          );
        }
      }
    };
    let res: CdpRuntimeEvalResult | undefined;
    try {
      res = await cdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, sessionId),
        "Runtime.callFunctionOn",
        {
          objectId: targetObjId,
          arguments: [{ objectId: leafObjId }],
          functionDeclaration: `function(leaf) {
            ${JS_INTERACTIVE_LABEL_STOP_HELPER}
            const target = this;
            const targetIsLabel = Boolean(target.tagName && target.tagName.toLowerCase() === 'label');
            if (target === leaf) return { matched: true, targetIsLabel };
            // Walk ancestors crossing open ShadowRoot boundaries via getRootNode().host.
            let cur = leaf;
            let nearestLabel = null;
            let firstInteractive = null;
            for (let i = 0; i < 128 && cur; i++) {
              if (cur === target) {
                if (targetIsLabel) {
                  if (nearestLabel) {
                    return {
                      matched: true,
                      targetIsLabel: true,
                      labelActivationBlocked: true,
                      hasEnclosingLabel: true,
                      enclosingLabelIsLeaf: nearestLabel === leaf,
                    };
                  }
                  if (nearestLabel === false) {
                    return {
                      matched: true,
                      targetIsLabel: true,
                      labelActivationBlocked: true,
                      ...(firstInteractive && firstInteractive !== target
                        ? {
                            hasActionableOwner: true,
                            actionableOwnerIsLeaf: firstInteractive === leaf,
                          }
                        : {}),
                    };
                  }
                  if (firstInteractive && !labelOwnsNode(cur, firstInteractive)) {
                    return {
                      matched: true,
                      targetIsLabel: true,
                      labelActivationBlocked: true,
                      hasActionableOwner: true,
                      actionableOwnerIsLeaf: firstInteractive === leaf,
                    };
                  }
                  return { matched: true, targetIsLabel: true };
                }
                if (nearestLabel) {
                  return {
                    matched: true,
                    targetIsLabel,
                    hasEnclosingLabel: true,
                    enclosingLabelIsLeaf: nearestLabel === leaf,
                  };
                }
                if (firstInteractive && firstInteractive !== target) {
                  return {
                    matched: true,
                    targetIsLabel,
                    hasActionableOwner: true,
                    actionableOwnerIsLeaf: firstInteractive === leaf,
                  };
                }
                return { matched: true, targetIsLabel };
              }
              if (nearestLabel === null && cur.tagName && cur.tagName.toLowerCase() === 'label') {
                if (!firstInteractive || labelOwnsNode(cur, firstInteractive)) {
                  nearestLabel = cur;
                } else {
                  nearestLabel = false;
                }
              }
              if (!firstInteractive && isInteractiveStop(cur)) {
                firstInteractive = cur;
              }
              if (cur.parentNode) {
                cur = cur.parentNode;
              } else if (cur.nodeType === 11 && cur.host) {
                cur = cur.host;
              } else {
                cur = null;
                break;
              }
            }
            const containmentExhausted = Boolean(cur);
            if (containmentExhausted) {
              return { matched: false, targetIsLabel, indeterminate: true };
            }
            let labelWalkExhausted = false;
            if (${allowLabelHit ? "true" : "false"}) {
              const labelMatch = (control) => {
                let node = leaf;
                let firstInteractive = null;
                for (let i = 0; i < 64 && node; i++) {
                  if (node.tagName && node.tagName.toLowerCase() === 'label') {
                    if (firstInteractive && firstInteractive !== control) {
                      return null;
                    }
                    return labelOwnsNode(node, control) ? node : null;
                  }
                  if (!firstInteractive && isInteractiveStop(node)) {
                    firstInteractive = node;
                  }
                  node = node.parentNode || (node.nodeType === 11 ? node.host : null);
                }
                if (node) labelWalkExhausted = true;
                return null;
              };
              const isToggle =
                target.tagName &&
                target.tagName.toLowerCase() === 'input' &&
                (target.type === 'checkbox' || target.type === 'radio');
              if (isToggle) {
                const matchedLabel = labelMatch(target);
                if (matchedLabel) {
                  return {
                    matched: true,
                    targetIsLabel,
                    matchedViaCoveringLabel: true,
                    coveringLabelIsLeaf: matchedLabel === leaf,
                  };
                }
              }
            }
            if (labelWalkExhausted) {
              return { matched: false, targetIsLabel, indeterminate: true };
            }
            return { matched: false, targetIsLabel };
          }`,
          returnByValue: true,
        },
        attachmentGeneration,
        signal,
      );
    } catch (err) {
      if (isAbortError(err) || signal.aborted) throw err;
      return { matched: false, targetIsLabel: false, indeterminate: true };
    }
    const resObjectId =
      typeof res?.result?.objectId === "string" && res.result.objectId !== ""
        ? res.result.objectId
        : undefined;
    try {
      if (!res || res.exceptionDetails) {
        return { matched: false, targetIsLabel: false, indeterminate: true };
      }
      const rawVal = res.result?.value;
      if (rawVal === true) {
        return { matched: true, targetIsLabel: false };
      }
      if (rawVal && typeof rawVal === "object") {
        const obj = rawVal as {
          matched?: unknown;
          targetIsLabel?: unknown;
          matchedViaCoveringLabel?: unknown;
          coveringLabelIsLeaf?: unknown;
          hasEnclosingLabel?: unknown;
          enclosingLabelIsLeaf?: unknown;
          hasActionableOwner?: unknown;
          actionableOwnerIsLeaf?: unknown;
          labelActivationBlocked?: unknown;
          indeterminate?: unknown;
        };
        if (obj.indeterminate === true) {
          return {
            matched: false,
            targetIsLabel: obj.targetIsLabel === true,
            indeterminate: true,
          };
        }
        if (obj.matched === true) {
          const labelActivationBlocked = obj.labelActivationBlocked === true;
          if (obj.matchedViaCoveringLabel === true) {
            if (obj.coveringLabelIsLeaf === true) {
              return {
                matched: true,
                targetIsLabel: obj.targetIsLabel === true,
                matchedViaCoveringLabel: true,
                matchedLabelBackendNodeId: leafBackendNodeId,
              };
            }
            const coveringLabelBackendNodeId = await recoverLabelBackendNodeId(
              `function(leaf) {
                ${JS_INTERACTIVE_LABEL_STOP_HELPER}
                const target = this;
                let node = leaf;
                let firstInteractive = null;
                for (let i = 0; i < 64 && node; i++) {
                  if (node.tagName && node.tagName.toLowerCase() === 'label') {
                    if (firstInteractive && firstInteractive !== target) {
                      return null;
                    }
                    return labelOwnsNode(node, target) ? node : null;
                  }
                  if (!firstInteractive && isInteractiveStop(node)) {
                    firstInteractive = node;
                  }
                  node = node.parentNode || (node.nodeType === 11 ? node.host : null);
                }
                return null;
              }`,
              "Covering label identity could not be inspected.",
            );
            return {
              matched: true,
              targetIsLabel: obj.targetIsLabel === true,
              matchedViaCoveringLabel: true,
              matchedLabelBackendNodeId: coveringLabelBackendNodeId,
            };
          }
          if (obj.hasEnclosingLabel === true) {
            if (obj.enclosingLabelIsLeaf === true) {
              return {
                matched: true,
                targetIsLabel: obj.targetIsLabel === true,
                ...(labelActivationBlocked ? { labelActivationBlocked: true } : {}),
                matchedLabelBackendNodeId: leafBackendNodeId,
              };
            }
            const enclosingLabelBackendNodeId = await recoverLabelBackendNodeId(
              `function(leaf) {
                ${JS_INTERACTIVE_LABEL_STOP_HELPER}
                const target = this;
                let cur = leaf;
                let nearestLabel = null;
                let firstInteractive = null;
                for (let i = 0; i < 128 && cur; i++) {
                  if (cur === target) return nearestLabel || null;
                  if (nearestLabel === null && cur.tagName && cur.tagName.toLowerCase() === 'label') {
                    if (!firstInteractive || labelOwnsNode(cur, firstInteractive)) {
                      nearestLabel = cur;
                    } else {
                      nearestLabel = false;
                    }
                  }
                  if (!firstInteractive && isInteractiveStop(cur)) {
                    firstInteractive = cur;
                  }
                  if (cur.parentNode) {
                    cur = cur.parentNode;
                  } else if (cur.nodeType === 11 && cur.host) {
                    cur = cur.host;
                  } else {
                    break;
                  }
                }
                return null;
              }`,
              "Enclosing label identity could not be inspected.",
            );
            return {
              matched: true,
              targetIsLabel: obj.targetIsLabel === true,
              ...(labelActivationBlocked ? { labelActivationBlocked: true } : {}),
              matchedLabelBackendNodeId: enclosingLabelBackendNodeId,
            };
          }
          if (obj.hasActionableOwner === true) {
            if (obj.actionableOwnerIsLeaf === true) {
              return {
                matched: true,
                targetIsLabel: obj.targetIsLabel === true,
                ...(labelActivationBlocked ? { labelActivationBlocked: true } : {}),
                matchedActionableOwnerBackendNodeId: leafBackendNodeId,
              };
            }
            const actionableOwnerBackendNodeId = await recoverLabelBackendNodeId(
              `function(leaf) {
                ${JS_INTERACTIVE_LABEL_STOP_HELPER}
                const target = this;
                let cur = leaf;
                let firstInteractive = null;
                for (let i = 0; i < 128 && cur; i++) {
                  if (cur === target) {
                    return firstInteractive && firstInteractive !== target ? firstInteractive : null;
                  }
                  if (!firstInteractive && isInteractiveStop(cur)) {
                    firstInteractive = cur;
                  }
                  if (cur.parentNode) {
                    cur = cur.parentNode;
                  } else if (cur.nodeType === 11 && cur.host) {
                    cur = cur.host;
                  } else {
                    break;
                  }
                }
                return null;
              }`,
              "Actionable descendant identity could not be inspected.",
            );
            return {
              matched: true,
              targetIsLabel: obj.targetIsLabel === true,
              ...(labelActivationBlocked ? { labelActivationBlocked: true } : {}),
              matchedActionableOwnerBackendNodeId: actionableOwnerBackendNodeId,
            };
          }
          return {
            matched: true,
            targetIsLabel: obj.targetIsLabel === true,
            ...(labelActivationBlocked ? { labelActivationBlocked: true } : {}),
          };
        }
        if (obj.matched === false) {
          if (obj.targetIsLabel === true && allowLabelHit && labelForBackendNodeId !== undefined) {
            return { matched: leafBackendNodeId === labelForBackendNodeId, targetIsLabel: true };
          }
          if (allowLabelHit && labelForBackendNodeId !== undefined) {
            return { matched: leafBackendNodeId === labelForBackendNodeId, targetIsLabel: false };
          }
          return { matched: false, targetIsLabel: obj.targetIsLabel === true };
        }
        return { matched: false, targetIsLabel: false, indeterminate: true };
      }
      if (rawVal === false) {
        if (allowLabelHit && labelForBackendNodeId !== undefined) {
          return { matched: leafBackendNodeId === labelForBackendNodeId, targetIsLabel: false };
        }
        return { matched: false, targetIsLabel: false };
      }
      return { matched: false, targetIsLabel: false, indeterminate: true };
    } finally {
      if (resObjectId) {
        await releaseObjectQuietly(
          cdp,
          tabId,
          sessionId,
          resObjectId,
          attachmentGeneration,
          signal,
          cleanupHost,
        );
      }
    }
  } finally {
    if (targetObjectId) {
      await releaseObjectQuietly(
        cdp,
        tabId,
        sessionId,
        targetObjectId,
        attachmentGeneration,
        signal,
        cleanupHost,
      );
    }
    if (leafObjectId) {
      await releaseObjectQuietly(
        cdp,
        tabId,
        sessionId,
        leafObjectId,
        attachmentGeneration,
        signal,
        cleanupHost,
      );
    }
  }
}

export function createActionTarget(
  resolver: ActionTargetResolverPort,
  targetOptions: CreateActionTargetOptions = {},
): ActionTargetPort {
  const overlaySuppressor = targetOptions.overlaySuppressor;

  const hitTestRecursive = async (
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    documentGeneration: DocumentGeneration,
    viewportPoint: CoordinatePoint,
    startViewport: StrictViewportMetrics,
    cdp: CdpPort,
    signal: AbortSignal,
    rootFrameId: string,
  ): Promise<ValidatedRecipient> => {
    const visitedFrames = new Set<string>();
    let currentFrameId = rootFrameId;
    let docX = viewportPoint.x + startViewport.pageX;
    let docY = viewportPoint.y + startViewport.pageY;

    for (let depth = 0; depth < MAX_HIT_TEST_DEPTH; depth += 1) {
      const currentCaptured = captureFrameState(resolver, tabId, currentFrameId);
      const currentSessionId = currentCaptured.sessionId;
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
          makeTarget(tabId, currentSessionId),
          "DOM.getNodeForLocation",
          {
            x: Math.round(docX),
            y: Math.round(docY),
            includeUserAgentShadowDOM: false,
          },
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
            `Hit-test at (${viewportPoint.x}, ${viewportPoint.y}) did not resolve a DOM element.`,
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
        cdp,
        tabId,
        hitCaptured.sessionId,
        loc.backendNodeId,
        attachmentGeneration,
        signal,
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
        const childFrameId = meta.frameId;
        // Enforce child frame origin policy & capture state BEFORE touching child session or box model.
        const childCaptured = captureFrameState(resolver, tabId, childFrameId);

        const boxRes = await cdp.sendCommand<CdpBoxModelResult>(
          makeTarget(tabId, hitCaptured.sessionId),
          "DOM.getBoxModel",
          { backendNodeId: loc.backendNodeId },
          attachmentGeneration,
          signal,
        );
        assertCapturedFrameStable(resolver, tabId, hitCaptured);
        assertCapturedFrameStable(resolver, tabId, childCaptured);
        const contentQuad = boxRes?.model?.content;
        const borderQuad = boxRes?.model?.border ?? contentQuad;
        const contentBox = contentQuad ? quadToBoundingBox(contentQuad) : null;
        if (
          !contentQuad ||
          contentQuad.length < 8 ||
          !contentBox ||
          contentBox.width <= 0 ||
          contentBox.height <= 0 ||
          !pointInConvexQuad(docX, docY, contentQuad) ||
          (borderQuad && !pointInConvexQuad(docX, docY, borderQuad))
        ) {
          // Border/padding hit: treat the iframe element itself as the recipient.
          return {
            tabId,
            attachmentGeneration,
            documentGeneration,
            frameId: hitFrameId,
            sessionId: hitCaptured.sessionId,
            sessionIncarnation: hitCaptured.sessionIncarnation,
            origin: hitCaptured.origin,
            backendNodeId: loc.backendNodeId,
            childDocRevision: hitCaptured.childDocRevision,
            ancestorFrameDeps: hitCaptured.ancestorFrameDeps,
            point: viewportPoint,
            editable: false,
            tagName: upperName.toLowerCase(),
            inputType: "",
            sensitive: false,
          };
        }

        const uv = invertQuadPoint(docX, docY, contentQuad);
        if (!uv || uv.u < 0 || uv.u > 1 || uv.v < 0 || uv.v > 1) {
          return {
            tabId,
            attachmentGeneration,
            documentGeneration,
            frameId: hitFrameId,
            sessionId: hitCaptured.sessionId,
            sessionIncarnation: hitCaptured.sessionIncarnation,
            origin: hitCaptured.origin,
            backendNodeId: loc.backendNodeId,
            childDocRevision: hitCaptured.childDocRevision,
            ancestorFrameDeps: hitCaptured.ancestorFrameDeps,
            point: viewportPoint,
            editable: false,
            tagName: upperName.toLowerCase(),
            inputType: "",
            sensitive: false,
          };
        }

        const ownerSessionRootFrameId = findOwnerSessionRootFrameId(
          resolver,
          tabId,
          childFrameId,
          rootFrameId,
        );
        const childViewport = await readChildViewportMetrics(
          cdp,
          tabId,
          childCaptured.sessionId,
          childFrameId,
          ownerSessionRootFrameId,
          attachmentGeneration,
          signal,
          () => assertCapturedFrameStable(resolver, tabId, childCaptured),
        );
        assertCapturedFrameStable(resolver, tabId, childCaptured);
        const childLocalX = uv.u * contentBox.width;
        const childLocalY = uv.v * contentBox.height;
        currentFrameId = childFrameId;
        docX = childLocalX + childViewport.pageX;
        docY = childLocalY + childViewport.pageY;
        continue;
      }

      return {
        tabId,
        attachmentGeneration,
        documentGeneration,
        frameId: hitFrameId,
        sessionId: hitCaptured.sessionId,
        sessionIncarnation: hitCaptured.sessionIncarnation,
        origin: hitCaptured.origin,
        backendNodeId: loc.backendNodeId,
        childDocRevision: hitCaptured.childDocRevision,
        ancestorFrameDeps: hitCaptured.ancestorFrameDeps,
        point: viewportPoint,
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
  };

  const enrichLabelRecipient = async (
    cdp: CdpPort,
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    recipient: ValidatedRecipient,
    signal: AbortSignal,
    labelBackendNodeId: number = recipient.backendNodeId,
    cleanupHost?: ObjectCleanupHost,
  ): Promise<ValidatedRecipient> => {
    let associatedControlBackendNodeId: number | undefined;
    let controlSensitive = false;
    const ctrl = await resolveLabelAssociatedControl(
      cdp,
      tabId,
      recipient.sessionId,
      recipient.frameId,
      labelBackendNodeId,
      attachmentGeneration,
      signal,
      cleanupHost,
    );
    if (ctrl.status === "error") {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Target label associated control could not be inspected.",
          "not_started",
          true,
        ),
      );
    }
    if (ctrl.status === "found") {
      associatedControlBackendNodeId = ctrl.controlBackendNodeId;
      controlSensitive = isSensitiveInputAttrs(ctrl.nodeName, ctrl.attrMap);
    }
    return {
      ...recipient,
      pinnedLabelBackendNodeId: labelBackendNodeId,
      ...(associatedControlBackendNodeId !== undefined
        ? { associatedControlBackendNodeId }
        : {}),
      sensitive: recipient.sensitive === true || controlSensitive,
    };
  };

  const enrichEnclosingLabelRecipient = async (
    cdp: CdpPort,
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    recipient: ValidatedRecipient,
    signal: AbortSignal,
    cleanupHost?: ObjectCleanupHost,
  ): Promise<ValidatedRecipient> => {
    const labelLookup = await findNearestEnclosingLabel(
      cdp,
      tabId,
      recipient.sessionId,
      recipient.frameId,
      recipient.backendNodeId,
      recipient.tagName,
      attachmentGeneration,
      signal,
      cleanupHost,
    );
    if (labelLookup.status === "error") {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Target enclosing label could not be inspected.",
          "not_started",
          true,
        ),
      );
    }
    if (labelLookup.status === "none") {
      return recipient;
    }
    return enrichLabelRecipient(
      cdp,
      tabId,
      attachmentGeneration,
      recipient,
      signal,
      labelLookup.labelBackendNodeId,
      cleanupHost,
    );
  };

  const finalizeMatchedLabelRecipient = async (
    cdp: CdpPort,
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    pinned: PinnedRefIdentity,
    recipient: ValidatedRecipient,
    corr: TargetCorrespondenceResult,
    pinnedIsLabel: boolean,
    signal: AbortSignal,
    cleanupHost?: ObjectCleanupHost,
  ): Promise<ValidatedRecipient> => {
    let labelNodeId =
      corr.matchedLabelBackendNodeId !== undefined
        ? corr.matchedLabelBackendNodeId
        : pinnedIsLabel && corr.labelActivationBlocked !== true
          ? pinned.backendNodeId
          : recipient.tagName === "label"
            ? recipient.backendNodeId
            : undefined;
    const requiresCoveringControlMatch = corr.matchedViaCoveringLabel === true;
    if (labelNodeId === undefined && !pinnedIsLabel) {
      const labelLookup = await findNearestEnclosingLabel(
        cdp,
        tabId,
        pinned.sessionId,
        pinned.frameId,
        recipient.backendNodeId,
        recipient.tagName,
        attachmentGeneration,
        signal,
        cleanupHost,
      );
      if (labelLookup.status === "error") {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target enclosing label could not be inspected.",
            "not_started",
            true,
          ),
        );
      }
      if (labelLookup.status === "found") {
        labelNodeId = labelLookup.labelBackendNodeId;
      }
    }
    let associatedControlBackendNodeId: number | undefined;
    let controlSensitive = false;
    if (labelNodeId !== undefined) {
      const lookup = await resolveLabelAssociatedControl(
        cdp,
        tabId,
        pinned.sessionId,
        pinned.frameId,
        labelNodeId,
        attachmentGeneration,
        signal,
        cleanupHost,
      );
      if (lookup.status === "error") {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target label associated control could not be inspected.",
            "not_started",
            true,
          ),
        );
      }
      if (
        requiresCoveringControlMatch &&
        (lookup.status !== "found" || lookup.controlBackendNodeId !== pinned.backendNodeId)
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Covering label is no longer associated with the pinned control.",
            "not_started",
            true,
          ),
        );
      }
      if (lookup.status === "found") {
        associatedControlBackendNodeId = lookup.controlBackendNodeId;
        controlSensitive = isSensitiveInputAttrs(lookup.nodeName, lookup.attrMap);
      }
    } else if (requiresCoveringControlMatch) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Covering label is no longer associated with the pinned control.",
          "not_started",
          true,
        ),
      );
    }
    return {
      ...recipient,
      pinnedBackendNodeId: pinned.backendNodeId,
      ...(labelNodeId !== undefined ? { pinnedLabelBackendNodeId: labelNodeId } : {}),
      ...(associatedControlBackendNodeId !== undefined
        ? { associatedControlBackendNodeId }
        : {}),
      ...(corr.matchedActionableOwnerBackendNodeId !== undefined &&
      associatedControlBackendNodeId === undefined
        ? { actionableOwnerBackendNodeId: corr.matchedActionableOwnerBackendNodeId }
        : {}),
      sensitive: recipient.sensitive === true || controlSensitive,
    };
  };

  const resolvePointerTarget = async (
    tabId: number,
    documentGeneration: DocumentGeneration,
    target: RefTarget,
    options: ResolvePointerOptions,
    ctx: OperationContext,
  ): Promise<ValidatedRecipient> => {
    ctx.assertActive();
    const attachmentGeneration = requireAttachmentGen(ctx);
    const rootFrame = await resolver.refreshFrameTreeForAction(
      tabId,
      attachmentGeneration,
      ctx.scopedCdp,
      ctx.signal,
    );
    assertFrameAllowedOrThrow(resolver, tabId, rootFrame.frameId);
    const viewport = await resolver.getStrictViewport(tabId, ctx.scopedCdp, ctx.signal);

    if (target.type === "coords") {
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
      const coordRecipient = await hitTestRecursive(
        tabId,
        attachmentGeneration,
        documentGeneration,
        { x: target.x, y: target.y },
        viewport,
        ctx.scopedCdp,
        ctx.signal,
        rootFrame.frameId,
      );
      return enrichEnclosingLabelRecipient(
        ctx.scopedCdp,
        tabId,
        attachmentGeneration,
        coordRecipient,
        ctx.signal,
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

    if (options.allowScroll !== false) {
      await ctx.scopedCdp
        .sendCommand(
          makeTarget(tabId, pinned.sessionId),
          "DOM.scrollIntoViewIfNeeded",
          { backendNodeId: pinned.backendNodeId },
          attachmentGeneration,
          ctx.signal,
        )
        .catch((err) => {
          if (isAbortError(err) || ctx.signal.aborted) throw err;
        });
    }

    // Measure up to 2 matching boxes within ~150ms settle bound.
    const settleDeadline = Date.now() + GEOMETRY_SETTLE_BUDGET_MS;
    let prevBox: BoundingBox | null = null;
    let settledBox: BoundingBox;
    while (true) {
      ctx.assertActive();
      let boxRes: CdpBoxModelResult;
      try {
        boxRes = await ctx.scopedCdp.sendCommand<CdpBoxModelResult>(
          makeTarget(tabId, pinned.sessionId),
          "DOM.getBoxModel",
          { backendNodeId: pinned.backendNodeId },
          attachmentGeneration,
          ctx.signal,
        );
      } catch (err) {
        if (isAbortError(err) || ctx.signal.aborted) throw err;
        if (isBoxModelUnavailableError(err)) {
          throw new PolicyError(
            makeProtocolError(
              "ELEMENT_NOT_VISIBLE",
              `Element ref "${pinned.ref}" has no visible layout box.`,
              "not_started",
              true,
            ),
          );
        }
        throw err;
      }
      const localQuad = boxRes?.model?.border ?? boxRes?.model?.content;
      const localBox = localQuad ? quadToBoundingBox(localQuad) : null;
      if (!localBox || localBox.width <= 0 || localBox.height <= 0) {
        throw new PolicyError(
          makeProtocolError(
            "ELEMENT_NOT_VISIBLE",
            `Element ref "${pinned.ref}" has no visible layout box.`,
            "not_started",
            true,
          ),
        );
      }
      const rootBox = await resolver.projectBoxToRoot(
        tabId,
        pinned.frameId,
        localBox,
        ctx.scopedCdp,
        ctx.signal,
      );
      if (!rootBox || rootBox.width <= 0 || rootBox.height <= 0) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Element ref "${pinned.ref}" geometry could not be projected to root viewport.`,
            "not_started",
            true,
          ),
        );
      }
      if (prevBox && boxesClose(prevBox, rootBox)) {
        settledBox = rootBox;
        break;
      }
      prevBox = rootBox;
      if (Date.now() >= settleDeadline) {
        settledBox = rootBox;
        break;
      }
      await ctx.trackRawOperation(
        "geometry_settle",
        () => new Promise<void>((resolve) => setTimeout(resolve, 16)),
      );
    }

    const latestViewport = await resolver.getStrictViewport(tabId, ctx.scopedCdp, ctx.signal);
    const point: CoordinatePoint = {
      x: settledBox.x + settledBox.width / 2,
      y: settledBox.y + settledBox.height / 2,
    };
    if (
      !Number.isFinite(point.x) ||
      !Number.isFinite(point.y) ||
      point.x < 0 ||
      point.x > latestViewport.viewportWidth ||
      point.y < 0 ||
      point.y > latestViewport.viewportHeight
    ) {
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
    const recipient = await hitTestRecursive(
      tabId,
      attachmentGeneration,
      documentGeneration,
      point,
      latestViewport,
      ctx.scopedCdp,
      ctx.signal,
      rootFrame.frameId,
    );

    if (!options.force) {
      if (
        recipient.frameId !== pinned.frameId ||
        recipient.sessionId !== pinned.sessionId ||
        recipient.sessionIncarnation !== pinned.sessionIncarnation
      ) {
        throw new PolicyError(
          makeProtocolError(
            "ELEMENT_OCCLUDED",
            `Element ref "${pinned.ref}" is obscured by frame "${recipient.frameId}".`,
            "not_started",
            true,
          ),
        );
      }
      const corr = await checkTargetCorrespondence(
        ctx.scopedCdp,
        tabId,
        pinned.sessionId,
        pinned.frameId,
        pinned.backendNodeId,
        recipient.backendNodeId,
        options.allowLabelHit === true,
        options.labelForBackendNodeId,
        attachmentGeneration,
        ctx.signal,
        ctx,
      );
      if (corr.indeterminate === true) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target correspondence could not be inspected.",
            "not_started",
            true,
          ),
        );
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
      return finalizeMatchedLabelRecipient(
        ctx.scopedCdp,
        tabId,
        attachmentGeneration,
        pinned,
        recipient,
        corr,
        pinnedIsLabel,
        ctx.signal,
        ctx,
      );
    }

    if (
      recipient.frameId === pinned.frameId &&
      recipient.sessionId === pinned.sessionId &&
      recipient.sessionIncarnation === pinned.sessionIncarnation
    ) {
      if (recipient.backendNodeId === pinned.backendNodeId) {
        const pinnedRecipient: ValidatedRecipient = {
          ...recipient,
          pinnedBackendNodeId: pinned.backendNodeId,
          ...(recipient.tagName === "label"
            ? { pinnedLabelBackendNodeId: pinned.backendNodeId }
            : {}),
        };
        return enrichEnclosingLabelRecipient(
          ctx.scopedCdp,
          tabId,
          attachmentGeneration,
          pinnedRecipient,
          ctx.signal,
          ctx,
        );
      }

      let corr: TargetCorrespondenceResult;
      try {
        corr = await checkTargetCorrespondence(
          ctx.scopedCdp,
          tabId,
          pinned.sessionId,
          pinned.frameId,
          pinned.backendNodeId,
          recipient.backendNodeId,
          options.allowLabelHit === true,
          options.labelForBackendNodeId,
          attachmentGeneration,
          ctx.signal,
          ctx,
        );
      } catch (err) {
        if (isAbortError(err) || ctx.signal.aborted || err instanceof PolicyError) throw err;
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target correspondence could not be inspected.",
            "not_started",
            true,
          ),
        );
      }
      if (corr.indeterminate === true) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target correspondence could not be inspected.",
            "not_started",
            true,
          ),
        );
      }

      if (corr.matched) {
        return finalizeMatchedLabelRecipient(
          ctx.scopedCdp,
          tabId,
          attachmentGeneration,
          pinned,
          recipient,
          corr,
          corr.targetIsLabel,
          ctx.signal,
          ctx,
        );
      }
    }

    return enrichEnclosingLabelRecipient(
      ctx.scopedCdp,
      tabId,
      attachmentGeneration,
      recipient,
      ctx.signal,
      ctx,
    );
  };

  const revalidatePointerTarget = async (
    tabId: number,
    recipient: ValidatedRecipient,
    options: ResolvePointerOptions,
    ctx: OperationContext,
  ): Promise<ValidatedRecipient> => {
    const outcome = ctx.progress.mutatingDispatched ? "unknown" : "not_started";
    ctx.assertActive();
    ctx.assertDocumentGeneration?.(recipient.documentGeneration);
    const attachmentGeneration = requireAttachmentGen(ctx);
    if (recipient.attachmentGeneration !== attachmentGeneration) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Attachment generation changed before action dispatch.",
          outcome,
          outcome === "not_started",
        ),
      );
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
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Frame "${recipient.frameId}" changed before action dispatch.`,
          outcome,
          outcome === "not_started",
        ),
      );
    }
    const rootFrame = await resolver.refreshFrameTreeForAction(
      tabId,
      attachmentGeneration,
      ctx.scopedCdp,
      ctx.signal,
    );
    const viewport = await resolver.getStrictViewport(tabId, ctx.scopedCdp, ctx.signal);
    const fresh = await hitTestRecursive(
      tabId,
      attachmentGeneration,
      recipient.documentGeneration,
      recipient.point,
      viewport,
      ctx.scopedCdp,
      ctx.signal,
      rootFrame.frameId,
    );
    ctx.assertDocumentGeneration?.(recipient.documentGeneration);
    assertFrameAllowedOrThrow(resolver, tabId, fresh.frameId);
    assertAncestorDepsMatch(resolver, tabId, recipient.ancestorFrameDeps);
    const identityMismatch =
      fresh.frameId !== recipient.frameId ||
      fresh.sessionId !== recipient.sessionId ||
      fresh.sessionIncarnation !== recipient.sessionIncarnation ||
      fresh.childDocRevision !== recipient.childDocRevision ||
      !ancestorDepsEqual(fresh.ancestorFrameDeps, recipient.ancestorFrameDeps) ||
      (options.allowDifferentNode !== true && fresh.backendNodeId !== recipient.backendNodeId);
    if (identityMismatch) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Target leaf changed or became obscured before action dispatch.",
          outcome,
          outcome === "not_started",
        ),
      );
    }
    let freshActionableOwner: number | undefined;
    if (
      recipient.pinnedBackendNodeId !== undefined &&
      fresh.backendNodeId !== recipient.pinnedBackendNodeId
    ) {
      let corr: TargetCorrespondenceResult;
      try {
        corr = await checkTargetCorrespondence(
          ctx.scopedCdp,
          tabId,
          fresh.sessionId,
          fresh.frameId,
          recipient.pinnedBackendNodeId,
          fresh.backendNodeId,
          options.allowLabelHit === true,
          options.labelForBackendNodeId,
          attachmentGeneration,
          ctx.signal,
          ctx,
        );
      } catch (err) {
        if (isAbortError(err) || ctx.signal.aborted) throw err;
        corr = { matched: false, targetIsLabel: false, indeterminate: true };
      }
      if (corr.indeterminate === true || !corr.matched) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target ref correspondence changed before action dispatch.",
            outcome,
            outcome === "not_started",
          ),
        );
      }
      freshActionableOwner = corr.matchedActionableOwnerBackendNodeId;
    }
    let associatedControlBackendNodeId: number | undefined;
    let controlSensitive = false;
    const freshLabel = await findNearestEnclosingLabel(
      ctx.scopedCdp,
      tabId,
      fresh.sessionId,
      fresh.frameId,
      fresh.backendNodeId,
      fresh.tagName,
      attachmentGeneration,
      ctx.signal,
      ctx,
    );
    if (freshLabel.status === "error") {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Target enclosing label could not be inspected.",
          outcome,
          outcome === "not_started",
        ),
      );
    }
    const pinnedLabelNodeId = recipient.pinnedLabelBackendNodeId;
    if (pinnedLabelNodeId === undefined) {
      if (freshLabel.status === "found") {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target enclosing label changed before action dispatch.",
            outcome,
            outcome === "not_started",
          ),
        );
      }
    } else {
      if (
        freshLabel.status !== "found" ||
        freshLabel.labelBackendNodeId !== pinnedLabelNodeId
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target enclosing label changed before action dispatch.",
            outcome,
            outcome === "not_started",
          ),
        );
      }
      if (fresh.tagName !== "label") {
        let corr: TargetCorrespondenceResult;
        try {
          corr = await checkTargetCorrespondence(
            ctx.scopedCdp,
            tabId,
            fresh.sessionId,
            fresh.frameId,
            pinnedLabelNodeId,
            fresh.backendNodeId,
            options.allowLabelHit === true,
            options.labelForBackendNodeId,
            attachmentGeneration,
            ctx.signal,
            ctx,
          );
        } catch (err) {
          if (isAbortError(err) || ctx.signal.aborted) throw err;
          corr = { matched: false, targetIsLabel: false, indeterminate: true };
        }
        if (
          !corr.matched ||
          !corr.targetIsLabel ||
          corr.labelActivationBlocked === true ||
          corr.indeterminate === true
        ) {
          throw new PolicyError(
            makeProtocolError(
              "STALE_ELEMENT_REF",
              "Target pinned label correspondence changed before action dispatch.",
              outcome,
              outcome === "not_started",
            ),
          );
        }
      }
      const lookup = await resolveLabelAssociatedControl(
        ctx.scopedCdp,
        tabId,
        fresh.sessionId,
        fresh.frameId,
        pinnedLabelNodeId,
        attachmentGeneration,
        ctx.signal,
        ctx,
      );
      if (lookup.status === "error") {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target label associated control could not be inspected.",
            outcome,
            outcome === "not_started",
          ),
        );
      }
      const freshControlBackendNodeId =
        lookup.status === "found" ? lookup.controlBackendNodeId : undefined;
      if (lookup.status === "found") {
        associatedControlBackendNodeId = lookup.controlBackendNodeId;
        controlSensitive = isSensitiveInputAttrs(lookup.nodeName, lookup.attrMap);
      }
      if (freshControlBackendNodeId !== recipient.associatedControlBackendNodeId) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target label associated control changed before action dispatch.",
            outcome,
            outcome === "not_started",
          ),
        );
      }
    }
    let actionableOwnerBackendNodeId: number | undefined;
    if (recipient.pinnedBackendNodeId !== undefined) {
      const effectiveFreshActionableOwner =
        associatedControlBackendNodeId === undefined ? freshActionableOwner : undefined;
      if (effectiveFreshActionableOwner !== recipient.actionableOwnerBackendNodeId) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target actionable owner changed before action dispatch.",
            outcome,
            outcome === "not_started",
          ),
        );
      }
      actionableOwnerBackendNodeId = effectiveFreshActionableOwner;
    } else if (recipient.actionableOwnerBackendNodeId !== undefined) {
      if (fresh.backendNodeId === recipient.actionableOwnerBackendNodeId) {
        actionableOwnerBackendNodeId = recipient.actionableOwnerBackendNodeId;
      } else {
        let ownerCorr: TargetCorrespondenceResult;
        try {
          ownerCorr = await checkTargetCorrespondence(
            ctx.scopedCdp,
            tabId,
            fresh.sessionId,
            fresh.frameId,
            recipient.actionableOwnerBackendNodeId,
            fresh.backendNodeId,
            false,
            undefined,
            attachmentGeneration,
            ctx.signal,
            ctx,
          );
        } catch (err) {
          if (isAbortError(err) || ctx.signal.aborted) throw err;
          ownerCorr = { matched: false, targetIsLabel: false, indeterminate: true };
        }
        if (
          ownerCorr.indeterminate === true ||
          !ownerCorr.matched ||
          ownerCorr.matchedActionableOwnerBackendNodeId !== undefined
        ) {
          throw new PolicyError(
            makeProtocolError(
              "STALE_ELEMENT_REF",
              "Target actionable owner changed before action dispatch.",
              outcome,
              outcome === "not_started",
            ),
          );
        }
        actionableOwnerBackendNodeId = recipient.actionableOwnerBackendNodeId;
      }
    }
    return {
      ...fresh,
      ...(recipient.pinnedBackendNodeId !== undefined
        ? { pinnedBackendNodeId: recipient.pinnedBackendNodeId }
        : {}),
      ...(pinnedLabelNodeId !== undefined
        ? { pinnedLabelBackendNodeId: pinnedLabelNodeId }
        : {}),
      ...(associatedControlBackendNodeId !== undefined
        ? { associatedControlBackendNodeId }
        : {}),
      ...(actionableOwnerBackendNodeId !== undefined
        ? { actionableOwnerBackendNodeId }
        : {}),
      sensitive: fresh.sensitive === true || controlSensitive,
    };
  };

  const descendActiveElement = async (
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    documentGeneration: DocumentGeneration,
    rootFrameId: string,
    cdp: CdpPort,
    signal: AbortSignal,
    cleanupHost?: ObjectCleanupHost,
  ): Promise<ValidatedRecipient> => {
    const visitedFrames = new Set<string>();
    let currentFrameId = rootFrameId;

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
      const sessionId = currentCaptured.sessionId;
      // Always inspect document.activeElement inside an isolated world so page
      // scripts overriding getters cannot spoof focus ownership.
      const contextId = await createIsolatedWorldContext(
        cdp,
        tabId,
        sessionId,
        currentFrameId,
        attachmentGeneration,
        signal,
        "agy-focus",
      );

      const evalParams: Record<string, unknown> = {
        contextId,
        expression: `(() => {
          let el = document.activeElement;
          while (el && el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
          }
          return el || document.body || document.documentElement;
        })()`,
        returnByValue: false,
      };
      const evalRes = await cdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, sessionId),
        "Runtime.evaluate",
        evalParams,
        attachmentGeneration,
        signal,
      );
      const objectId =
        typeof evalRes?.result?.objectId === "string" && evalRes.result.objectId !== ""
          ? evalRes.result.objectId
          : undefined;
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
          makeTarget(tabId, sessionId),
          "DOM.describeNode",
          { objectId, depth: 0 },
          attachmentGeneration,
          signal,
        );
      } finally {
        if (objectId) {
          await releaseObjectQuietly(
            cdp,
            tabId,
            sessionId,
            objectId,
            attachmentGeneration,
            signal,
            cleanupHost,
          );
        }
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

      const attributes = Array.isArray(node.attributes) ? node.attributes : undefined;
      const attrMap = attrsArrayToMap(attributes);
      const inputType = attrMap.type ?? "";
      const contentEditableAttr = attrMap.contenteditable;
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
        editable: isEditableTag(upperName, inputType, contentEditableAttr),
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
  };

  const resolveFocusedRecipient = async (
    tabId: number,
    documentGeneration: DocumentGeneration,
    options: ResolveFocusedOptions,
    ctx: OperationContext,
  ): Promise<ValidatedRecipient> => {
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
    const recipient = await descendActiveElement(
      tabId,
      attachmentGeneration,
      documentGeneration,
      rootFrame.frameId,
      ctx.scopedCdp,
      ctx.signal,
      ctx,
    );
    ctx.assertDocumentGeneration?.(documentGeneration);
    if (options.requireEditable && !recipient.editable) {
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          "Focused element is not editable.",
          outcome,
          false,
        ),
      );
    }
    if (options.expectedRecipient) {
      const exp = options.expectedRecipient;
      const exactMatch =
        recipient.backendNodeId === exp.backendNodeId &&
        recipient.frameId === exp.frameId &&
        recipient.sessionId === exp.sessionId &&
        recipient.sessionIncarnation === exp.sessionIncarnation;
      if (!exactMatch) {
        let ancestorMatch = false;
        const isNonEditableDocRoot =
          recipient.editable !== true &&
          (recipient.tagName === "body" || recipient.tagName === "html");
        if (
          options.allowAncestorMatch === true &&
          !isNonEditableDocRoot &&
          recipient.frameId === exp.frameId &&
          recipient.sessionId === exp.sessionId &&
          recipient.sessionIncarnation === exp.sessionIncarnation
        ) {
          ancestorMatch = (
            await checkTargetCorrespondence(
              ctx.scopedCdp,
              tabId,
              recipient.sessionId,
              recipient.frameId,
              recipient.backendNodeId,
              exp.backendNodeId,
              false,
              undefined,
              attachmentGeneration,
              ctx.signal,
              ctx,
            )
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
    if (options.expectedTarget && options.expectedTarget.type === "ref") {
      const pinned = resolver.pinRefIdentity(
        tabId,
        documentGeneration,
        options.expectedTarget.ref,
        options.expectedTarget.expectedAttachmentGeneration,
      );
      if (
        recipient.frameId !== pinned.frameId ||
        recipient.sessionId !== pinned.sessionId ||
        recipient.sessionIncarnation !== pinned.sessionIncarnation ||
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
  };

  const validatePinnedFrameState = (
    tabId: number,
    pinned: PinnedRefIdentity,
    documentGeneration: DocumentGeneration,
  ): RefStateInspection | null => {
    if (documentGeneration !== pinned.documentGeneration) {
      return {
        exists: false,
        attached: false,
        visible: false,
        enabled: false,
        frameId: pinned.frameId,
        origin: pinned.origin,
        reason: "doc_replaced",
      };
    }
    const liveFrame = resolver.getFrameEntry(tabId, pinned.frameId);
    if (
      !liveFrame ||
      !liveFrame.allowed ||
      liveFrame.provisional === true ||
      liveFrame.identityDegraded === true ||
      !resolver.isFrameAndAncestorsAllowedById(tabId, pinned.frameId)
    ) {
      return {
        exists: false,
        attached: false,
        visible: false,
        enabled: false,
        frameId: pinned.frameId,
        reason: "session_inaccessible",
      };
    }
    if (
      liveFrame.sessionId !== pinned.sessionId ||
      liveFrame.sessionIncarnation !== pinned.sessionIncarnation ||
      resolver.getChildDocRevision(tabId, pinned.frameId) !== pinned.childDocRevision
    ) {
      return {
        exists: false,
        attached: false,
        visible: false,
        enabled: false,
        frameId: pinned.frameId,
        origin: liveFrame.origin,
        reason: "doc_replaced",
      };
    }
    try {
      assertAncestorDepsMatch(resolver, tabId, pinned.ancestorFrameDeps);
    } catch {
      return {
        exists: false,
        attached: false,
        visible: false,
        enabled: false,
        frameId: pinned.frameId,
        origin: liveFrame.origin,
        reason: "doc_replaced",
      };
    }
    return null;
  };

  const inspectRefState = async (
    tabId: number,
    documentGeneration: DocumentGeneration,
    pinned: PinnedRefIdentity,
    cdp: CdpPort,
    signal: AbortSignal,
  ): Promise<RefStateInspection> => {
    const preInvalid = validatePinnedFrameState(tabId, pinned, documentGeneration);
    if (preInvalid) {
      return preInvalid;
    }
    const frameOrigin = resolver.getFrameEntry(tabId, pinned.frameId)!.origin;

    const resolved = await resolveObjectIdDetailed(
      cdp,
      tabId,
      pinned.sessionId,
      pinned.frameId,
      pinned.backendNodeId,
      pinned.attachmentGeneration,
      signal,
    );
    const postResolveInvalid = validatePinnedFrameState(tabId, pinned, documentGeneration);
    if (postResolveInvalid) {
      if (resolved.ok) {
        await releaseObjectQuietly(
          cdp,
          tabId,
          pinned.sessionId,
          resolved.objectId,
          pinned.attachmentGeneration,
          signal,
        );
      }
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
    const objectId = resolved.objectId;
    let inspection: RefStateInspection;
    try {
      const res = await cdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, pinned.sessionId),
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            const el = this;
            if (!el || !el.isConnected) {
              return { attached: false, visible: false, enabled: false, reason: 'disconnected' };
            }
            let visible = true;
            const style = window.getComputedStyle(el);
            if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
              visible = false;
            }
            const rect = el.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0) {
              visible = false;
            }
            const ariaDisabled = el.getAttribute && el.getAttribute('aria-disabled') === 'true';
            const enabled = !el.disabled && !ariaDisabled;
            return { attached: true, visible, enabled, reason: visible ? 'ok' : 'hidden' };
          }`,
          returnByValue: true,
        },
        pinned.attachmentGeneration,
        signal,
      );
      const val = res?.result?.value as
        | { attached?: boolean; visible?: boolean; enabled?: boolean; reason?: RefStateInspection["reason"] }
        | undefined;
      if (res?.exceptionDetails || !val || typeof val.attached !== "boolean") {
        inspection = {
          exists: false,
          attached: false,
          visible: false,
          enabled: false,
          frameId: pinned.frameId,
          origin: frameOrigin,
          reason: "session_inaccessible",
        };
      } else {
        inspection = {
          exists: val.attached,
          attached: val.attached,
          visible: Boolean(val.visible),
          enabled: Boolean(val.enabled),
          frameId: pinned.frameId,
          origin: frameOrigin,
          reason: val.reason ?? (val.attached ? "ok" : "disconnected"),
        };
      }
    } finally {
      await releaseObjectQuietly(
        cdp,
        tabId,
        pinned.sessionId,
        objectId,
        pinned.attachmentGeneration,
        signal,
      );
    }
    const postReleaseInvalid = validatePinnedFrameState(tabId, pinned, documentGeneration);
    if (postReleaseInvalid) {
      return postReleaseInvalid;
    }
    return inspection;
  };

  const getFocusedRef = async (
    tabId: number,
    documentGeneration: DocumentGeneration,
    cdp: CdpPort,
    signal: AbortSignal,
    cleanupHost?: ObjectCleanupHost,
  ): Promise<ElementRef | null> => {
    const attachmentGeneration = await resolver.ensureTabPrepared(tabId, signal, { cdp });
    const rootFrame = await resolver.refreshFrameTreeForAction(
      tabId,
      attachmentGeneration,
      cdp,
      signal,
    );
    const focused = await descendActiveElement(
      tabId,
      attachmentGeneration,
      documentGeneration,
      rootFrame.frameId,
      cdp,
      signal,
      cleanupHost,
    );
    const activeRef = resolver.findActiveRefByBackendNode(
      tabId,
      documentGeneration,
      focused.frameId,
      focused.backendNodeId,
    );
    return activeRef?.ref ?? null;
  };

  const inspectFormControl = async (
    tabId: number,
    recipient: ValidatedRecipient,
    ctx: OperationContext,
    options?: InspectFormControlOptions,
  ): Promise<FormControlInspection> => {
    ctx.assertActive();
    const attachmentGeneration = requireAttachmentGen(ctx);
    assertFrameAllowedOrThrow(resolver, tabId, recipient.frameId);
    const objectId = await resolveObjectId(
      ctx.scopedCdp,
      tabId,
      recipient.sessionId,
      recipient.frameId,
      recipient.backendNodeId,
      attachmentGeneration,
      ctx.signal,
      undefined,
      ctx,
    );
    if (!objectId) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Form control is no longer present in the DOM.",
          "not_started",
          true,
        ),
      );
    }
    try {
      const res = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, recipient.sessionId),
        "Runtime.callFunctionOn",
        {
          objectId,
          arguments: [
            {
              value: {
                skipEditableValue: options?.skipEditableValue === true,
                skipValue: options?.skipValue === true,
                skipLabelRedirect: options?.skipLabelRedirect === true,
              },
            },
          ],
          functionDeclaration: `function(opts) {
            const skipEditableValue = Boolean(opts && opts.skipEditableValue);
            const skipValue = Boolean(opts && opts.skipValue);
            const skipLabelRedirect = Boolean(opts && opts.skipLabelRedirect);
            let el = this;
            const selfTag = el && el.tagName ? el.tagName.toLowerCase() : '';
            const shouldSkipLabelRedirect =
              skipLabelRedirect || (skipEditableValue && Boolean(el && el.isContentEditable));
            if (el && !shouldSkipLabelRedirect && selfTag !== 'input' && selfTag !== 'textarea' && selfTag !== 'select') {
              let node = el;
              for (let i = 0; i < 64 && node; i++) {
                if (node.tagName && node.tagName.toLowerCase() === 'label') {
                  const root = node.getRootNode ? node.getRootNode() : document;
                  const byFor =
                    node.htmlFor && root && root.getElementById
                      ? root.getElementById(node.htmlFor)
                      : node.htmlFor
                        ? document.getElementById(node.htmlFor)
                        : null;
                  const ctl = node.control || byFor;
                  if (ctl && ctl.tagName && ctl.tagName.toLowerCase() === 'input') {
                    const ctlType = (ctl.type || '').toLowerCase();
                    if (ctlType === 'checkbox' || ctlType === 'radio') {
                      el = ctl;
                      break;
                    }
                  }
                }
                node = node.parentNode || (node.nodeType === 11 ? node.host : null);
              }
            }
            const tagName = (el.tagName || '').toLowerCase();
            const inputType = tagName === 'input' ? (el.type || 'text').toLowerCase() : '';
            const autocomplete = el.getAttribute ? (el.getAttribute('autocomplete') || '') : '';
            let matchesDisabled = false;
            if (typeof el.matches === 'function') {
              try {
                matchesDisabled = Boolean(el.matches(':disabled'));
              } catch {
                matchesDisabled = false;
              }
            }
            const disabled = Boolean(
              el.disabled ||
              matchesDisabled ||
              (el.getAttribute && el.getAttribute('aria-disabled') === 'true')
            );
            const explicitAriaLabel =
              typeof el.getAttribute === 'function'
                ? String(el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()
                : '';
            const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
            let focusCur = el;
            let isFocused = false;
            for (let i = 0; i <= 64 && focusCur; i++) {
              const root = focusCur.getRootNode ? focusCur.getRootNode() : doc;
              const active = root && 'activeElement' in root ? root.activeElement : null;
              if (active !== focusCur) {
                isFocused = false;
                break;
              }
              if (root === doc) {
                isFocused = true;
                break;
              }
              if (root && root.nodeType === 11 && root.host) {
                focusCur = root.host;
              } else {
                break;
              }
            }
            const readOnly = Boolean(el.readOnly);
            const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null;
            const ceLower = ceAttr !== null ? ceAttr.trim().toLowerCase() : null;
            const contentEditable = Boolean(
              el.isContentEditable ||
              ceLower === '' ||
              ceLower === 'true' ||
              ceLower === 'plaintext-only'
            );
            const multiple = tagName === 'select' ? Boolean(el.multiple) : false;
            const BLOCK_TAGS = {
              p: 1,
              div: 1,
              li: 1,
              blockquote: 1,
              h1: 1,
              h2: 1,
              h3: 1,
              h4: 1,
              h5: 1,
              h6: 1,
              pre: 1,
              tr: 1,
            };
            const isBlockEl = (node) =>
              Boolean(node && node.nodeType === 1 && node.tagName && BLOCK_TAGS[node.tagName.toLowerCase()] === 1);
            const isBrEl = (node) =>
              Boolean(node && node.nodeType === 1 && node.tagName && node.tagName.toLowerCase() === 'br');
            const fallbackEditableText = (node) =>
              typeof node.innerText === 'string'
                ? node.innerText
                : (typeof node.textContent === 'string' ? node.textContent : '');
            const readEditableDom = (root) => {
              const MAX_NODES = 100000;
              const MAX_DEPTH = 256;
              if (!root.childNodes || root.childNodes.length === 0) {
                return { value: fallbackEditableText(root), overflow: false };
              }
              const makeBlockFrame = () => ({
                parts: [],
                inlineBuf: '',
                hasInline: false,
                lastWasBr: false,
              });
              const flushInlineToFrame = (frame) => {
                if (frame.hasInline) {
                  if (frame.lastWasBr && frame.inlineBuf.endsWith('\\n')) {
                    frame.inlineBuf = frame.inlineBuf.slice(0, -1);
                  }
                  frame.parts.push(frame.inlineBuf);
                  frame.inlineBuf = '';
                  frame.hasInline = false;
                  frame.lastWasBr = false;
                }
              };
              const finalizeBlockFrame = (frame) => {
                flushInlineToFrame(frame);
                return frame.parts.join('\\n');
              };
              const rootBlock = makeBlockFrame();
              const blockStack = [rootBlock];
              const workStack = [{ nodes: root.childNodes, index: 0, isBlock: false }];
              let visited = 0;

              while (workStack.length > 0) {
                const top = workStack[workStack.length - 1];
                if (top.index >= top.nodes.length) {
                  workStack.pop();
                  if (top.isBlock) {
                    const finished = blockStack.pop();
                    const text = finalizeBlockFrame(finished);
                    const parentBlock = blockStack[blockStack.length - 1];
                    parentBlock.parts.push(text);
                  }
                  continue;
                }
                const child = top.nodes[top.index++];
                if (!child) continue;
                visited += 1;
                if (visited > MAX_NODES || workStack.length > MAX_DEPTH) {
                  return { value: '', overflow: true };
                }
                const curBlock = blockStack[blockStack.length - 1];
                if (child.nodeType === 3) {
                  const txt = child.nodeValue || '';
                  if (txt.length > 0) {
                    curBlock.inlineBuf += txt;
                    curBlock.hasInline = true;
                    curBlock.lastWasBr = false;
                  }
                } else if (isBrEl(child)) {
                  curBlock.inlineBuf += '\\n';
                  curBlock.hasInline = true;
                  curBlock.lastWasBr = true;
                } else if (isBlockEl(child)) {
                  flushInlineToFrame(curBlock);
                  const childBlock = makeBlockFrame();
                  blockStack.push(childBlock);
                  if (child.childNodes && child.childNodes.length > 0) {
                    workStack.push({ nodes: child.childNodes, index: 0, isBlock: true });
                  } else {
                    const finished = blockStack.pop();
                    curBlock.parts.push(finalizeBlockFrame(finished));
                  }
                } else if (child.nodeType === 1 && child.childNodes && child.childNodes.length > 0) {
                  workStack.push({ nodes: child.childNodes, index: 0, isBlock: false });
                }
              }
              return { value: finalizeBlockFrame(rootBlock), overflow: false };
            };
            const ceRes =
              contentEditable && !skipValue && !skipEditableValue ? readEditableDom(el) : null;
            const value = skipValue
              ? ''
              : tagName === 'input' || tagName === 'textarea' || tagName === 'select'
                ? (typeof el.value === 'string' ? el.value : '')
                : contentEditable
                  ? (ceRes ? ceRes.value : '')
                  : (typeof el.value === 'string' ? el.value : '');
            const out = {
              tagName,
              inputType,
              autocomplete,
              disabled,
              readOnly,
              contentEditable,
              multiple,
              value,
              isFocused,
            };
            if (explicitAriaLabel) {
              out.explicitAriaLabel = explicitAriaLabel;
            }
            if (ceRes && ceRes.overflow) {
              out.editableOverflow = true;
            }
            if (tagName === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
              out.checked = Boolean(el.checked);
            }
            if (tagName === 'select' && !skipValue) {
              out.selectedIndex = typeof el.selectedIndex === 'number' ? el.selectedIndex : -1;
              out.options = Array.from(el.options || []).map((opt, index) => ({
                index,
                value: String(opt.value ?? ''),
                text: String(opt.text !== undefined ? opt.text : (opt.textContent ?? '')),
                disabled: Boolean(opt.disabled),
                groupDisabled: Boolean(opt.parentElement && opt.parentElement.tagName && opt.parentElement.tagName.toLowerCase() === 'optgroup' && opt.parentElement.disabled),
              }));
            }
            return out;
          }`,
          returnByValue: true,
        },
        attachmentGeneration,
        ctx.signal,
      );
      const val = res?.result?.value as
        | (Omit<FormControlInspection, "options"> & {
            options?: SelectOptionInfo[];
            editableOverflow?: boolean;
            autocomplete?: string;
          })
        | undefined;
      if (res?.exceptionDetails || !val || typeof val.tagName !== "string") {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Failed to inspect form control state.",
            "not_started",
            true,
          ),
        );
      }
      if (val.editableOverflow === true) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Editable DOM exceeded inspection traversal limits.",
            "not_started",
            false,
          ),
        );
      }
      const controlAttrs: Record<string, string> = {};
      if (val.inputType) controlAttrs.type = val.inputType;
      if (typeof val.autocomplete === "string" && val.autocomplete.trim() !== "") {
        controlAttrs.autocomplete = val.autocomplete;
      }
      const { autocomplete: _ac, editableOverflow: _ov, ...cleanVal } = val;
      void _ac;
      void _ov;
      return {
        ...cleanVal,
        sensitive: isSensitiveInputAttrs(val.tagName, controlAttrs),
      };
    } finally {
      if (options?.deferRelease) {
        registerDeferredObjectRelease(ctx, tabId, recipient.sessionId, objectId);
      } else {
        await releaseObjectQuietly(
          ctx.scopedCdp,
          tabId,
          recipient.sessionId,
          objectId,
          attachmentGeneration,
          ctx.signal,
          ctx,
        );
      }
    }
  };

  const inspectScrollTarget = async (
    tabId: number,
    documentGeneration: DocumentGeneration,
    target: RefTarget | null | undefined,
    ctx: OperationContext,
  ): Promise<ScrollTargetInspection> => {
    ctx.assertActive();
    const attachmentGeneration = requireAttachmentGen(ctx);
    if (!target) {
      const rootFrame = await resolver.refreshFrameTreeForAction(
        tabId,
        attachmentGeneration,
        ctx.scopedCdp,
        ctx.signal,
      );
      assertFrameAllowedOrThrow(resolver, tabId, rootFrame.frameId);
      const viewport = await resolver.getStrictViewport(tabId, ctx.scopedCdp, ctx.signal);
      const center: CoordinatePoint = {
        x: viewport.viewportWidth / 2,
        y: viewport.viewportHeight / 2,
      };
      // Enforce frame origin policy at viewport center even for untargeted wheel scrolls.
      const centerRecipient = await hitTestRecursive(
        tabId,
        attachmentGeneration,
        documentGeneration,
        center,
        viewport,
        ctx.scopedCdp,
        ctx.signal,
        rootFrame.frameId,
      );
      const contextId = await createIsolatedWorldContext(
        ctx.scopedCdp,
        tabId,
        null,
        rootFrame.frameId,
        attachmentGeneration,
        ctx.signal,
        "agy-scroll",
      );
      const evalRes = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, null),
        "Runtime.evaluate",
        {
          contextId,
          expression: `(() => {
            const el = document.scrollingElement || document.documentElement;
            return {
              scrollLeft: el ? (el.scrollLeft || 0) : 0,
              scrollTop: el ? (el.scrollTop || 0) : 0,
              maxScrollLeft: el ? Math.max(0, el.scrollWidth - el.clientWidth) : 0,
              maxScrollTop: el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0,
            };
          })()`,
          returnByValue: true,
        },
        attachmentGeneration,
        ctx.signal,
      );
      const val = evalRes?.result?.value as
        | { scrollLeft: number; scrollTop: number; maxScrollLeft: number; maxScrollTop: number }
        | undefined;
      if (evalRes?.exceptionDetails || !val) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Failed to inspect document scroll state.",
            "not_started",
            true,
          ),
        );
      }
      return {
        isScrollableElement: false,
        scrollLeft: val.scrollLeft,
        scrollTop: val.scrollTop,
        maxScrollLeft: val.maxScrollLeft,
        maxScrollTop: val.maxScrollTop,
        point: center,
        recipient: centerRecipient,
      };
    }

    const recipient = await resolvePointerTarget(
      tabId,
      documentGeneration,
      target,
      { allowScroll: false },
      ctx,
    );
    const objectId = await resolveObjectId(
      ctx.scopedCdp,
      tabId,
      recipient.sessionId,
      recipient.frameId,
      recipient.backendNodeId,
      attachmentGeneration,
      ctx.signal,
      undefined,
      ctx,
    );
    if (!objectId) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Scroll target element is no longer present in the DOM.",
          "not_started",
          true,
        ),
      );
    }
    try {
      const res = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, recipient.sessionId),
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            const docRoot = document.scrollingElement || document.documentElement;
            let node = this;
            for (let i = 0; i < 64 && node; i++) {
              if (node === docRoot || node === document.documentElement || node === document.body) {
                break;
              }
              if (node.nodeType === 1) {
                const style = window.getComputedStyle(node);
                const overflowY = style ? style.overflowY : '';
                const overflowX = style ? style.overflowX : '';
                const maxScrollLeft = Math.max(0, node.scrollWidth - node.clientWidth);
                const maxScrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
                const scrollable =
                  (maxScrollTop > 0 && (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay')) ||
                  (maxScrollLeft > 0 && (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay'));
                if (scrollable) {
                  return node;
                }
              }
              node = node.parentNode || (node.nodeType === 11 ? node.host : null);
            }
            return null;
          }`,
          returnByValue: false,
        },
        attachmentGeneration,
        ctx.signal,
      );
      const containerObjectId =
        typeof res?.result?.objectId === "string" && res.result.objectId !== ""
          ? res.result.objectId
          : undefined;
      try {
        if (res?.exceptionDetails) {
          throw new PolicyError(
            makeProtocolError(
              "CDP_COMMAND_FAILED",
              "Failed to inspect scroll target metrics.",
              "not_started",
              true,
            ),
          );
        }
        if (containerObjectId) {
          const [desc, metricsRes] = await Promise.all([
            ctx.scopedCdp.sendCommand<CdpDescribeNodeResult>(
              makeTarget(tabId, recipient.sessionId),
              "DOM.describeNode",
              { objectId: containerObjectId, depth: 0 },
              attachmentGeneration,
              ctx.signal,
            ),
            ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
              makeTarget(tabId, recipient.sessionId),
              "Runtime.callFunctionOn",
              {
                objectId: containerObjectId,
                functionDeclaration: `function() {
                  return {
                    scrollLeft: this.scrollLeft || 0,
                    scrollTop: this.scrollTop || 0,
                    maxScrollLeft: Math.max(0, this.scrollWidth - this.clientWidth),
                    maxScrollTop: Math.max(0, this.scrollHeight - this.clientHeight),
                  };
                }`,
                returnByValue: true,
              },
              attachmentGeneration,
              ctx.signal,
            ),
          ]);
          const val = metricsRes?.result?.value as
            | { scrollLeft: number; scrollTop: number; maxScrollLeft: number; maxScrollTop: number }
            | undefined;
          if (metricsRes?.exceptionDetails || !val) {
            throw new PolicyError(
              makeProtocolError(
                "CDP_COMMAND_FAILED",
                "Failed to read scrollable container metrics.",
                "not_started",
                true,
              ),
            );
          }
          const containerBackendNodeId =
            typeof desc?.node?.backendNodeId === "number" ? desc.node.backendNodeId : undefined;
          return {
            isScrollableElement: true,
            ...(containerBackendNodeId !== undefined ? { containerBackendNodeId } : {}),
            ...val,
            point: recipient.point ?? { x: 0, y: 0 },
            recipient,
          };
        }
      } finally {
        if (containerObjectId) {
          await releaseObjectQuietly(
            ctx.scopedCdp,
            tabId,
            recipient.sessionId,
            containerObjectId,
            attachmentGeneration,
            ctx.signal,
            ctx,
          );
        }
      }
      const fallbackRes = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, recipient.sessionId),
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            const el = this;
            return {
              scrollLeft: el ? (el.scrollLeft || 0) : 0,
              scrollTop: el ? (el.scrollTop || 0) : 0,
              maxScrollLeft: el ? Math.max(0, el.scrollWidth - el.clientWidth) : 0,
              maxScrollTop: el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0,
            };
          }`,
          returnByValue: true,
        },
        attachmentGeneration,
        ctx.signal,
      );
      const val = fallbackRes?.result?.value as
        | { scrollLeft: number; scrollTop: number; maxScrollLeft: number; maxScrollTop: number }
        | undefined;
      if (fallbackRes?.exceptionDetails || !val) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Failed to inspect scroll target metrics.",
            "not_started",
            true,
          ),
        );
      }
      return {
        isScrollableElement: false,
        ...val,
        point: recipient.point ?? { x: 0, y: 0 },
        recipient,
      };
    } finally {
      await releaseObjectQuietly(
        ctx.scopedCdp,
        tabId,
        recipient.sessionId,
        objectId,
        attachmentGeneration,
        ctx.signal,
        ctx,
      );
    }
  };

  const readContainerScroll = async (
    tabId: number,
    recipient: ValidatedRecipient,
    containerBackendNodeId: number,
    ctx: OperationContext,
  ): Promise<{
    scrollLeft: number;
    scrollTop: number;
    maxScrollLeft: number;
    maxScrollTop: number;
  }> => {
    ctx.assertActive();
    const attachmentGeneration = requireAttachmentGen(ctx);
    assertFrameAllowedOrThrow(resolver, tabId, recipient.frameId);
    const objectId = await resolveObjectId(
      ctx.scopedCdp,
      tabId,
      recipient.sessionId,
      recipient.frameId,
      containerBackendNodeId,
      attachmentGeneration,
      ctx.signal,
      undefined,
      ctx,
    );
    if (!objectId) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Scrollable container is no longer present in the DOM.",
          "not_started",
          true,
        ),
      );
    }
    try {
      const res = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, recipient.sessionId),
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function() {
            return {
              scrollLeft: this.scrollLeft || 0,
              scrollTop: this.scrollTop || 0,
              maxScrollLeft: Math.max(0, this.scrollWidth - this.clientWidth),
              maxScrollTop: Math.max(0, this.scrollHeight - this.clientHeight),
            };
          }`,
          returnByValue: true,
        },
        attachmentGeneration,
        ctx.signal,
      );
      const val = res?.result?.value as
        | { scrollLeft: number; scrollTop: number; maxScrollLeft: number; maxScrollTop: number }
        | undefined;
      if (res?.exceptionDetails || !val) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Failed to read scrollable container offsets.",
            "not_started",
            true,
          ),
        );
      }
      return val;
    } finally {
      await releaseObjectQuietly(
        ctx.scopedCdp,
        tabId,
        recipient.sessionId,
        objectId,
        attachmentGeneration,
        ctx.signal,
        ctx,
      );
    }
  };

  const verifyFullSelectionOwned = async (
    tabId: number,
    recipient: ValidatedRecipient,
    ctx: OperationContext,
    options?: VerifySelectionOptions,
  ): Promise<boolean> => {
    ctx.assertActive();
    const attachmentGeneration = requireAttachmentGen(ctx);
    assertFrameAllowedOrThrow(resolver, tabId, recipient.frameId);
    const objectId = await resolveObjectId(
      ctx.scopedCdp,
      tabId,
      recipient.sessionId,
      recipient.frameId,
      recipient.backendNodeId,
      attachmentGeneration,
      ctx.signal,
      undefined,
      ctx,
    );
    if (!objectId) {
      return false;
    }
    try {
      const res = await ctx.scopedCdp.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, recipient.sessionId),
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function(expectedLabel, denySensitive) {
            const el = this;
            if (!el) return false;
            // Walk up open ShadowRoot boundaries to verify focus ownership.
            const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
            let cur = el;
            let ownsFocus = false;
            for (let i = 0; i <= 64 && cur; i++) {
              const root = cur.getRootNode ? cur.getRootNode() : doc;
              const active = root && 'activeElement' in root ? root.activeElement : null;
              if (active !== cur) {
                ownsFocus = false;
                break;
              }
              if (root === doc) {
                ownsFocus = true;
                break;
              }
              if (root && root.nodeType === 11 && root.host) {
                cur = root.host;
              } else {
                break;
              }
            }
            if (!ownsFocus) return false;
            const tag = (el.tagName || '').toLowerCase();
            if (denySensitive) {
              const ac =
                typeof el.getAttribute === 'function'
                  ? String(el.getAttribute('autocomplete') || '').toLowerCase().trim()
                  : '';
              let sensAc = false;
              if (ac) {
                const tokens = ac.split(/\\s+/);
                for (let k = 0; k < tokens.length; k++) {
                  const tok = tokens[k];
                  if (
                    tok === 'current-password' ||
                    tok === 'new-password' ||
                    tok === 'one-time-code' ||
                    tok.startsWith('cc-')
                  ) {
                    sensAc = true;
                    break;
                  }
                }
              }
              const isSens =
                (tag === 'input' && (String(el.type || '').toLowerCase() === 'password' || sensAc)) ||
                ((tag === 'textarea' || tag === 'select') && sensAc);
              if (isSens) return 'became_sensitive';
            }
            if (expectedLabel) {
              const rawAria =
                typeof el.getAttribute === 'function'
                  ? String(el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()
                  : '';
              const curAria = rawAria.length > 0 ? rawAria : undefined;
              if (typeof expectedLabel.initial === 'string') {
                if (curAria !== expectedLabel.initial) return 'label_changed';
              } else if (curAria !== undefined) {
                if (
                  typeof expectedLabel.approvedLabel === 'string' &&
                  (curAria.length > 128 || curAria !== expectedLabel.approvedLabel)
                ) {
                  return 'label_changed';
                }
              }
            }
            if (tag === 'input' || tag === 'textarea') {
              if (typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
                const len = typeof el.value === 'string' ? el.value.length : 0;
                return el.selectionStart === 0 && el.selectionEnd === len;
              }
              // Non-selectionStart inputs (email, number, date, time, etc.):
              // focus is owned by this control; reject only if a selection lies outside it.
              const sel = window.getSelection ? window.getSelection() : null;
              if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
                const range = sel.getRangeAt(0);
                if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
                  return false;
                }
              }
              return true;
            }
            const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null;
            const ceLower = ceAttr !== null ? ceAttr.trim().toLowerCase() : null;
            const editable =
              el.isContentEditable ||
              ceLower === '' ||
              ceLower === 'true' ||
              ceLower === 'plaintext-only';
            if (editable) {
              const sel = window.getSelection();
              if (!sel || sel.rangeCount === 0) return false;
              const range = sel.getRangeAt(0);
              if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
                return false;
              }
              const rawText = el.textContent || '';
              if (rawText.length === 0) return true;
              const beforeRange = document.createRange();
              beforeRange.setStart(el, 0);
              beforeRange.setEnd(range.startContainer, range.startOffset);
              const afterRange = document.createRange();
              afterRange.setStart(range.endContainer, range.endOffset);
              afterRange.setEnd(el, el.childNodes.length);
              const ws = (window.getComputedStyle(el)?.whiteSpace || '').toLowerCase();
              const preserveWs = ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces';
              if (preserveWs || rawText.trim().length === 0) {
                return (
                  (preserveWs ? !range.collapsed : true) &&
                  beforeRange.toString().length === 0 &&
                  afterRange.toString().length === 0
                );
              }
              return (
                !range.collapsed &&
                beforeRange.toString().trim().length === 0 &&
                afterRange.toString().trim().length === 0
              );
            }
            return false;
          }`,
          arguments: [
            { value: options?.expectedExplicitAriaLabel ?? null },
            { value: options?.allowedSensitive === false },
          ],
          returnByValue: true,
        },
        attachmentGeneration,
        ctx.signal,
      );
      if (!res?.exceptionDetails && res?.result?.value === "became_sensitive") {
        throw new PolicyError(
          makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            "Target became an unapproved sensitive control before clearing selection.",
            "unknown",
            false,
          ),
        );
      }
      if (!res?.exceptionDetails && res?.result?.value === "label_changed") {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target explicit aria-label changed before clearing selection.",
            "unknown",
            false,
          ),
        );
      }
      return !res?.exceptionDetails && res?.result?.value === true;
    } finally {
      registerDeferredObjectRelease(ctx, tabId, recipient.sessionId, objectId);
    }
  };

  /**
   * Side-effect-free target inspection for M4 pre-approval binding.
   *
   * ZERO scroll, ZERO geometry/viewport check (for `@eN` refs), ZERO focus,
   * and ZERO click. For `<label>` elements, resolves and binds the actual
   * associated form control read-only.
   */
  const inspectTargetForApproval = async (
    tabId: number,
    target: RefTarget,
    frameHint?: string | null,
    cdp?: CdpPort,
    signal?: AbortSignal,
    cleanupHost?: ObjectCleanupHost,
  ): ReturnType<NonNullable<ActionTargetPort["inspectTargetForApproval"]>> => {
    const port = cdp ?? targetOptions.cdp;
    if (!port) {
      throw new PolicyError(
        makeProtocolError(
          "INTERNAL_ERROR",
          "CDP port is required for inspectTargetForApproval.",
          "not_started",
          false,
        ),
      );
    }
    const effectiveSignal = signal ?? new AbortController().signal;
    if (effectiveSignal.aborted) {
      throw new PolicyError(
        makeProtocolError("CANCELLED", "Operation aborted.", "not_started", false),
      );
    }

    const attachmentGeneration =
      port.getAttachmentGeneration(tabId) ??
      (await resolver.ensureTabPrepared(tabId, effectiveSignal, { cdp: port }));

    if (target.type === "coords") {
      const rootFrame = await resolver.refreshFrameTreeForAction(
        tabId,
        attachmentGeneration,
        port,
        effectiveSignal,
      );
      assertFrameAllowedOrThrow(resolver, tabId, rootFrame.frameId);
      const viewport = await resolver.getStrictViewport(tabId, port, effectiveSignal);
      const recipient = await hitTestRecursive(
        tabId,
        attachmentGeneration,
        target.expectedDocumentGeneration,
        { x: target.x, y: target.y },
        viewport,
        port,
        effectiveSignal,
        rootFrame.frameId,
      );
      if (
        frameHint !== undefined &&
        frameHint !== null &&
        frameHint !== "" &&
        recipient.frameId !== frameHint
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Coordinate target frame "${recipient.frameId}" does not match frame hint "${frameHint}".`,
            "not_started",
            false,
          ),
        );
      }
      let boundBackendNodeId = recipient.backendNodeId;
      let nodeName = recipient.tagName ?? "";
      let attrMap: Record<string, string> = {};
      let sensitive = recipient.sensitive === true;
      let associatedControlAbsent = false;
      const enclosingLabel = await findNearestEnclosingLabel(
        port,
        tabId,
        recipient.sessionId,
        recipient.frameId,
        recipient.backendNodeId,
        recipient.tagName,
        attachmentGeneration,
        effectiveSignal,
        cleanupHost,
      );
      if (enclosingLabel.status === "error") {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target enclosing label could not be inspected.",
            "not_started",
            true,
          ),
        );
      }
      if (enclosingLabel.status === "found") {
        let ctrl: LabelControlLookupResult;
        try {
          ctrl = await resolveLabelAssociatedControl(
            port,
            tabId,
            recipient.sessionId,
            recipient.frameId,
            enclosingLabel.labelBackendNodeId,
            attachmentGeneration,
            effectiveSignal,
            cleanupHost,
          );
        } catch (err) {
          if (isAbortError(err) || effectiveSignal.aborted) throw err;
          throw new PolicyError(
            makeProtocolError(
              "STALE_ELEMENT_REF",
              "Target label associated control could not be inspected.",
              "not_started",
              true,
            ),
          );
        }
        if (ctrl.status === "error") {
          throw new PolicyError(
            makeProtocolError(
              "STALE_ELEMENT_REF",
              "Target label associated control could not be inspected.",
              "not_started",
              true,
            ),
          );
        }
        if (ctrl.status === "found") {
          boundBackendNodeId = ctrl.controlBackendNodeId;
          nodeName = ctrl.nodeName || nodeName;
          attrMap = ctrl.attrMap;
          sensitive = sensitive || isSensitiveInputAttrs(nodeName, attrMap);
        } else {
          associatedControlAbsent = true;
        }
      } else {
        try {
          const desc = await port.sendCommand<CdpDescribeNodeResult>(
            makeTarget(tabId, recipient.sessionId),
            "DOM.describeNode",
            { backendNodeId: recipient.backendNodeId, depth: 0 },
            attachmentGeneration,
            effectiveSignal,
          );
          if (typeof desc?.node?.nodeName === "string" && desc.node.nodeName !== "") {
            nodeName = desc.node.nodeName;
          }
          attrMap = attrsArrayToMap(desc?.node?.attributes);
          sensitive = sensitive || isSensitiveInputAttrs(nodeName, attrMap);
        } catch (err) {
          if (isAbortError(err) || effectiveSignal.aborted) throw err;
        }
      }
      const label = await readApprovalLabel(
        port,
        tabId,
        recipient.sessionId,
        recipient.frameId,
        boundBackendNodeId,
        nodeName,
        attrMap,
        attachmentGeneration,
        effectiveSignal,
        cleanupHost,
      );
      return {
        frameId: recipient.frameId,
        sessionId: recipient.sessionId,
        sessionIncarnation: recipient.sessionIncarnation,
        childDocRevision: recipient.childDocRevision,
        backendNodeId: boundBackendNodeId,
        ancestorFrameDeps: recipient.ancestorFrameDeps,
        sensitive,
        ...(label !== undefined ? { label } : {}),
        ...(associatedControlAbsent ? { associatedControlAbsent: true } : {}),
        origin: recipient.origin,
      };
    }

    // @eN ref path: strictly side-effect-free (NO scroll, NO getBoxModel, NO viewport check, NO focus, NO click).
    const docGen =
      target.expectedDocumentGeneration ??
      targetOptions.getDocumentGeneration?.(tabId) ??
      "0";
    const pinned = resolver.pinRefIdentity(
      tabId,
      docGen,
      target.ref,
      target.expectedAttachmentGeneration,
    );
    const effectiveFrameHint =
      frameHint !== undefined && frameHint !== null && frameHint !== ""
        ? frameHint
        : target.frameId ?? undefined;
    if (effectiveFrameHint && effectiveFrameHint !== pinned.frameId) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Element ref "${target.ref}" does not belong to frame "${effectiveFrameHint}".`,
          "not_started",
          false,
        ),
      );
    }
    assertFrameAllowedOrThrow(resolver, tabId, pinned.frameId);
    assertAncestorDepsMatch(resolver, tabId, pinned.ancestorFrameDeps);

    let boundBackendNodeId = pinned.backendNodeId;
    const desc = await port.sendCommand<CdpDescribeNodeResult>(
      makeTarget(tabId, pinned.sessionId),
      "DOM.describeNode",
      { backendNodeId: pinned.backendNodeId, depth: 0 },
      attachmentGeneration,
      effectiveSignal,
    );
    let nodeName = typeof desc?.node?.nodeName === "string" ? desc.node.nodeName : "";
    let attrMap = attrsArrayToMap(desc?.node?.attributes);
    let associatedControlAbsent = false;

    // If the ref points at a <label>, follow it read-only to its associated control
    // so approval binds the real input (and detects password/sensitive controls!).
    if (nodeName.toUpperCase() === "LABEL") {
      let ctrl: LabelControlLookupResult;
      try {
        ctrl = await resolveLabelAssociatedControl(
          port,
          tabId,
          pinned.sessionId,
          pinned.frameId,
          pinned.backendNodeId,
          attachmentGeneration,
          effectiveSignal,
          cleanupHost,
        );
      } catch (err) {
        if (isAbortError(err) || effectiveSignal.aborted) throw err;
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target label associated control could not be inspected.",
            "not_started",
            true,
          ),
        );
      }
      if (ctrl.status === "error") {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Target label associated control could not be inspected.",
            "not_started",
            true,
          ),
        );
      }
      if (ctrl.status === "found") {
        boundBackendNodeId = ctrl.controlBackendNodeId;
        nodeName = ctrl.nodeName || nodeName;
        attrMap = ctrl.attrMap;
      } else {
        associatedControlAbsent = true;
      }
    }

    const label = await readApprovalLabel(
      port,
      tabId,
      pinned.sessionId,
      pinned.frameId,
      boundBackendNodeId,
      nodeName,
      attrMap,
      attachmentGeneration,
      effectiveSignal,
      cleanupHost,
    );
    return {
      frameId: pinned.frameId,
      sessionId: pinned.sessionId,
      sessionIncarnation: pinned.sessionIncarnation,
      childDocRevision: pinned.childDocRevision,
      backendNodeId: boundBackendNodeId,
      ancestorFrameDeps: pinned.ancestorFrameDeps,
      sensitive: isSensitiveInputAttrs(nodeName, attrMap),
      ...(label !== undefined ? { label } : {}),
      ...(associatedControlAbsent ? { associatedControlAbsent: true } : {}),
      origin: pinned.origin,
    };
  };

  return {
    resolvePointerTarget,
    revalidatePointerTarget,
    resolveFocusedRecipient,
    inspectRefState,
    getFocusedRef,
    inspectFormControl,
    inspectScrollTarget,
    readContainerScroll,
    verifyFullSelectionOwned,
    inspectTargetForApproval,
  };
}
