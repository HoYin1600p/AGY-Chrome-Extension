/**
 * Shared types, constants, geometry math, error predicates, and small value
 * helpers for action target resolution and inspection.
 */

import type {
  AttachmentGeneration,
  DocumentGeneration,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  OperationContext,
  RecipientAncestorDep,
} from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import type { BoundingBox, OverlaySuppressor } from "./target-resolver.js";

export interface CreateActionTargetOptions {
  readonly overlaySuppressor?: OverlaySuppressor;
  readonly getDocumentGeneration?: (tabId: number) => DocumentGeneration | undefined;
  readonly cdp?: CdpPort;
}

export const MAX_HIT_TEST_DEPTH = 16;
export const MAX_FOCUS_DEPTH = 16;
export const GEOMETRY_SETTLE_BUDGET_MS = 150;
export const GEOMETRY_SETTLE_MAX_ITERATIONS = 16;
export const GEOMETRY_TOLERANCE_PX = 2;
export const TRANSIENT_VISIBILITY_RETRY_BUDGET_MS = 500;
export const TRANSIENT_VISIBILITY_POLL_MS = 35;
export const TRANSIENT_VISIBILITY_MAX_RETRIES = 14;

export interface CdpBoxModelResult {
  model?: {
    content?: number[];
    border?: number[];
  };
}

export interface CdpDescribeNodeResult {
  node?: {
    nodeId?: number;
    backendNodeId?: number;
    nodeName?: string;
    frameId?: string;
    attributes?: string[];
  };
}

export interface CdpRuntimeEvalResult {
  result?: {
    type?: string;
    subtype?: string;
    value?: unknown;
    objectId?: string;
  };
  exceptionDetails?: unknown;
}

export interface CdpLayoutMetricsResult {
  cssLayoutViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  layoutViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  cssVisualViewport?: {
    pageX?: number;
    pageY?: number;
    clientWidth?: number;
    clientHeight?: number;
    scale?: number;
  };
  visualViewport?: {
    pageX?: number;
    pageY?: number;
    clientWidth?: number;
    clientHeight?: number;
    scale?: number;
  };
}

export interface CdpNodeForLocationResult {
  backendNodeId?: number;
  frameId?: string;
  nodeId?: number;
}

export interface CapturedFrameState {
  frameId: string;
  sessionId: string | null;
  sessionIncarnation: number | null;
  origin: string;
  childDocRevision: number;
  ancestorFrameDeps: ReadonlyArray<RecipientAncestorDep>;
}

export type ResolveObjectResult =
  | { readonly ok: true; readonly objectId: string }
  | { readonly ok: false; readonly reason: "not_found" | "session_inaccessible" };

export type ObjectCleanupHost = Pick<
  OperationContext,
  "registerCleanup" | "unregisterCleanup"
>;

export type LabelControlLookupResult =
  | {
      readonly status: "found";
      readonly controlBackendNodeId: number;
      readonly nodeName: string;
      readonly attrMap: Record<string, string>;
    }
  | { readonly status: "none" }
  | { readonly status: "error" };

export type EnclosingLabelLookupResult =
  | { readonly status: "found"; readonly labelBackendNodeId: number }
  | { readonly status: "none" }
  | { readonly status: "error" };

export type TargetCorrespondenceResult = {
  matched: boolean;
  targetIsLabel: boolean;
  matchedViaCoveringLabel?: boolean;
  matchedLabelBackendNodeId?: number;
  matchedActionableOwnerBackendNodeId?: number;
  labelActivationBlocked?: boolean;
  readonly indeterminate?: boolean;
};

export interface ScrollOffsets {
  scrollLeft: number;
  scrollTop: number;
  maxScrollLeft: number;
  maxScrollTop: number;
}

export function makeTarget(
  tabId: number,
  sessionId: string | null,
): chrome.debugger.DebuggerSession {
  return sessionId ? { tabId, sessionId } : { tabId };
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function rethrowIfAborted(err: unknown, signal: AbortSignal): void {
  if (isAbortError(err) || signal.aborted) {
    throw err;
  }
}

export function quadToBoundingBox(quad: ReadonlyArray<number>): BoundingBox | null {
  if (quad.length < 8) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < 8; i += 2) {
    const x = quad.at(i);
    const y = quad.at(i + 1);
    if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
      return null;
    }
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

export function pointInConvexQuad(
  px: number,
  py: number,
  quad: ReadonlyArray<number>,
): boolean {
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
export function invertQuadPoint(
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

export function boxesClose(
  a: BoundingBox,
  b: BoundingBox,
  tolerance = GEOMETRY_TOLERANCE_PX,
): boolean {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

export function attrsArrayToMap(
  attributes: ReadonlyArray<string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!attributes) return out;
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    const key = attributes.at(i);
    const value = attributes.at(i + 1);
    if (typeof key === "string" && typeof value === "string") {
      Object.defineProperty(out, key.toLowerCase(), {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

export function isContentEditableAttrValue(value: string | undefined): boolean {
  if (value === undefined) return false;
  const lower = value.trim().toLowerCase();
  return lower === "" || lower === "true" || lower === "plaintext-only";
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "image",
  "file",
  "range",
  "color",
  "hidden",
]);

export function isEditableTag(
  tagName: string,
  inputType: string,
  contentEditableAttr: string | undefined,
): boolean {
  const lower = tagName.toLowerCase();
  if (lower === "textarea") return true;
  if (lower === "input") {
    return !NON_TEXT_INPUT_TYPES.has(inputType.toLowerCase());
  }
  return isContentEditableAttrValue(contentEditableAttr);
}

export function isMissingNodeError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("no node with given id") ||
    msg.includes("could not find node") ||
    msg.includes("does not belong to the document") ||
    msg.includes("node is detached")
  );
}

export function isBoxModelUnavailableError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("could not compute box model") ||
    msg.includes("no box model") ||
    msg.includes("node does not have a layout object") ||
    msg.includes("could not compute content quads")
  );
}

export function isScrollUnavailableError(err: unknown): boolean {
  if (isBoxModelUnavailableError(err)) return true;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("node does not have a layout object") ||
    msg.includes("not an element")
  );
}

export function requireAttachmentGen(ctx: OperationContext): AttachmentGeneration {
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

export function toPositiveFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

export function toFiniteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function extractObjectId(res: CdpRuntimeEvalResult | undefined): string | undefined {
  const objectId = res?.result?.objectId;
  return typeof objectId === "string" && objectId !== "" ? objectId : undefined;
}

export function isNullEvalResult(res: CdpRuntimeEvalResult): boolean {
  return (
    res.result?.value === null ||
    (res.result as { subtype?: unknown } | undefined)?.subtype === "null"
  );
}
