import type {
  AttachmentGeneration,
  DocumentGeneration,
  ElementRef,
  ErrorCode,
  ReadTextOutput,
  RefTarget,
  SnapshotOutput,
  SnapshotRefMeta,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString, truncateMetadata } from "../shared/metadata.js";
import type { CdpEventPayload, CdpPort, StorageSessionLike } from "./debugger-transport.js";
import {
  type MinPolicy,
  type OwnershipToken,
  PolicyError,
  makeProtocolError,
} from "./min-policy.js";
import {
  type AuthFrameEventRecord,
  type AuthNavEventRecord,
  type ChildProbeEvidence,
  type DegradedFrameRecord,
  type FrameEntry,
  type StagedFrameEntry,
  applyDegradedFlagsToStagedFrames,
  computeFrameCommitDiff,
  hasChildProbeContradiction,
  isHarmlessProvisionalConfirmation,
  isStagedEquivalentToLive,
  matchesConfirmedIdentity,
  normalizeChildProbeEvidence,
  reconcileLiveSession,
  reconcileStagedFrames,
  recordDegradedFrame,
  resolveNavAuthority,
  selectPreliminaryOopifUrl,
  stampConfirmedIdentity,
  stripUrlFragment,
  validateChildSubtreeIds,
  writeStagedFrame,
} from "./frame-reconciler.js";
import type {
  ActionTargetResolverPort,
  PhysicalAttachmentId,
  PinnedRefIdentity,
  RecipientAncestorDep,
  StrictViewportMetrics,
  TextPredicateResult,
} from "./m3-ports.js";
import type { RedactorPort } from "./m4-ports.js";
import {
  createUntrustedBoundary,
  normalizeContentOrigin,
  utf8ByteLength,
  wrapUntrustedContent,
} from "./provenance.js";
import {
  SENSITIVE_AUTOCOMPLETE_EXACT,
  hasSensitiveAutocomplete,
  isSensitiveInputAttrs,
} from "./sensitive-input.js";
import {
  buildPageReadTextExpression,
  buildReadNodeTextFunction,
  buildTextWaitExpression,
} from "./dom-text-scripts.js";
import { shouldSuppressCoveredStaticText } from "./snapshot-ax-covered.js";
import {
  type AxPruneNodeLike,
  LAYOUT_TABLE_ROLES,
  MODAL_ROLES,
  NAMED_STATUS_LANDMARK_ROLES,
  STATUS_PRIORITY_MAX_BYTES,
  STATUS_PRIORITY_MAX_NODES,
  STATUS_PRIORITY_MAX_TEXT_LINES,
  capTextPreservingMasks,
  createModalContextBudget,
  isDecorativeBulletSubtree,
  isStatusLandmark,
  shouldPruneRedundantTextSubtree,
} from "./snapshot-ax-prune.js";
import {
  classifyFallbackPriority,
  computeLineExtraBytes,
  doubleEscapedInnerBytes,
  planFallbackEmission,
  shouldFlattenLayoutTableNode,
} from "./snapshot-fallback.js";
import {
  MAX_SHADOW_BOX_PROBES,
  MAX_SHADOW_PROBE_MS,
  VISIBILITY_PROBE_FUNCTION,
  type SessionShadowCache,
  type ShadowProbeResult,
  type SlotOwnershipMap,
  buildShadowCoverageSets,
  buildShadowScopeInfo,
  buildShadowSlotOwnershipMap,
  canRecoverShadowBackendId,
  createSessionShadowCache,
  extractAriaLabelledByText,
  extractCdpNodeText,
  findIconButtonHostTarget,
  firstNonEmptyTrimmed,
  hasOwnButtonLabel,
  isActiveModalDomElement,
  isClosedDialogElement,
  isCustomButtonHostWithInnerButton,
  orderShadowCandidates,
  parseShadowProbeResult,
  referencesExcludedLabelId,
  resolveInheritedHostButtonLabel,
  shouldEmitNonRefShadowRole,
} from "./snapshot-open-shadow.js";

export type { FrameEntry } from "./frame-reconciler.js";
export {
  SENSITIVE_AUTOCOMPLETE_EXACT,
  buildTextWaitExpression,
  hasSensitiveAutocomplete,
  isSensitiveInputAttrs,
};

export interface OverlaySuppressor {
  acquire(
    tabId: number,
    options?: { hidePixels?: boolean; maxMs?: number },
  ): Promise<() => void>;
}

export const DEFAULT_SNAPSHOT_MAX_NODES = 500;
export const MAX_SNAPSHOT_NODES_CAP = 2000;
export const DEFAULT_READ_TEXT_MAX_BYTES = 65_536;
export const MAX_READ_TEXT_BYTES = 1_048_576;
export const MAX_SNAPSHOT_CONTENT_BYTES = 7_500_000;
export const REF_COUNTERS_STORAGE_KEY = "agy_m2_ref_counters_v1";
const BOX_REFRESH_CONCURRENCY = 8;
const REDACTED_VALUE = "[REDACTED]";
const MAX_WAIT_SNIPPET_BYTES = 512;

function truncateUtf8PreservingMasks(
  input: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (utf8ByteLength(input) <= maxBytes) {
    return { text: input, truncated: false };
  }
  const budget = Math.max(0, maxBytes);
  let bytes = 0;
  let cut = 0;
  while (cut < input.length) {
    const code = input.codePointAt(cut)!;
    const charLen = code > 0xffff ? 2 : 1;
    const charBytes =
      code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes + charBytes > budget) {
      break;
    }
    bytes += charBytes;
    cut += charLen;
  }
  let maskIdx = input.indexOf(REDACTED_VALUE);
  while (maskIdx !== -1 && maskIdx < cut) {
    if (cut < maskIdx + REDACTED_VALUE.length) {
      cut = maskIdx;
      break;
    }
    maskIdx = input.indexOf(REDACTED_VALUE, maskIdx + REDACTED_VALUE.length);
  }
  return { text: input.slice(0, cut), truncated: true };
}

const INPUT_LIKE_ROLES = new Set<string>([
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
  "listbox",
]);

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface AncestorFrameDependency {
  frameId: string;
  parentFrameId: string | null;
  sessionId: string | null;
  sessionIncarnation: number | null;
  childDocRev: number;
}

interface GeometryDependency {
  sessionId: string;
  sessionIncarnation: number | null;
  frameId: string;
  locatorParentFrameId?: string;
  locatorSessionId?: string | null;
  locatorSessionIncarnation?: number | null;
  ancestorFrames: ReadonlyArray<AncestorFrameDependency>;
}

export interface ElementRefEntry {
  ref: string;
  role: string;
  name: string;
  frameId: string;
  sessionId: string | null;
  sessionIncarnation: number | null;
  origin: string;
  backendNodeId: number | null;
  nodeId: number | null;
  documentGeneration: DocumentGeneration;
  attachmentGeneration: AttachmentGeneration;
  boundingBox?: BoundingBox;
  geometryDeps?: ReadonlyArray<GeometryDependency>;
  ancestorFrameDeps?: ReadonlyArray<AncestorFrameDependency>;
}

export interface SnapshotCaptureOptions {
  includeHidden?: boolean | null;
  maxDepth?: number | null;
  maxNodes?: number | null;
  frameId?: string | null;
  interactiveOnly?: boolean | null;
  reuseCachedIfPresent?: boolean | null;
  compact?: boolean | null;
  maxSerializedContentBytes?: number | null;
  doubleEscapeBudget?: boolean;
  maxStaticTextChars?: number | null;
  maxValueChars?: number | null;
  maxLabelChars?: number | null;
  inlineFallbackInteractive?: boolean;
  deferPublish?: boolean;
}

export interface ReadTextOptions {
  target?: RefTarget | null;
  maxBytes?: number | null;
  frameId?: string | null;
}

export interface LayoutMetrics {
  devicePixelRatio: number;
  viewportWidth: number;
  viewportHeight: number;
}

export interface TargetResolverOptions {
  debuggerTransport: CdpPort;
  policy: MinPolicy;
  randomHex?: (bytes?: number) => string;
  storage?: StorageSessionLike;
  externalTopFrameNavigation?: boolean;
  getPolicyRevision?: () => number;
  overlaySuppressor?: OverlaySuppressor;
  redactor?: Pick<RedactorPort, "redactUrl" | "redactText" | "redactUntrusted"> &
    Partial<Pick<RedactorPort, "redactTextWithSpan">>;
}

interface PersistedRefCounter {
  attachmentGeneration: AttachmentGeneration;
  nextRefNum: number;
}

interface CdpFrame {
  id: string;
  parentId?: string;
  loaderId?: string;
  url?: string;
  urlFragment?: string;
  securityOrigin?: string;
}

interface CdpFrameTree {
  frame: CdpFrame;
  childFrames?: CdpFrameTree[];
}

interface CdpGetFrameTreeResult {
  frameTree?: CdpFrameTree;
}

interface CdpDomNode {
  nodeId: number;
  backendNodeId?: number;
  nodeType?: number;
  nodeName?: string;
  nodeValue?: string;
  frameId?: string;
  attributes?: string[];
  children?: CdpDomNode[];
  shadowRoots?: CdpDomNode[];
  shadowRootType?: string;
  contentDocument?: CdpDomNode;
}

interface CdpGetDocumentResult {
  root?: CdpDomNode;
}

interface CdpAxValue {
  type?: string;
  value?: unknown;
}

interface CdpAxProperty {
  name: string;
  value?: CdpAxValue;
}

interface CdpAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAxValue;
  name?: CdpAxValue;
  description?: CdpAxValue;
  value?: CdpAxValue;
  properties?: CdpAxProperty[];
  ignoredReasons?: CdpAxProperty[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
  frameId?: string;
}

interface CdpGetFullAxTreeResult {
  nodes?: CdpAxNode[];
}

interface CdpBoxModelResult {
  model?: {
    content?: number[];
    border?: number[];
    width?: number;
    height?: number;
  };
}

interface CdpLayoutMetricsResult {
  cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
  layoutViewport?: { clientWidth?: number; clientHeight?: number };
  visualViewport?: {
    scale?: number;
    pageX?: number;
    pageY?: number;
    clientWidth?: number;
    clientHeight?: number;
  };
  cssVisualViewport?: {
    scale?: number;
    pageX?: number;
    pageY?: number;
    clientWidth?: number;
    clientHeight?: number;
  };
  contentSize?: { width?: number; height?: number };
}

interface CdpRuntimeEvalResult {
  result?: {
    type?: string;
    value?: unknown;
    objectId?: string;
  };
  exceptionDetails?: unknown;
}

interface CdpTargetInfo {
  targetId?: string;
  type?: string;
  url?: string;
}

interface CdpTargetAttachedParams {
  sessionId?: string;
  targetInfo?: CdpTargetInfo;
}

interface CdpTargetDetachedParams {
  sessionId?: string;
  targetId?: string;
}

interface CdpFrameNavigatedParams {
  frame?: CdpFrame;
}

interface IndexedDomNode {
  nodeId: number;
  backendNodeId: number | null;
  nodeName: string;
  frameId: string;
  attributes: Record<string, string>;
  inOpenShadowRoot: boolean;
  inHiddenSubtree: boolean;
  inOverlay?: boolean;
  inModalSubtree?: boolean;
  inStatusSubtree?: boolean;
  hostLabel?: string;
  depth: number;
  node: CdpDomNode;
  scopeNodesById?: ReadonlyMap<string, CdpDomNode>;
  excludedLabelIds?: ReadonlySet<string>;
  hostLightChildren?: ReadonlyArray<CdpDomNode>;
  slotOwnershipMap?: SlotOwnershipMap;
}

interface SessionRecord {
  sessionId: string;
  targetId: string;
  sessionRootFrameId: string;
  incarnation: number;
  eventRevision: number;
  publicationRevision: number;
  url: string;
  origin: string;
  allowed: boolean;
  blockedCode?: ErrorCode;
  parentSessionId: string | null;
  frameId: string | null;
  domainsEnabled: boolean;
  hasProtectedEvidence?: boolean;
}

interface IframeLocator {
  sessionId: string | null;
  sessionIncarnation: number | null;
  parentFrameId: string;
  backendNodeId: number | null;
  nodeId: number;
  ancestorFrames: ReadonlyArray<AncestorFrameDependency>;
}

interface SessionGeometry {
  sessionId: string | null;
  sessionIncarnation: number | null;
  frameId: string;
  parentSessionId: string | null;
  locatorParentFrameId?: string;
  locatorSessionId?: string | null;
  locatorSessionIncarnation?: number | null;
  ancestorFrames: ReadonlyArray<AncestorFrameDependency>;
  iframeQuadInParent: number[] | null;
  viewportWidth: number;
  viewportHeight: number;
}

interface StagedSessionUpdate {
  url: string;
  origin: string;
  allowed: boolean;
  blockedCode?: ErrorCode;
  frameId: string;
  bindFrameId?: string;
  hasProtectedEvidence?: boolean;
}

interface AncestryFenceFrame {
  rev: number;
  parentFrameId: string | null;
  sessionId: string | null;
  sessionIncarnation: number | null;
  origin: string;
}

interface AncestryFence {
  targetFrameId: string;
  frames: Map<string, AncestryFenceFrame>;
  sessionRevs: Map<string, { session: SessionRecord; eventRevision: number; publicationRevision: number }>;
}

interface TargetedFrameSnapshot {
  prevTargetFrame: FrameEntry | undefined;
  preChildRev: number;
  preAuthUrlSeq: number;
  preAuthParentSeq: number;
  preRemovalSeq: number;
  preSwapSeq: number;
}

interface TabTargetState {
  preparedGeneration: AttachmentGeneration | null;
  preparedPhysicalAttachId: PhysicalAttachmentId | null;
  preparingPromise: Promise<AttachmentGeneration> | null;
  refCounterAttachmentGen: AttachmentGeneration | null;
  nextRefNum: number;
  nextSessionIncarnation: number;
  lifecycleSeq: number;
  frameIdentityRevision: number;
  publicationChangeRevision: number;
  protectedObservationRevision: number;
  refreshCounter: number;
  lastPublishedRefreshSeq: number;
  framesById: Map<string, FrameEntry>;
  childDocRevisionByFrame: Map<string, number>;
  lastAuthUrlEventByFrame: Map<string, AuthFrameEventRecord>;
  lastAuthRemovalSeqByFrame: Map<string, number>;
  lastDomRemovalSeqByFrame: Map<string, number>;
  lastAuthParentEventByFrame: Map<string, AuthFrameEventRecord>;
  lastAuthNavEventByFrame: Map<string, AuthNavEventRecord>;
  lastSwapSeqByFrame: Map<string, number>;
  sessionsById: Map<string, SessionRecord>;
  sessionIdByFrameId: Map<string, string>;
  rootFrameId: string | null;
  snapshotPublishSeq: number;
  refsByDocKey: Map<string, Map<string, ElementRefEntry>>;
  visibleRefListByDocKey: Map<string, ElementRefEntry[]>;
}

const INTERACTIVE_ROLES = new Set<string>([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "gridcell",
  "columnheader",
  "rowheader",
]);

const SEMANTIC_ROLES = new Set<string>([
  "heading",
  "img",
  "image",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "form",
  "navigation",
  "main",
  "region",
  "article",
  "banner",
  "contentinfo",
  "complementary",
  "table",
  "listitem",
  "paragraph",
]);

const STRUCTURAL_CONTAINER_ROLES = new Set<string>([
  "RootWebArea",
  "WebArea",
  "document",
  "generic",
  "none",
  "presentation",
  "group",
  "list",
  "row",
  "rowgroup",
  "table",
  "grid",
  "tree",
  "tablist",
  "menu",
  "menubar",
  "toolbar",
  "main",
  "navigation",
  "region",
  "article",
  "form",
  "dialog",
  "alertdialog",
  "banner",
  "contentinfo",
  "complementary",
  "heading",
  "listitem",
  "paragraph",
  "alert",
  "status",
  "img",
  "image",
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
]);

function docKey(attachmentGeneration: AttachmentGeneration, documentGeneration: DocumentGeneration): string {
  return `${attachmentGeneration}:${documentGeneration}`;
}

function emptyTabState(): TabTargetState {
  return {
    preparedGeneration: null,
    preparedPhysicalAttachId: null,
    preparingPromise: null,
    refCounterAttachmentGen: null,
    nextRefNum: 1,
    nextSessionIncarnation: 0,
    lifecycleSeq: 0,
    frameIdentityRevision: 0,
    publicationChangeRevision: 0,
    protectedObservationRevision: 0,
    refreshCounter: 0,
    lastPublishedRefreshSeq: 0,
    framesById: new Map(),
    childDocRevisionByFrame: new Map(),
    lastAuthUrlEventByFrame: new Map(),
    lastAuthRemovalSeqByFrame: new Map(),
    lastDomRemovalSeqByFrame: new Map(),
    lastAuthParentEventByFrame: new Map(),
    lastAuthNavEventByFrame: new Map(),
    lastSwapSeqByFrame: new Map(),
    sessionsById: new Map(),
    sessionIdByFrameId: new Map(),
    rootFrameId: null,
    snapshotPublishSeq: 0,
    refsByDocKey: new Map(),
    visibleRefListByDocKey: new Map(),
  };
}

function createAbortErrorFromSignal(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(typeof signal.reason === "string" ? signal.reason : "Operation cancelled.");
  err.name = "AbortError";
  return err;
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(createAbortErrorFromSignal(signal));
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(createAbortErrorFromSignal(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  promise.catch(() => undefined);
  return Promise.race([promise, abortPromise]).finally(() => {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  });
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const err = new Error(typeof signal.reason === "string" ? signal.reason : "Operation cancelled.");
  err.name = "AbortError";
  throw err;
}

/**
 * Bilinear interpolation of normalized `(u, v)` coordinates inside a CDP
 * 8-element quad `[x0, y0, x1, y1, x2, y2, x3, y3]`.
 * Matches `spikes/m0-cdp-spikes/spike-ext/background.js`'s `mapQuadPoint`.
 */
export function mapQuadPoint(
  quad: readonly number[],
  u: number,
  v: number,
): { x: number; y: number } {
  const x0 = quad[0] ?? 0;
  const y0 = quad[1] ?? 0;
  const x1 = quad[2] ?? 0;
  const y1 = quad[3] ?? 0;
  const x2 = quad[4] ?? 0;
  const y2 = quad[5] ?? 0;
  const x3 = quad[6] ?? 0;
  const y3 = quad[7] ?? 0;
  return {
    x: (1 - u) * (1 - v) * x0 + u * (1 - v) * x1 + u * v * x2 + (1 - u) * v * x3,
    y: (1 - u) * (1 - v) * y0 + u * (1 - v) * y1 + u * v * y2 + (1 - u) * v * y3,
  };
}

function parseAttributes(rawAttrs: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawAttrs) return out;
  for (let i = 0; i + 1 < rawAttrs.length; i += 2) {
    const key = rawAttrs[i];
    const value = rawAttrs[i + 1];
    if (typeof key === "string" && typeof value === "string") {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

function isOverlayElement(nodeName: string, attrs: Record<string, string>): boolean {
  return nodeName.toUpperCase() === "AGY-CHROME-OVERLAY" || attrs["data-agy-overlay"] === "1";
}

function isElementHiddenByAttrs(attrs: Record<string, string>): boolean {
  if ("hidden" in attrs) return true;
  if ((attrs["aria-hidden"] ?? "").trim().toLowerCase() === "true") return true;
  const style = attrs.style ?? "";
  if (style !== "") {
    if (/(?:^|;)\s*display\s*:\s*none\b/i.test(style)) return true;
    if (/(?:^|;)\s*visibility\s*:\s*hidden\b/i.test(style)) return true;
  }
  return false;
}

function quadToBoundingBox(quad: readonly number[]): BoundingBox | undefined {
  if (quad.length < 8) return undefined;
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  if (![minX, maxX, minY, maxY].every(Number.isFinite)) return undefined;
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

function axString(value: CdpAxValue | undefined): string {
  if (!value || value.value === undefined || value.value === null) return "";
  return typeof value.value === "string" ? value.value : String(value.value);
}

function isPropertyTruthy(node: CdpAxNode, propName: string): boolean {
  if (!node.properties) return false;
  for (const prop of node.properties) {
    if (prop.name === propName) {
      const v = prop.value?.value;
      return v === true || v === "true";
    }
  }
  return false;
}

function inferRoleFromDom(nodeName: string, attrs: Record<string, string>): string | null {
  const explicitRole = attrs.role?.trim().toLowerCase();
  if (explicitRole) return explicitRole;
  const tag = nodeName.toUpperCase();
  if (tag === "BUTTON") return "button";
  if (tag === "A" && "href" in attrs) return "link";
  if (tag === "SELECT") return "combobox";
  if (tag === "TEXTAREA") return "textbox";
  if (tag === "OPTION") return "option";
  if (tag === "INPUT") {
    const type = (attrs.type ?? "text").toLowerCase();
    if (type === "hidden") return null;
    if (type === "checkbox") return "checkbox";
    if (type === "radio") return "radio";
    if (type === "button" || type === "submit" || type === "reset") return "button";
    if (type === "range") return "slider";
    if (type === "number") return "spinbutton";
    if (type === "search") return "searchbox";
    return "textbox";
  }
  if (/^H[1-6]$/.test(tag)) return "heading";
  if (tag === "IMG") return "img";
  if (tag === "TR") return "row";
  if (tag === "TD") return "cell";
  if (tag === "TH") return "columnheader";
  if (tag === "DIALOG") return "dialog";
  if (tag === "FORM") return "form";
  if (tag === "NAV") return "navigation";
  if (tag === "MAIN") return "main";
  return null;
}

/**
 * Projects a bounding box from a child OOPIF session into root visual-viewport
 * CSS coordinates. Returns `undefined` when any ancestor OOPIF quad or viewport
 * dimension is missing so child-local coordinates are never leaked as root coords.
 */
function projectBoxToRoot(
  localBox: BoundingBox,
  sessionId: string | null,
  geometryBySessionId: ReadonlyMap<string, SessionGeometry>,
  isGeometryValid?: (geom: SessionGeometry) => boolean,
): BoundingBox | undefined {
  let box = localBox;
  let currentSessionId = sessionId;
  const visited = new Set<string>();

  while (currentSessionId !== null) {
    if (visited.has(currentSessionId)) return undefined;
    visited.add(currentSessionId);

    const geom = geometryBySessionId.get(currentSessionId);
    if (
      !geom ||
      !geom.iframeQuadInParent ||
      geom.viewportWidth <= 0 ||
      geom.viewportHeight <= 0 ||
      (isGeometryValid && !isGeometryValid(geom))
    ) {
      return undefined;
    }

    const u0 = box.x / geom.viewportWidth;
    const v0 = box.y / geom.viewportHeight;
    const u1 = (box.x + box.width) / geom.viewportWidth;
    const v1 = (box.y + box.height) / geom.viewportHeight;

    const p0 = mapQuadPoint(geom.iframeQuadInParent, u0, v0);
    const p1 = mapQuadPoint(geom.iframeQuadInParent, u1, v0);
    const p2 = mapQuadPoint(geom.iframeQuadInParent, u1, v1);
    const p3 = mapQuadPoint(geom.iframeQuadInParent, u0, v1);

    const minX = Math.min(p0.x, p1.x, p2.x, p3.x);
    const maxX = Math.max(p0.x, p1.x, p2.x, p3.x);
    const minY = Math.min(p0.y, p1.y, p2.y, p3.y);
    const maxY = Math.max(p0.y, p1.y, p2.y, p3.y);

    box = {
      x: minX,
      y: minY,
      width: Math.max(0, maxX - minX),
      height: Math.max(0, maxY - minY),
    };
    currentSessionId = geom.parentSessionId;
  }

  return box;
}

function makeTarget(tabId: number, sessionId: string | null): chrome.debugger.DebuggerSession {
  return sessionId ? { tabId, sessionId } : { tabId };
}

function isPlaceholderUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed === "") return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "about:" && parsed.pathname.toLowerCase() === "blank";
  } catch {
    return false;
  }
}

function isBareAboutBlank(url: string): boolean {
  return url.trim().toLowerCase() === "about:blank";
}

function getEffectiveFrameUrl(frame: CdpFrame): string {
  if (typeof frame.url === "string" && frame.url.trim() !== "") {
    const base = frame.url.trim();
    const frag = typeof frame.urlFragment === "string" ? frame.urlFragment : "";
    return frag !== "" ? `${base}${frag}` : base;
  }
  if (typeof frame.securityOrigin === "string" && frame.securityOrigin.trim() !== "") {
    return frame.securityOrigin.trim();
  }
  return "";
}

/**
 * Returns `true` only for affirmative non-empty, non-protected, policy-allowed
 * URLs. Because `getEffectiveFrameUrl` may fall back to `securityOrigin`,
 * requiring `policyAllowed` prevents opaque or disallowed origins from clearing
 * prior `hasProtectedEvidence`.
 */
function canClearProtectedEvidence(
  url: string,
  isProtected: boolean,
  policyAllowed: boolean,
): boolean {
  return url.trim() !== "" && !isProtected && policyAllowed;
}

function makeProtectedConflictError(message: string): PolicyError {
  return new PolicyError(
    makeProtocolError("STALE_ELEMENT_REF", message, "not_started", true, {
      isProtectedConflict: true,
    }),
  );
}

function isProtectedConflictError(err: unknown): boolean {
  if (!(err instanceof PolicyError)) return false;
  const details = err.protocolError.details;
  return (
    typeof details === "object" &&
    details !== null &&
    (details as { isProtectedConflict?: unknown }).isProtectedConflict === true
  );
}

function isInteractiveRole(role: string): boolean {
  return INTERACTIVE_ROLES.has(role.toLowerCase());
}

function isSemanticRefRole(role: string, name: string): boolean {
  const lower = role.toLowerCase();
  if (!SEMANTIC_ROLES.has(lower)) return false;
  return name.trim() !== "" || lower === "dialog" || lower === "alertdialog" || lower === "alert";
}

function isMissingNodeError(err: unknown): boolean {
  const message = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    message.includes("no node") ||
    message.includes("could not find node") ||
    message.includes("node with given id") ||
    message.includes("node is detached")
  );
}

function clampMaxNodes(raw: number | null | undefined): number {
  if (raw === undefined || raw === null) {
    return DEFAULT_SNAPSHOT_MAX_NODES;
  }
  if (!Number.isInteger(raw) || raw < 1) {
    throw new PolicyError(
      makeProtocolError("INVALID_PARAMS", "maxNodes must be a positive integer.", "not_started", false),
    );
  }
  return Math.min(MAX_SNAPSHOT_NODES_CAP, raw);
}

function normalizeMaxDepth(raw: number | null | undefined): number {
  if (raw === undefined || raw === null) {
    return Number.POSITIVE_INFINITY;
  }
  if (!Number.isInteger(raw) || raw < 0) {
    throw new PolicyError(
      makeProtocolError("INVALID_PARAMS", "maxDepth must be a non-negative integer.", "not_started", false),
    );
  }
  return raw;
}

function normalizeMaxBytes(raw: number | null | undefined): number {
  if (raw === undefined || raw === null) {
    return DEFAULT_READ_TEXT_MAX_BYTES;
  }
  if (!Number.isInteger(raw) || raw < 0 || raw > MAX_READ_TEXT_BYTES) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        `maxBytes must be an integer between 0 and ${MAX_READ_TEXT_BYTES}.`,
        "not_started",
        false,
      ),
    );
  }
  return raw;
}

const READ_NODE_TEXT_FUNCTION = buildReadNodeTextFunction(REDACTED_VALUE);

/**
 * Manages CDP session preparation, OOPIF flattened routing, fail-closed
 * frame-level URL policy enforcement, accessibility/DOM snapshot extraction
 * (including open Shadow DOM piercing), monotonic generation-fenced `@eN`
 * element references, text extraction with provenance boundaries, and viewport
 * layout metrics.
 */
export class TargetResolver implements ActionTargetResolverPort {
  private readonly debuggerTransport: CdpPort;
  private readonly policy: MinPolicy;
  private readonly randomHex?: (bytes?: number) => string;
  private readonly storage: StorageSessionLike | undefined;
  private readonly externalTopFrameNavigation: boolean;
  private getPolicyRevision?: () => number;
  private overlaySuppressor?: OverlaySuppressor;
  private redactor?: Pick<RedactorPort, "redactUrl" | "redactText" | "redactUntrusted"> &
    Partial<Pick<RedactorPort, "redactTextWithSpan">>;
  private latestPolicyRev: number | undefined;
  private readonly tabs = new Map<number, TabTargetState>();
  private readonly navRevisionByTab = new Map<number, number>();
  private readonly snapshotLocks = new Map<number, Promise<void>>();
  private readonly refreshLocks = new Map<number, Promise<void>>();
  private readonly persistedRefCounters = new Map<number, PersistedRefCounter>();
  private persistChain: Promise<void> = Promise.resolve();
  private readonly unsubscribeEvent: () => void;

  constructor(options: TargetResolverOptions) {
    this.debuggerTransport = options.debuggerTransport;
    this.policy = options.policy;
    this.randomHex = options.randomHex;
    this.storage = options.storage ?? globalThis.chrome?.storage?.session;
    this.externalTopFrameNavigation = options.externalTopFrameNavigation === true;
    this.getPolicyRevision = options.getPolicyRevision;
    this.overlaySuppressor = options.overlaySuppressor;
    this.redactor = options.redactor;
    this.unsubscribeEvent = this.debuggerTransport.onEvent((event) => {
      this.handleCdpEvent(event);
    });
  }

  public setPolicyRevisionGetter(getter?: () => number): void {
    this.getPolicyRevision = getter;
  }

  public setOverlaySuppressor(suppressor?: OverlaySuppressor): void {
    this.overlaySuppressor = suppressor;
  }

  public setRedactor(
    redactor?: Pick<RedactorPort, "redactUrl" | "redactText" | "redactUntrusted"> &
      Partial<Pick<RedactorPort, "redactTextWithSpan">>,
  ): void {
    this.redactor = redactor;
  }

  public dispose(): void {
    this.unsubscribeEvent();
    this.tabs.clear();
  }

  /**
   * Hydrates persisted per-`(tabId, attachmentGeneration)` ref counter
   * high-water marks from session storage.
   */
  public async load(): Promise<void> {
    if (!this.storage) return;
    const raw = await this.storage.get([REF_COUNTERS_STORAGE_KEY]);
    const stored = raw[REF_COUNTERS_STORAGE_KEY];
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
      return;
    }

    for (const [tabKey, entry] of Object.entries(stored as Record<string, unknown>)) {
      const tabId = Number(tabKey);
      if (!Number.isInteger(tabId) || tabId < 0) continue;
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (
        typeof rec.attachmentGeneration !== "string" ||
        rec.attachmentGeneration === "" ||
        typeof rec.nextRefNum !== "number" ||
        !Number.isInteger(rec.nextRefNum) ||
        rec.nextRefNum < 1
      ) {
        continue;
      }

      const existing = this.persistedRefCounters.get(tabId);
      if (
        !existing ||
        existing.attachmentGeneration !== rec.attachmentGeneration ||
        rec.nextRefNum > existing.nextRefNum
      ) {
        this.persistedRefCounters.set(tabId, {
          attachmentGeneration: rec.attachmentGeneration,
          nextRefNum: rec.nextRefNum,
        });
      }

      const state = this.tabs.get(tabId);
      if (
        state &&
        state.refCounterAttachmentGen === rec.attachmentGeneration &&
        rec.nextRefNum > state.nextRefNum
      ) {
        state.nextRefNum = rec.nextRefNum;
      }
    }
  }

  private persistRefCounters(): Promise<void> {
    if (!this.storage) return Promise.resolve();
    const serialized: Record<string, PersistedRefCounter> = {};
    for (const [tabId, entry] of this.persistedRefCounters.entries()) {
      serialized[String(tabId)] = {
        attachmentGeneration: entry.attachmentGeneration,
        nextRefNum: entry.nextRefNum,
      };
    }
    const payload = { [REF_COUNTERS_STORAGE_KEY]: serialized };
    this.persistChain = this.persistChain.then(
      () => this.storage!.set(payload).catch(() => undefined),
      () => this.storage!.set(payload).catch(() => undefined),
    );
    return this.persistChain;
  }

  private recordRefCounterHighWater(
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    nextRefNum: number,
  ): Promise<void> {
    const existing = this.persistedRefCounters.get(tabId);
    if (
      existing &&
      existing.attachmentGeneration === attachmentGeneration &&
      existing.nextRefNum >= nextRefNum
    ) {
      return Promise.resolve();
    }
    this.persistedRefCounters.set(tabId, { attachmentGeneration, nextRefNum });
    return this.persistRefCounters();
  }

  private bumpTabNavRevision(tabId: number): number {
    const next = (this.navRevisionByTab.get(tabId) ?? 0) + 1;
    this.navRevisionByTab.set(tabId, next);
    return next;
  }

  public getTabNavRevision(tabId: number): number {
    return this.navRevisionByTab.get(tabId) ?? 0;
  }

  public getProtectedObservationRevision(tabId: number): number {
    return this.tabs.get(tabId)?.protectedObservationRevision ?? 0;
  }

  private recordProtectedObservation(state: TabTargetState): void {
    state.protectedObservationRevision += 1;
  }

  private getOrCreateState(tabId: number): TabTargetState {
    let state = this.tabs.get(tabId);
    if (!state) {
      state = emptyTabState();
      this.tabs.set(tabId, state);
    }
    return state;
  }

  private ensureRefCounterForAttachment(
    tabId: number,
    state: TabTargetState,
    attachmentGeneration: AttachmentGeneration,
  ): void {
    if (state.refCounterAttachmentGen !== attachmentGeneration) {
      state.refCounterAttachmentGen = attachmentGeneration;
      const persisted = this.persistedRefCounters.get(tabId);
      state.nextRefNum =
        persisted && persisted.attachmentGeneration === attachmentGeneration
          ? Math.max(1, persisted.nextRefNum)
          : 1;
    }
  }

  private async withSnapshotLock<T>(
    tabId: number,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    throwIfAborted(signal);
    const prev = this.snapshotLocks.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => current,
      () => current,
    );
    this.snapshotLocks.set(tabId, tail);
    void tail.finally(() => {
      if (this.snapshotLocks.get(tabId) === tail) {
        this.snapshotLocks.delete(tabId);
      }
    });

    try {
      await raceWithSignal(prev, signal);
      throwIfAborted(signal);
      return await fn();
    } finally {
      release();
    }
  }

  private async withRefreshLock<T>(
    tabId: number,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    throwIfAborted(signal);
    const prev = this.refreshLocks.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => current,
      () => current,
    );
    this.refreshLocks.set(tabId, tail);
    void tail.finally(() => {
      if (this.refreshLocks.get(tabId) === tail) {
        this.refreshLocks.delete(tabId);
      }
    });

    try {
      await raceWithSignal(prev, signal);
      throwIfAborted(signal);
      return await fn();
    } finally {
      release();
    }
  }

  private bumpChildDocRevision(state: TabTargetState, frameId: string): void {
    state.childDocRevisionByFrame.set(frameId, (state.childDocRevisionByFrame.get(frameId) ?? 0) + 1);
    state.frameIdentityRevision += 1;
  }

  private recordAuthUrlEvent(
    state: TabTargetState,
    frameId: string,
    sessionIncarnation: number | null,
  ): void {
    state.lastAuthUrlEventByFrame.set(frameId, {
      seq: ++state.lifecycleSeq,
      sessionIncarnation,
    });
  }

  private recordAuthNavEvent(
    state: TabTargetState,
    frameId: string,
    sessionIncarnation: number | null,
    metadata?: { url?: string; hasExplicitParent?: boolean; loaderId?: string },
  ): void {
    state.lastAuthNavEventByFrame.set(frameId, {
      seq: ++state.lifecycleSeq,
      sessionIncarnation,
      ...(metadata?.url !== undefined ? { url: metadata.url } : {}),
      ...(metadata?.hasExplicitParent !== undefined
        ? { hasExplicitParent: metadata.hasExplicitParent }
        : {}),
      ...(metadata?.loaderId !== undefined ? { loaderId: metadata.loaderId } : {}),
    });
  }

  private recordAuthParentEvent(
    state: TabTargetState,
    frameId: string,
    sessionIncarnation: number | null,
  ): void {
    state.lastAuthParentEventByFrame.set(frameId, {
      seq: ++state.lifecycleSeq,
      sessionIncarnation,
    });
  }

  private recordAuthRemovalSeq(state: TabTargetState, frameId: string): void {
    state.lastAuthRemovalSeqByFrame.set(frameId, ++state.lifecycleSeq);
  }

  private recordDomRemovalSeq(state: TabTargetState, frameId: string): void {
    state.lastDomRemovalSeqByFrame.set(frameId, ++state.lifecycleSeq);
  }

  private getMaxRemovalSeq(state: TabTargetState, frameId: string): number {
    return Math.max(
      state.lastAuthRemovalSeqByFrame.get(frameId) ?? 0,
      state.lastDomRemovalSeqByFrame.get(frameId) ?? 0,
    );
  }

  private recordSwapSeq(state: TabTargetState, frameId: string): void {
    state.lastSwapSeqByFrame.set(frameId, ++state.lifecycleSeq);
  }

  private captureTargetedPreRefresh(
    state: TabTargetState,
    requestedFrameId: string,
  ): TargetedFrameSnapshot {
    return {
      prevTargetFrame: state.framesById.get(requestedFrameId),
      preChildRev: state.childDocRevisionByFrame.get(requestedFrameId) ?? 0,
      preAuthUrlSeq: state.lastAuthUrlEventByFrame.get(requestedFrameId)?.seq ?? 0,
      preAuthParentSeq: state.lastAuthParentEventByFrame.get(requestedFrameId)?.seq ?? 0,
      preRemovalSeq: this.getMaxRemovalSeq(state, requestedFrameId),
      preSwapSeq: state.lastSwapSeqByFrame.get(requestedFrameId) ?? 0,
    };
  }

  private verifyTargetedPostRefresh(
    state: TabTargetState,
    requestedFrameId: string,
    prevSnapshot: TargetedFrameSnapshot,
  ): {
    targetFrame: FrameEntry;
    baselineChildRev: number;
    ancestryFence: AncestryFence;
  } {
    const targetFrame = state.framesById.get(requestedFrameId);
    const authUrlChanged =
      (state.lastAuthUrlEventByFrame.get(requestedFrameId)?.seq ?? 0) !==
      prevSnapshot.preAuthUrlSeq;
    const authParentChanged =
      (state.lastAuthParentEventByFrame.get(requestedFrameId)?.seq ?? 0) !==
      prevSnapshot.preAuthParentSeq;
    const removalChanged =
      this.getMaxRemovalSeq(state, requestedFrameId) !== prevSnapshot.preRemovalSeq;
    const swapRevChanged =
      (state.lastSwapSeqByFrame.get(requestedFrameId) ?? 0) !== prevSnapshot.preSwapSeq;
    const postChildRev = state.childDocRevisionByFrame.get(requestedFrameId) ?? 0;
    const childRevChanged = postChildRev !== prevSnapshot.preChildRev;

    if (
      targetFrame !== undefined &&
      !targetFrame.allowed &&
      targetFrame.blockedCode !== "CDP_COMMAND_FAILED" &&
      prevSnapshot.prevTargetFrame !== undefined &&
      (!prevSnapshot.prevTargetFrame.allowed || prevSnapshot.prevTargetFrame.provisional === true) &&
      !authUrlChanged &&
      !authParentChanged &&
      !removalChanged &&
      !swapRevChanged
    ) {
      throw new PolicyError(
        makeProtocolError(
          "FRAME_NOT_FOUND",
          `Frame "${requestedFrameId}" does not exist or is blocked by origin policy.`,
          "not_started",
          false,
        ),
      );
    }

    const canRecoverConfirmedIdentity =
      prevSnapshot.prevTargetFrame?.confirmedIdentity !== undefined &&
      targetFrame !== undefined &&
      targetFrame.provisional !== true &&
      matchesConfirmedIdentity(prevSnapshot.prevTargetFrame.confirmedIdentity, targetFrame);

    if (
      prevSnapshot.prevTargetFrame !== undefined &&
      (!targetFrame ||
        authUrlChanged ||
        authParentChanged ||
        removalChanged ||
        swapRevChanged ||
        (targetFrame.allowed && targetFrame.provisional === true) ||
        targetFrame.blockedCode === "CDP_COMMAND_FAILED" ||
        (childRevChanged &&
          (prevSnapshot.prevTargetFrame.confirmedIdentity !== undefined
            ? !canRecoverConfirmedIdentity
            : !isHarmlessProvisionalConfirmation(
                prevSnapshot.prevTargetFrame,
                targetFrame,
                isPlaceholderUrl,
              ))))
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Requested frame "${requestedFrameId}" changed or detached during refresh.`,
          "not_started",
          true,
        ),
      );
    }

    if (!targetFrame || !targetFrame.allowed) {
      if (targetFrame?.blockedCode === "CDP_COMMAND_FAILED") {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Requested frame "${requestedFrameId}" failed a transient probe during refresh.`,
            "not_started",
            true,
          ),
        );
      }
      throw new PolicyError(
        makeProtocolError(
          "FRAME_NOT_FOUND",
          `Frame "${requestedFrameId}" does not exist or is blocked by origin policy.`,
          "not_started",
          false,
        ),
      );
    }

    if (targetFrame.provisional === true) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Requested frame "${requestedFrameId}" is still provisional.`,
          "not_started",
          true,
        ),
      );
    }

    if (!this.isFrameAndAncestorsAllowed(state, requestedFrameId)) {
      if (this.hasProvisionalAllowedAncestor(state, requestedFrameId)) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Requested frame "${requestedFrameId}" has a provisional ancestor.`,
            "not_started",
            true,
          ),
        );
      }
      throw new PolicyError(
        makeProtocolError(
          "FRAME_NOT_FOUND",
          `Frame "${requestedFrameId}" does not exist or is blocked by origin policy.`,
          "not_started",
          false,
        ),
      );
    }

    return {
      targetFrame,
      baselineChildRev: postChildRev,
      ancestryFence: this.captureAncestryFence(state, requestedFrameId),
    };
  }

  private captureAncestryFence(state: TabTargetState, targetFrameId: string): AncestryFence {
    const frames = new Map<string, AncestryFenceFrame>();
    const sessionRevs = new Map<
      string,
      { session: SessionRecord; eventRevision: number; publicationRevision: number }
    >();
    const visited = new Set<string>();
    let currentId: string | null = targetFrameId;
    while (currentId !== null && !visited.has(currentId)) {
      visited.add(currentId);
      const entry = state.framesById.get(currentId);
      frames.set(currentId, {
        rev: state.childDocRevisionByFrame.get(currentId) ?? 0,
        parentFrameId: entry?.parentFrameId ?? null,
        sessionId: entry?.sessionId ?? null,
        sessionIncarnation: entry?.sessionIncarnation ?? null,
        origin: entry?.origin ?? "opaque",
      });
      if (entry?.sessionId) {
        const session = state.sessionsById.get(entry.sessionId);
        if (session && !sessionRevs.has(entry.sessionId)) {
          sessionRevs.set(entry.sessionId, {
            session,
            eventRevision: session.eventRevision,
            publicationRevision: session.publicationRevision,
          });
        }
      }
      if (currentId === state.rootFrameId) break;
      currentId = entry?.parentFrameId ?? null;
    }
    return { targetFrameId, frames, sessionRevs };
  }

  private assertAncestryFence(state: TabTargetState, fence: AncestryFence): void {
    if (!this.isFrameAndAncestorsAllowed(state, fence.targetFrameId)) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Frame "${fence.targetFrameId}" or an ancestor became blocked or unavailable during operation.`,
          "not_started",
          true,
        ),
      );
    }
    for (const [fId, expected] of fence.frames.entries()) {
      const live = state.framesById.get(fId);
      if (
        !live ||
        live.identityDegraded === true ||
        (state.childDocRevisionByFrame.get(fId) ?? 0) !== expected.rev ||
        live.parentFrameId !== expected.parentFrameId ||
        live.sessionId !== expected.sessionId ||
        live.sessionIncarnation !== expected.sessionIncarnation ||
        live.origin !== expected.origin
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Frame "${fId}" navigated, reparented, or detached during operation.`,
            "not_started",
            true,
          ),
        );
      }
    }
    for (const [sId, expected] of fence.sessionRevs.entries()) {
      const live = state.sessionsById.get(sId);
      if (
        live !== expected.session ||
        !live.allowed ||
        live.eventRevision !== expected.eventRevision ||
        live.publicationRevision !== expected.publicationRevision
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Owning session for frame "${fence.targetFrameId}" changed during operation.`,
            "not_started",
            true,
          ),
        );
      }
    }
  }

  private snapshotChildDocRevs(
    state: TabTargetState,
    frameIds?: ReadonlyArray<string>,
  ): Map<string, number> {
    const out = new Map<string, number>();
    if (frameIds) {
      for (const frameId of frameIds) {
        out.set(frameId, state.childDocRevisionByFrame.get(frameId) ?? 0);
      }
      return out;
    }
    for (const [frameId, rev] of state.childDocRevisionByFrame.entries()) {
      out.set(frameId, rev);
    }
    return out;
  }

  private evaluateFramePolicy(
    url: string,
    options?: { isOopifSession?: boolean; isRootFrame?: boolean },
  ): {
    allowed: boolean;
    origin: string;
    blockedCode?: ErrorCode;
  } {
    const trimmed = url.trim();
    if (trimmed === "") {
      return {
        allowed: false,
        origin: "opaque",
        blockedCode: "PROTECTED_ORIGIN",
      };
    }
    if (options?.isOopifSession === true) {
      if (isPlaceholderUrl(trimmed)) {
        return {
          allowed: false,
          origin: "opaque",
          blockedCode: "PROTECTED_ORIGIN",
        };
      }
    } else if (isBareAboutBlank(trimmed)) {
      return {
        allowed: true,
        origin: "opaque",
      };
    } else if (isPlaceholderUrl(trimmed)) {
      // Uniformly require literal bare "about:blank" on root and same-process frames.
      return {
        allowed: false,
        origin: "opaque",
        blockedCode: "PROTECTED_ORIGIN",
      };
    }
    const check = this.policy.checkUrlAllowed(trimmed);
    if (check.ok) {
      return {
        allowed: true,
        origin: normalizeContentOrigin(check.url.href),
      };
    }
    return {
      allowed: false,
      origin: "opaque",
      blockedCode: check.error.code === "INVALID_PARAMS" ? "PROTECTED_ORIGIN" : check.error.code,
    };
  }

  private hasProvisionalAllowedAncestor(state: TabTargetState, frameId: string): boolean {
    const visited = new Set<string>();
    let currentId: string | null = frameId;
    while (currentId !== null) {
      if (visited.has(currentId)) return false;
      visited.add(currentId);
      const entry = state.framesById.get(currentId);
      if (!entry || !entry.allowed) return false;
      if (entry.sessionId !== null) {
        const session = state.sessionsById.get(entry.sessionId);
        if (!session || !session.allowed) return false;
      }
      if (entry.provisional === true) return true;
      if (currentId === state.rootFrameId) return false;
      currentId = entry.parentFrameId;
    }
    return false;
  }

  private isFrameAndAncestorsAllowed(state: TabTargetState, frameId: string): boolean {
    const visited = new Set<string>();
    let currentId: string | null = frameId;
    while (currentId !== null) {
      if (visited.has(currentId)) return false;
      visited.add(currentId);
      const entry = state.framesById.get(currentId);
      if (!entry || !entry.allowed || entry.provisional === true || entry.identityDegraded === true) return false;
      if (entry.sessionId !== null) {
        const session = state.sessionsById.get(entry.sessionId);
        if (!session || !session.allowed) return false;
      }
      if (currentId === state.rootFrameId) return true;
      currentId = entry.parentFrameId;
    }
    return false;
  }

  private assertOperationFence(
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    documentGeneration: DocumentGeneration,
    startNavRev: number,
    signal?: AbortSignal,
    startChildDocRevs?: ReadonlyMap<string, number>,
    checkAllChildFrames = false,
    ownershipToken?: OwnershipToken,
  ): void {
    throwIfAborted(signal);
    if (ownershipToken !== undefined && !this.policy.isLeaseCurrent(ownershipToken)) {
      throw new PolicyError(
        makeProtocolError(
          "TAB_LEASE_CONFLICT",
          `Control lease for tab ${tabId} is no longer active.`,
          "not_started",
          false,
        ),
      );
    }
    if (this.debuggerTransport.getAttachmentGeneration(tabId) !== attachmentGeneration) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Tab ${tabId} attachment generation changed during operation.`,
          "not_started",
          true,
        ),
      );
    }
    if (this.getTabNavRevision(tabId) !== startNavRev) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Tab ${tabId} navigated during operation.`,
          "not_started",
          true,
        ),
      );
    }
    if (startChildDocRevs) {
      const state = this.tabs.get(tabId);
      if (checkAllChildFrames && state) {
        for (const [frameId, rev] of state.childDocRevisionByFrame.entries()) {
          if ((startChildDocRevs.get(frameId) ?? 0) !== rev) {
            throw new PolicyError(
              makeProtocolError(
                "STALE_ELEMENT_REF",
                `Child frame "${frameId}" navigated during operation.`,
                "not_started",
                true,
              ),
            );
          }
        }
      }
      for (const [frameId, startRev] of startChildDocRevs.entries()) {
        const currentRev = state?.childDocRevisionByFrame.get(frameId) ?? 0;
        if (currentRev !== startRev) {
          throw new PolicyError(
            makeProtocolError(
              "STALE_ELEMENT_REF",
              `Child frame "${frameId}" navigated during operation.`,
              "not_started",
              true,
            ),
          );
        }
      }
    }
    if (
      (ownershipToken !== undefined || this.policy.getLeaseForTab(tabId) !== undefined) &&
      this.policy.getDocumentGeneration(tabId) !== documentGeneration
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Tab ${tabId} document generation changed during operation (expected ${documentGeneration}, current ${this.policy.getDocumentGeneration(tabId)}).`,
          "not_started",
          true,
        ),
      );
    }
  }

  private handleCdpEvent(event: CdpEventPayload): void {
    const tabId = event.source.tabId;
    if (typeof tabId !== "number") return;

    if (event.method === "Target.attachedToTarget") {
      const params = (event.params ?? {}) as CdpTargetAttachedParams;
      const sessionId = params.sessionId;
      const info = params.targetInfo;
      if (typeof sessionId !== "string" || sessionId === "") return;
      if (info?.type && info.type !== "iframe") return;

      const url = typeof info?.url === "string" ? info.url : "";
      const targetId = typeof info?.targetId === "string" ? info.targetId : sessionId;
      const policyResult = this.evaluateFramePolicy(url, { isOopifSession: true });
      const hasProtectedEvidence = url !== "" && this.policy.isProtectedOriginUrl(url);
      const state = this.getOrCreateState(tabId);
      if (hasProtectedEvidence) {
        this.recordProtectedObservation(state);
      }
      const incarnation = ++state.nextSessionIncarnation;
      state.frameIdentityRevision += 1;
      const parentSessionId =
        typeof event.source.sessionId === "string" ? event.source.sessionId : null;
      const parentSession = parentSessionId ? state.sessionsById.get(parentSessionId) : undefined;

      const record: SessionRecord = {
        sessionId,
        targetId,
        sessionRootFrameId: targetId,
        incarnation,
        eventRevision: 0,
        publicationRevision: 0,
        url,
        origin: policyResult.origin,
        allowed: policyResult.allowed,
        blockedCode: policyResult.blockedCode,
        parentSessionId,
        frameId: targetId,
        domainsEnabled: false,
        ...(hasProtectedEvidence ? { hasProtectedEvidence: true } : {}),
      };
      state.sessionsById.set(sessionId, record);
      state.sessionIdByFrameId.set(targetId, sessionId);
      const existingFrame = state.framesById.get(targetId);
      state.framesById.set(targetId, {
        frameId: targetId,
        parentFrameId:
          existingFrame?.parentFrameId ??
          (parentSession ? parentSession.sessionRootFrameId : state.rootFrameId),
        sessionId,
        sessionIncarnation: incarnation,
        url,
        origin: policyResult.origin,
        allowed: policyResult.allowed,
        blockedCode: policyResult.blockedCode,
        provisional: existingFrame ? existingFrame.provisional === true : true,
        ...(hasProtectedEvidence ? { hasProtectedEvidence: true } : {}),
      });
      return;
    }

    if (event.method === "Target.detachedFromTarget") {
      const state = this.tabs.get(tabId);
      if (!state) return;
      state.frameIdentityRevision += 1;
      const params = (event.params ?? {}) as CdpTargetDetachedParams;
      const sessionId = params.sessionId;
      if (typeof sessionId !== "string" || sessionId === "") return;

      const removed = state.sessionsById.get(sessionId);
      state.sessionsById.delete(sessionId);
      if (removed) {
        this.purgeRefsForFrameSubtree(state, removed.sessionRootFrameId);
        this.bumpChildDocRevision(state, removed.sessionRootFrameId);
        this.recordAuthRemovalSeq(state, removed.sessionRootFrameId);
        for (const [fId, sId] of state.sessionIdByFrameId.entries()) {
          if (sId === sessionId) {
            this.bumpChildDocRevision(state, fId);
            this.recordAuthRemovalSeq(state, fId);
            state.sessionIdByFrameId.delete(fId);
            state.framesById.delete(fId);
          }
        }
        for (const [fId, entry] of state.framesById.entries()) {
          if (entry.sessionId === sessionId) {
            this.bumpChildDocRevision(state, fId);
            this.recordAuthRemovalSeq(state, fId);
            state.framesById.delete(fId);
          }
        }
      }
      this.purgeRefsForSession(state, sessionId);
      return;
    }

    if (event.method === "Page.frameAttached") {
      const state = this.tabs.get(tabId);
      if (state) {
        state.frameIdentityRevision += 1;
      }
      return;
    }

    if (event.method === "Page.frameDetached") {
      const state = this.tabs.get(tabId);
      if (!state) return;
      state.frameIdentityRevision += 1;
      const params = (event.params ?? {}) as { frameId?: string; reason?: string };
      const detachedFrameId = params.frameId;
      if (typeof detachedFrameId !== "string" || detachedFrameId === "") return;

      // reason === "swap" means Chrome replaced a frame's renderer process (e.g.
      // same-process iframe -> OOPIF). Session lifetime belongs to Target.attached/detached;
      // do not delete the live OOPIF session or frame tree entry here.
      if (params.reason === "swap") {
        this.recordSwapSeq(state, detachedFrameId);
        this.bumpChildDocRevision(state, detachedFrameId);
        this.purgeRefsForFrameSubtree(state, detachedFrameId);
        return;
      }

      // Walk descendants by parentFrameId across ALL sessions (including nested OOPIFs).
      const removedIds = new Set<string>([detachedFrameId]);
      let added = true;
      while (added) {
        added = false;
        for (const [fId, entry] of state.framesById.entries()) {
          if (
            !removedIds.has(fId) &&
            entry.parentFrameId !== null &&
            removedIds.has(entry.parentFrameId)
          ) {
            removedIds.add(fId);
            added = true;
          }
        }
      }

      for (const fId of removedIds) {
        this.bumpChildDocRevision(state, fId);
        this.recordAuthRemovalSeq(state, fId);
        this.recordDomRemovalSeq(state, fId);
        state.framesById.delete(fId);
        this.purgeRefsForFrame(state, fId);
      }

      // Remove any orphaned OOPIF sessions whose root frame was detached.
      for (const [sId, session] of state.sessionsById.entries()) {
        if (removedIds.has(session.sessionRootFrameId)) {
          state.sessionsById.delete(sId);
          for (const [mappedFrameId, mappedSessionId] of state.sessionIdByFrameId.entries()) {
            if (mappedSessionId === sId) {
              state.sessionIdByFrameId.delete(mappedFrameId);
            }
          }
          this.purgeRefsForSession(state, sId);
        }
      }
      return;
    }

    if (event.method === "Target.targetInfoChanged") {
      const state = this.tabs.get(tabId);
      if (!state) return;
      const params = (event.params ?? {}) as { targetInfo?: CdpTargetInfo };
      const info = params.targetInfo;
      if (!info || typeof info.targetId !== "string" || info.targetId === "") return;
      if (info.type && info.type !== "iframe") return;

      const url = typeof info.url === "string" ? info.url : "";
      const isProtected = url !== "" && this.policy.isProtectedOriginUrl(url);
      if (isProtected) {
        this.recordProtectedObservation(state);
      }
      for (const session of state.sessionsById.values()) {
        if (session.targetId !== info.targetId) continue;
        const docUrlChanged = stripUrlFragment(session.url) !== stripUrlFragment(url);
        session.eventRevision += 1;
        this.recordAuthUrlEvent(state, session.sessionRootFrameId, session.incarnation);
        const policyResult = this.evaluateFramePolicy(url, { isOopifSession: true });
        const frameId = session.sessionRootFrameId;
        const existingFrame = state.framesById.get(frameId);
        const preserveProtectedEvidence =
          (existingFrame?.hasProtectedEvidence === true &&
            existingFrame.sessionIncarnation === session.incarnation) ||
          session.hasProtectedEvidence === true;
        const effectiveAllowed = preserveProtectedEvidence && !isProtected ? false : policyResult.allowed;
        const effectiveBlockedCode =
          preserveProtectedEvidence && !isProtected
            ? (session.blockedCode ?? existingFrame?.blockedCode ?? "PROTECTED_ORIGIN")
            : policyResult.blockedCode;
        const changed =
          session.origin !== policyResult.origin || session.allowed !== effectiveAllowed;
        session.url = url;
        session.origin = policyResult.origin;
        session.allowed = effectiveAllowed;
        session.blockedCode = effectiveBlockedCode;
        if (isProtected || preserveProtectedEvidence) {
          session.hasProtectedEvidence = true;
        }
        const preserveLoaderId =
          !docUrlChanged &&
          existingFrame?.loaderId !== undefined &&
          existingFrame.sessionIncarnation === session.incarnation;
        const deferPathChangeInvalidation =
          !isProtected &&
          !preserveProtectedEvidence &&
          !changed &&
          docUrlChanged &&
          policyResult.allowed &&
          existingFrame !== undefined &&
          existingFrame.allowed &&
          existingFrame.sessionIncarnation === session.incarnation &&
          existingFrame.confirmedIdentity?.loaderId !== undefined;
        const preserveDegraded =
          existingFrame?.identityDegraded === true &&
          existingFrame.sessionIncarnation === session.incarnation;
        const preserveConfirmedIdentity =
          !isProtected &&
          !preserveProtectedEvidence &&
          !preserveDegraded &&
          !changed &&
          existingFrame?.confirmedIdentity !== undefined &&
          existingFrame.sessionIncarnation === session.incarnation &&
          (!docUrlChanged || deferPathChangeInvalidation);
        if (changed || docUrlChanged) {
          this.bumpChildDocRevision(state, frameId);
        } else {
          state.frameIdentityRevision += 1;
        }
        if (changed || (docUrlChanged && !deferPathChangeInvalidation)) {
          this.purgeRefsForFrameSubtree(state, frameId);
          this.purgeRefsForSession(state, session.sessionId);
        }
        state.framesById.set(frameId, {
          frameId,
          parentFrameId: existingFrame?.parentFrameId ?? state.rootFrameId,
          sessionId: session.sessionId,
          sessionIncarnation: session.incarnation,
          url,
          origin: policyResult.origin,
          allowed: isProtected || preserveProtectedEvidence ? false : policyResult.allowed,
          blockedCode:
            preserveProtectedEvidence && !isProtected
              ? (existingFrame?.blockedCode ?? "PROTECTED_ORIGIN")
              : policyResult.blockedCode,
          provisional: deferPathChangeInvalidation ? true : (existingFrame?.provisional ?? true),
          ...(preserveLoaderId ? { loaderId: existingFrame.loaderId } : {}),
          ...(preserveConfirmedIdentity
            ? { confirmedIdentity: existingFrame.confirmedIdentity }
            : {}),
          ...(isProtected || preserveProtectedEvidence ? { hasProtectedEvidence: true } : {}),
          ...(preserveDegraded ? { identityDegraded: true } : {}),
          ...(preserveDegraded && existingFrame?.degradedReason !== undefined
            ? { degradedReason: existingFrame.degradedReason }
            : {}),
        });
      }
      return;
    }

    if (event.method === "Page.frameNavigated") {
      const params = (event.params ?? {}) as CdpFrameNavigatedParams;
      const frame = params.frame;
      if (!frame || typeof frame.id !== "string") return;

      if (!frame.parentId && !event.source.sessionId) {
        const topState = this.tabs.get(tabId);
        if (topState) {
          topState.frameIdentityRevision += 1;
        }
        if (!this.externalTopFrameNavigation) {
          this.onDocumentNavigated(tabId);
        }
        return;
      }

      const state = this.tabs.get(tabId);
      if (!state) return;
      const url = getEffectiveFrameUrl(frame);
      const loaderId =
        typeof frame.loaderId === "string" && frame.loaderId !== "" ? frame.loaderId : undefined;
      const sourceSessionId =
        typeof event.source.sessionId === "string" ? event.source.sessionId : null;
      const mappedSessionId = state.sessionIdByFrameId.get(frame.id) ?? null;
      const owningSessionId = sourceSessionId ?? mappedSessionId;

      if (owningSessionId) {
        const session = state.sessionsById.get(owningSessionId);
        if (session && frame.id === session.sessionRootFrameId) {
          const policyResult = this.evaluateFramePolicy(url, { isOopifSession: true });
          const hasExplicitParent = typeof frame.parentId === "string" && frame.parentId !== "";
          session.eventRevision += 1;
          this.bumpChildDocRevision(state, frame.id);
          this.recordAuthUrlEvent(state, frame.id, session.incarnation);
          this.recordAuthNavEvent(state, frame.id, session.incarnation, {
            url,
            hasExplicitParent,
            ...(loaderId !== undefined ? { loaderId } : {}),
          });
          if (hasExplicitParent) {
            this.recordAuthParentEvent(state, frame.id, session.incarnation);
          }
          this.purgeRefsForFrameSubtree(state, frame.id);
          session.url = url;
          session.origin = policyResult.origin;
          session.allowed = policyResult.allowed;
          session.blockedCode = policyResult.blockedCode;
          session.frameId = frame.id;
          state.sessionIdByFrameId.set(frame.id, owningSessionId);
          const existingFrame = state.framesById.get(frame.id);
          const isExplicitProtected = url.trim() !== "" && this.policy.isProtectedOriginUrl(url);
          const canClearProtected = canClearProtectedEvidence(
            url,
            isExplicitProtected,
            policyResult.allowed,
          );
          const priorProtectedEvidence =
            session.hasProtectedEvidence === true ||
            (existingFrame?.hasProtectedEvidence === true &&
              existingFrame.sessionIncarnation === session.incarnation);
          const nextHasProtectedEvidence = isExplicitProtected
            ? true
            : canClearProtected
              ? false
              : priorProtectedEvidence;
          if (isExplicitProtected) {
            this.recordProtectedObservation(state);
          }
          session.hasProtectedEvidence = nextHasProtectedEvidence;
          state.framesById.set(frame.id, {
            frameId: frame.id,
            parentFrameId: hasExplicitParent
              ? frame.parentId!
              : existingFrame?.parentFrameId ?? state.rootFrameId,
            sessionId: owningSessionId,
            sessionIncarnation: session.incarnation,
            url,
            origin: policyResult.origin,
            allowed: policyResult.allowed,
            blockedCode: policyResult.blockedCode,
            provisional: hasExplicitParent ? false : (existingFrame?.provisional ?? true),
            ...(loaderId !== undefined ? { loaderId } : {}),
            ...(nextHasProtectedEvidence ? { hasProtectedEvidence: true } : {}),
          });
          this.purgeRefsForSession(state, owningSessionId);
          return;
        }
      }

      // Same-process descendant frame (either under root or under OOPIF O).
      // Never overwrite the owning OOPIF's sessionRootFrameId, url, or origin.
      const policyResult = this.evaluateFramePolicy(url, { isOopifSession: false });
      const hasExplicitParent = typeof frame.parentId === "string" && frame.parentId !== "";
      const ownerSession = owningSessionId ? state.sessionsById.get(owningSessionId) : undefined;
      const ownerIncarnation = ownerSession ? ownerSession.incarnation : null;
      this.bumpChildDocRevision(state, frame.id);
      this.recordAuthUrlEvent(state, frame.id, ownerIncarnation);
      this.recordAuthNavEvent(state, frame.id, ownerIncarnation, {
        url,
        hasExplicitParent,
        ...(loaderId !== undefined ? { loaderId } : {}),
      });
      if (hasExplicitParent) {
        this.recordAuthParentEvent(state, frame.id, ownerIncarnation);
      }
      const existingFrame = state.framesById.get(frame.id);
      this.purgeRefsForFrameSubtree(state, frame.id);
      const ownerParent = ownerSession ? ownerSession.sessionRootFrameId : state.rootFrameId;
      const parentFrameId = hasExplicitParent
        ? frame.parentId!
        : (existingFrame?.parentFrameId ?? ownerParent);
      const provisional = hasExplicitParent
        ? false
        : existingFrame !== undefined
          ? existingFrame.provisional === true
          : true;
      const isExplicitProtected = url.trim() !== "" && this.policy.isProtectedOriginUrl(url);
      const canClearProtected = canClearProtectedEvidence(
        url,
        isExplicitProtected,
        policyResult.allowed,
      );
      const priorProtectedEvidence =
        existingFrame?.hasProtectedEvidence === true &&
        existingFrame.sessionIncarnation === ownerIncarnation;
      const nextHasProtectedEvidence = isExplicitProtected
        ? true
        : canClearProtected
          ? false
          : priorProtectedEvidence;
      if (isExplicitProtected) {
        this.recordProtectedObservation(state);
      }
      state.framesById.set(frame.id, {
        frameId: frame.id,
        parentFrameId,
        sessionId: owningSessionId,
        sessionIncarnation: ownerIncarnation,
        url,
        origin: policyResult.origin,
        allowed: policyResult.allowed,
        blockedCode: policyResult.blockedCode,
        provisional,
        ...(loaderId !== undefined ? { loaderId } : {}),
        ...(nextHasProtectedEvidence ? { hasProtectedEvidence: true } : {}),
      });
    }
  }

  private purgeRefsForSession(state: TabTargetState, sessionId: string): void {
    let changed = false;
    for (const [key, map] of state.refsByDocKey.entries()) {
      for (const [ref, entry] of map.entries()) {
        if (entry.sessionId === sessionId) {
          map.delete(ref);
          changed = true;
        }
      }
      const list = state.visibleRefListByDocKey.get(key);
      if (list) {
        const filtered = list.filter((entry) => entry.sessionId !== sessionId);
        if (filtered.length !== list.length) {
          state.visibleRefListByDocKey.set(key, filtered);
          changed = true;
        }
      }
    }
    if (changed) {
      state.snapshotPublishSeq += 1;
    }
  }

  private purgeRefsForFrame(state: TabTargetState, frameId: string): void {
    let changed = false;
    for (const [key, map] of state.refsByDocKey.entries()) {
      for (const [ref, entry] of map.entries()) {
        if (entry.frameId === frameId) {
          map.delete(ref);
          changed = true;
        }
      }
      const list = state.visibleRefListByDocKey.get(key);
      if (list) {
        const filtered = list.filter((entry) => entry.frameId !== frameId);
        if (filtered.length !== list.length) {
          state.visibleRefListByDocKey.set(key, filtered);
          changed = true;
        }
      }
    }
    if (changed) {
      state.snapshotPublishSeq += 1;
    }
  }

  private purgeRefsForFrameSubtree(state: TabTargetState, rootFrameId: string): void {
    const affectedFrames = new Set<string>([rootFrameId]);
    let added = true;
    while (added) {
      added = false;
      for (const [fId, entry] of state.framesById.entries()) {
        if (
          !affectedFrames.has(fId) &&
          entry.parentFrameId !== null &&
          affectedFrames.has(entry.parentFrameId)
        ) {
          affectedFrames.add(fId);
          added = true;
        }
      }
    }
    const affectedSessions = new Set<string>();
    for (const fId of affectedFrames) {
      const entry = state.framesById.get(fId);
      if (
        entry?.sessionId &&
        state.sessionsById.get(entry.sessionId)?.sessionRootFrameId === fId
      ) {
        affectedSessions.add(entry.sessionId);
      }
      this.purgeRefsForFrame(state, fId);
    }
    for (const sId of affectedSessions) {
      this.purgeRefsForSession(state, sId);
    }
  }

  /**
   * Clears cached frames, sessions, prepared attachment generation, ref counter,
   * persisted ref high-water mark, and element refs for a tab immediately on detach.
   */
  public onTabDetached(
    tabId: number,
    expectedAttachmentGeneration?: AttachmentGeneration,
  ): void {
    if (expectedAttachmentGeneration !== undefined) {
      const state = this.tabs.get(tabId);
      if (state) {
        if (
          (state.refCounterAttachmentGen !== null &&
            state.refCounterAttachmentGen !== expectedAttachmentGeneration) ||
          (state.preparedGeneration !== null &&
            state.preparedGeneration !== expectedAttachmentGeneration)
        ) {
          return;
        }
      }
      const trackedGen =
        state?.refCounterAttachmentGen ??
        state?.preparedGeneration ??
        this.debuggerTransport.getAttachmentGeneration(tabId);
      if (trackedGen !== undefined && trackedGen !== expectedAttachmentGeneration) {
        return;
      }
    }
    this.bumpTabNavRevision(tabId);
    const detachingState = this.tabs.get(tabId);
    if (detachingState) {
      detachingState.frameIdentityRevision += 1;
    }
    this.tabs.delete(tabId);
    if (this.persistedRefCounters.delete(tabId)) {
      void this.persistRefCounters();
    }
  }

  /**
   * Purges cached frames and element refs on top-level document navigation while
   * keeping live OOPIF `sessionsById` (owned by `Target.attachedToTarget` /
   * `Target.detachedFromTarget`) and the monotonic attachment ref counter intact.
   * Resets `preparedGeneration` and sessions only when the tab is no longer attached.
   */
  public onDocumentNavigated(tabId: number): void {
    this.bumpTabNavRevision(tabId);
    const state = this.tabs.get(tabId);
    if (!state) return;
    state.frameIdentityRevision += 1;

    state.refsByDocKey.clear();
    state.visibleRefListByDocKey.clear();
    state.snapshotPublishSeq += 1;
    state.framesById.clear();
    state.rootFrameId = null;

    if (!this.debuggerTransport.isAttached(tabId)) {
      state.preparedGeneration = null;
      state.sessionsById.clear();
      state.sessionIdByFrameId.clear();
      state.refCounterAttachmentGen = null;
      state.nextRefNum = 1;
    }
  }

  /**
   * Returns `true` when any cached frame or OOPIF session for `tabId` matches
   * the strict protected-origin set (`policy.isProtectedOriginUrl`).
   */
  public hasProtectedFrames(tabId: number): boolean {
    const state = this.tabs.get(tabId);
    if (!state) return false;
    for (const frame of state.framesById.values()) {
      if (
        frame.hasProtectedEvidence === true ||
        (frame.url !== "" && this.policy.isProtectedOriginUrl(frame.url))
      ) {
        return true;
      }
    }
    for (const session of state.sessionsById.values()) {
      if (
        session.hasProtectedEvidence === true ||
        (session.url !== "" && this.policy.isProtectedOriginUrl(session.url))
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns `true` when any tracked frame or OOPIF session for `tabId` is
   * blocked by origin policy (including placeholder or non-http schemes).
   */
  public hasBlockedFrames(tabId: number): boolean {
    const state = this.tabs.get(tabId);
    if (!state) return false;
    for (const frame of state.framesById.values()) {
      if (!frame.allowed) return true;
    }
    for (const session of state.sessionsById.values()) {
      if (!session.allowed) return true;
    }
    return false;
  }

  /**
   * Returns `true` when any tracked frame or OOPIF session for `tabId` matches
   * an explicit Layer 2 domain `block` rule.
   */
  public hasExplicitlyBlockedFrames(tabId: number): boolean {
    const isExplicitlyBlocked = this.policy.isExplicitlyBlockedUrl?.bind(this.policy);
    if (!isExplicitlyBlocked) return false;
    const state = this.tabs.get(tabId);
    if (!state) return false;
    for (const frame of state.framesById.values()) {
      if (frame.url !== "" && isExplicitlyBlocked(frame.url)) {
        return true;
      }
    }
    for (const session of state.sessionsById.values()) {
      if (session.url !== "" && isExplicitlyBlocked(session.url)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Prepares the tab, refreshes its frame tree, and verifies that the root frame
   * tree is readable and no root/child/OOPIF frame matches `policy.isProtectedOriginUrl`
   * (returning `SCREENSHOT_UNAVAILABLE`) or an explicit Layer 2 domain `block` rule
   * (returning `ACTION_DENIED_BY_POLICY` across full-page captures).
   *
   * Allowlist-absent (not explicitly blocked, not protected) iframes remain visible
   * in screenshots, as do benign `about:srcdoc`, `about:blank`, `data:`, `blob:`,
   * `javascript:`, pending, and transiently errored child frames.
   */
  public async verifyScreenshotFramePolicy(
    tabId: number,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<{ attachmentGeneration: AttachmentGeneration }> {
    throwIfAborted(signal);
    const attachmentGeneration = await this.ensureTabPrepared(tabId, signal, cdp ? { cdp } : undefined);
    const state = this.getOrCreateState(tabId);

    let rootFrame: FrameEntry;
    try {
      rootFrame = await this.refreshFrameTree(tabId, state, attachmentGeneration, signal, cdp);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        throw err;
      }
      if (
        err instanceof PolicyError &&
        (isProtectedConflictError(err) || err.protocolError.code === "STALE_ELEMENT_REF")
      ) {
        throw err;
      }
      throw new PolicyError(
        makeProtocolError(
          "SCREENSHOT_UNAVAILABLE",
          "Root frame tree could not be verified for screenshot capture.",
          "not_started",
          false,
        ),
      );
    }

    if (
      this.policy.isExplicitlyBlockedUrl?.(rootFrame.url) ||
      this.hasExplicitlyBlockedFrames(tabId)
    ) {
      throw new PolicyError(
        makeProtocolError(
          "ACTION_DENIED_BY_POLICY",
          "Tab contains an explicitly blocked frame and cannot be captured.",
          "not_started",
          false,
        ),
      );
    }

    if (!rootFrame.allowed || this.policy.isProtectedOriginUrl(rootFrame.url) || this.hasProtectedFrames(tabId)) {
      throw new PolicyError(
        makeProtocolError(
          "SCREENSHOT_UNAVAILABLE",
          "Tab contains a protected-origin frame and cannot be captured.",
          "not_started",
          false,
        ),
      );
    }

    return { attachmentGeneration };
  }

  /**
   * Attaches CDP if needed (refusing `isUserDetached` tabs) and idempotently
   * enables `Page`, `DOM`, `Accessibility`, and flattened `Target.setAutoAttach`
   * for the current `attachmentGeneration` (or `physicalAttachId` when supplied).
   */
  public async ensureTabPrepared(
    tabId: number,
    signal?: AbortSignal,
    options?: {
      cdp?: CdpPort;
      physicalAttachId?: PhysicalAttachmentId;
      ownershipToken?: OwnershipToken;
    },
  ): Promise<AttachmentGeneration> {
    throwIfAborted(signal);
    if (options?.ownershipToken !== undefined && !this.policy.isLeaseCurrent(options.ownershipToken)) {
      throw new PolicyError(
        makeProtocolError(
          "TAB_LEASE_CONFLICT",
          `Control lease for tab ${tabId} is no longer active.`,
          "not_started",
          false,
        ),
      );
    }
    const physicalAttachId =
      options?.physicalAttachId ?? this.debuggerTransport.getPhysicalAttachId?.(tabId) ?? null;
    if (this.debuggerTransport.isUserDetached?.(tabId)) {
      throw new PolicyError(
        makeProtocolError(
          "DEBUGGER_DETACHED_BY_USER",
          `Debugger was detached by the user for tab ${tabId}.`,
          "not_started",
          false,
        ),
      );
    }

    const wasAlreadyAttached = this.debuggerTransport.isAttached(tabId);
    const attachmentGeneration = await this.debuggerTransport.attach(tabId);
    if (options?.ownershipToken !== undefined && !this.policy.isLeaseCurrent(options.ownershipToken)) {
      throw new PolicyError(
        makeProtocolError(
          "TAB_LEASE_CONFLICT",
          `Control lease for tab ${tabId} is no longer active.`,
          "not_started",
          false,
        ),
      );
    }
    const state = this.getOrCreateState(tabId);
    this.ensureRefCounterForAttachment(tabId, state, attachmentGeneration);

    if (physicalAttachId !== null && state.preparedPhysicalAttachId === physicalAttachId) {
      return attachmentGeneration;
    }
    if (state.preparedGeneration === attachmentGeneration) {
      if (physicalAttachId !== null) {
        state.preparedPhysicalAttachId = physicalAttachId;
      }
      return attachmentGeneration;
    }

    if (!state.preparingPromise) {
      // Run shared prepare on the attachment-owned unscoped transport WITHOUT
      // binding a single caller's AbortSignal or scoped CDP port so one caller
      // cancelling cannot fail or abort a concurrent caller.
      const prepare = (async (): Promise<AttachmentGeneration> => {
        const rootTarget = makeTarget(tabId, null);
        await this.debuggerTransport.sendCommand(
          rootTarget,
          "Page.enable",
          undefined,
          attachmentGeneration,
        );
        await this.debuggerTransport.sendCommand(
          rootTarget,
          "DOM.enable",
          undefined,
          attachmentGeneration,
        );
        await this.debuggerTransport.sendCommand(
          rootTarget,
          "Accessibility.enable",
          undefined,
          attachmentGeneration,
        );
        if (wasAlreadyAttached) {
          await this.debuggerTransport
            .sendCommand(
              rootTarget,
              "Target.setAutoAttach",
              {
                autoAttach: false,
                waitForDebuggerOnStart: false,
                flatten: true,
              },
              attachmentGeneration,
            )
            .catch(() => undefined);
          for (const session of state.sessionsById.values()) {
            session.domainsEnabled = false;
          }
        }
        await this.debuggerTransport.sendCommand(
          rootTarget,
          "Target.setAutoAttach",
          {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
            filter: [{ type: "iframe", exclude: false }],
          },
          attachmentGeneration,
        );
        state.preparedGeneration = attachmentGeneration;
        if (physicalAttachId !== null) {
          state.preparedPhysicalAttachId = physicalAttachId;
        }
        return attachmentGeneration;
      })();

      state.preparingPromise = prepare;
      void prepare
        .finally(() => {
          if (state.preparingPromise === prepare) {
            state.preparingPromise = null;
          }
        })
        .catch(() => undefined);
    }

    return raceWithSignal(state.preparingPromise, signal);
  }

  private async ensureSessionDomainsEnabled(
    tabId: number,
    session: SessionRecord,
    attachmentGeneration: AttachmentGeneration,
    signal?: AbortSignal,
    options?: {
      forceAllowed?: boolean;
      deferMarkEnabled?: boolean;
      assertOperationValid?: () => void;
      isSessionValid?: () => boolean;
      cdp?: CdpPort;
    },
  ): Promise<"enabled" | "already_enabled" | "session_changed"> {
    const port = options?.cdp ?? this.debuggerTransport;
    const checkGuards = (): boolean => {
      options?.assertOperationValid?.();
      if (options?.isSessionValid && !options.isSessionValid()) {
        return false;
      }
      return true;
    };

    if (!checkGuards()) {
      return "session_changed";
    }
    if (!session.allowed && !options?.forceAllowed) {
      return "session_changed";
    }
    if (session.domainsEnabled) {
      return "already_enabled";
    }

    const target = makeTarget(tabId, session.sessionId);
    const commands: Array<{ method: string; params?: Record<string, unknown> }> = [
      { method: "Page.enable" },
      { method: "DOM.enable" },
      { method: "Accessibility.enable" },
      {
        method: "Target.setAutoAttach",
        params: {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
          filter: [{ type: "iframe", exclude: false }],
        },
      },
    ];

    for (const cmd of commands) {
      if (!checkGuards()) {
        return "session_changed";
      }
      try {
        await port.sendCommand(
          target,
          cmd.method,
          cmd.params,
          attachmentGeneration,
          signal,
        );
      } catch (err) {
        if (isAbortError(err) || signal?.aborted || err instanceof PolicyError) {
          throw err;
        }
        if (!checkGuards()) {
          return "session_changed";
        }
        throw err;
      }
      if (!checkGuards()) {
        return "session_changed";
      }
    }

    if (!options?.deferMarkEnabled) {
      session.domainsEnabled = true;
    }
    return "enabled";
  }

  /**
   * Re-evaluates frame allow/block policy across all prepared/tracked tabs (or
   * a specific `options.tabId`), fenced by `policyRev` so stale in-flight
   * refreshes never publish over a newer policy revision.
   */
  public async refreshFrameAllowStates(
    policyRev?: number,
    options?: { tabId?: number; signal?: AbortSignal; cdp?: CdpPort },
  ): Promise<void> {
    if (policyRev !== undefined) {
      if (this.latestPolicyRev === undefined || policyRev >= this.latestPolicyRev) {
        this.latestPolicyRev = policyRev;
      } else {
        // Older policyRev arrived late — ignore without touching live frame trees.
        return;
      }
    }
    const tabIds =
      options?.tabId !== undefined ? [options.tabId] : Array.from(this.tabs.keys());
    for (const tabId of tabIds) {
      const state = this.tabs.get(tabId);
      if (!state) continue;
      const attGen =
        this.debuggerTransport.getAttachmentGeneration(tabId) ?? state.preparedGeneration;
      if (!attGen || !this.debuggerTransport.isAttached(tabId)) continue;
      try {
        await this.refreshFrameTree(tabId, state, attGen, options?.signal, options?.cdp, policyRev);
      } catch (err) {
        if (err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF") {
          // Discard stale publication silently so newer policyRev wins cleanly.
          continue;
        }
        if (isAbortError(err) || options?.signal?.aborted) {
          throw err;
        }
      }
    }
  }

  /**
   * Rebuilds `state.framesById` from `Page.getFrameTree` on the root session and
   * every allowed OOPIF session (pruning removed frames). Fails closed if the
   * root `Page.getFrameTree` fails or returns no frame.
   */
  private refreshFrameTree(
    tabId: number,
    state: TabTargetState,
    attachmentGeneration: AttachmentGeneration,
    signal?: AbortSignal,
    cdp?: CdpPort,
    policyRev?: number,
  ): Promise<FrameEntry> {
    return this.withRefreshLock(tabId, signal, () =>
      this.refreshFrameTreeUnlocked(tabId, state, attachmentGeneration, signal, cdp, policyRev),
    );
  }

  private async refreshFrameTreeUnlocked(
    tabId: number,
    state: TabTargetState,
    attachmentGeneration: AttachmentGeneration,
    signal?: AbortSignal,
    cdp?: CdpPort,
    policyRev?: number,
  ): Promise<FrameEntry> {
    throwIfAborted(signal);
    const port = cdp ?? this.debuggerTransport;
    const startPolicyRev = policyRev ?? this.getPolicyRevision?.() ?? this.latestPolicyRev;
    if (policyRev !== undefined && (this.latestPolicyRev === undefined || policyRev >= this.latestPolicyRev)) {
      this.latestPolicyRev = policyRev;
    }

    // Snapshot object-identity sessions and orthogonal revisions BEFORE awaiting root Page.getFrameTree.
    const startSessions = new Set<SessionRecord>(state.sessionsById.values());
    const probedSessions = new Set<SessionRecord>(startSessions);
    const startEventRevBySession = new Map<SessionRecord, number>();
    const startPubRevBySession = new Map<SessionRecord, number>();
    for (const session of startSessions) {
      startEventRevBySession.set(session, session.eventRevision);
      startPubRevBySession.set(session, session.publicationRevision);
    }
    const startLifecycleSeq = state.lifecycleSeq;
    const startPubChangeRev = state.publicationChangeRevision;
    const startNavRev = this.getTabNavRevision(tabId);
    const refreshSeq = ++state.refreshCounter;

    const assertRefreshOpValid = (): void => {
      throwIfAborted(signal);
      const currentGetterPolicyRev = this.getPolicyRevision?.();
      if (
        startPolicyRev !== undefined &&
        ((currentGetterPolicyRev !== undefined && currentGetterPolicyRev !== startPolicyRev) ||
          (this.latestPolicyRev !== undefined && this.latestPolicyRev !== startPolicyRev))
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Frame tree refresh was superseded by a newer policy revision.",
            "not_started",
            true,
          ),
        );
      }
      if (
        this.debuggerTransport.getAttachmentGeneration(tabId) !== attachmentGeneration ||
        this.getTabNavRevision(tabId) !== startNavRev ||
        refreshSeq < state.lastPublishedRefreshSeq
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Frame tree refresh was superseded by a newer update.",
            "not_started",
            true,
          ),
        );
      }
    };

    assertRefreshOpValid();

    let rootTree: CdpGetFrameTreeResult;
    try {
      rootTree = await port.sendCommand<CdpGetFrameTreeResult>(
        makeTarget(tabId, null),
        "Page.getFrameTree",
        undefined,
        attachmentGeneration,
        signal,
      );
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        throw err;
      }
      throw new PolicyError(
        makeProtocolError(
          "PROTECTED_ORIGIN",
          "Unable to verify root frame tree against origin policy.",
          "not_started",
          false,
        ),
      );
    }

    if (!rootTree?.frameTree?.frame || typeof rootTree.frameTree.frame.id !== "string") {
      throw new PolicyError(
        makeProtocolError(
          "PROTECTED_ORIGIN",
          "Root frame tree is unavailable and cannot be verified against origin policy.",
          "not_started",
          false,
        ),
      );
    }

    const nextFramesById = new Map<string, StagedFrameEntry>();
    const stagedSessions = new Map<SessionRecord, StagedSessionUpdate>();
    const stagedDomainsEnabled = new Map<string, SessionRecord>();
    const completedChildProbeByFrame = new Map<string, ChildProbeEvidence>();
    const degradedFrames = new Map<string, DegradedFrameRecord>();
    const ownerStagedFrameIds = new Set<string>();

    const isProtectedUrl = (url: string): boolean =>
      url !== "" && this.policy.isProtectedOriginUrl(url);

    const treeHasProtectedUrl = (tree: CdpFrameTree | undefined): boolean => {
      if (!tree) return false;
      if (tree.frame && isProtectedUrl(getEffectiveFrameUrl(tree.frame))) return true;
      if (tree.childFrames) {
        for (const child of tree.childFrames) {
          if (treeHasProtectedUrl(child)) return true;
        }
      }
      return false;
    };

    const recordFrameTree = (
      tree: CdpFrameTree,
      parentFrameId: string | null,
      reportingSessionId: string | null,
      inheritedRoutingSessionId: string | null,
    ): StagedFrameEntry => {
      const frame = tree.frame;
      const url = getEffectiveFrameUrl(frame);
      const existingOopifSessionId = state.sessionIdByFrameId.get(frame.id) ?? null;
      const isRootFrame = parentFrameId === null && reportingSessionId === null;
      const isOopifRoot =
        existingOopifSessionId !== null ||
        (reportingSessionId !== null &&
          frame.id === state.sessionsById.get(reportingSessionId)?.sessionRootFrameId);
      const policyResult = this.evaluateFramePolicy(url, {
        isOopifSession: isOopifRoot,
        isRootFrame,
      });
      const rawRoutingSessionId =
        existingOopifSessionId !== null ? existingOopifSessionId : inheritedRoutingSessionId;
      const rawRoutingSession =
        rawRoutingSessionId !== null ? state.sessionsById.get(rawRoutingSessionId) : undefined;
      // Leave sessions attached mid-refresh (not in probedSessions) unbound here so
      // reconcileStagedFrames step 5 does not mistake a new session incarnation for
      // a same-incarnation protected->allowed conflict.
      const bindRoutingSession =
        rawRoutingSession !== undefined &&
        (probedSessions.has(rawRoutingSession) || rawRoutingSessionId === reportingSessionId);
      const frameRoutingSessionId = bindRoutingSession ? rawRoutingSessionId : null;
      const routingSession = bindRoutingSession ? rawRoutingSession : undefined;
      const loaderId =
        typeof frame.loaderId === "string" && frame.loaderId !== "" ? frame.loaderId : undefined;
      const existingStaged = nextFramesById.get(frame.id);
      const hasConfirmedParent =
        isRootFrame ||
        (typeof frame.parentId === "string" && frame.parentId !== "") ||
        existingStaged?.parentFromTree === true;

      if (
        ownerStagedFrameIds.has(frame.id) &&
        frameRoutingSessionId !== null &&
        reportingSessionId !== frameRoutingSessionId &&
        existingStaged !== undefined
      ) {
        if (!existingStaged.parentFromTree && hasConfirmedParent) {
          existingStaged.parentFrameId = frame.parentId ?? parentFrameId;
          existingStaged.parentFromTree = true;
          existingStaged.provisional = false;
        }
        const rootIsProtected = isProtectedUrl(url);
        const subtreeHasProtected = rootIsProtected || treeHasProtectedUrl(tree);
        if (subtreeHasProtected) {
          this.recordProtectedObservation(state);
        }
        if (rootIsProtected && !isProtectedUrl(existingStaged.url)) {
          existingStaged.allowed = false;
          existingStaged.blockedCode = "PROTECTED_ORIGIN";
          existingStaged.hasProtectedEvidence = true;
          if (routingSession) {
            const existingStagedSession = stagedSessions.get(routingSession);
            if (existingStagedSession) {
              stagedSessions.set(routingSession, {
                ...existingStagedSession,
                allowed: false,
                blockedCode: "PROTECTED_ORIGIN",
                hasProtectedEvidence: true,
              });
            }
          }
          const existingProbe = completedChildProbeByFrame.get(frame.id);
          if (existingProbe) {
            completedChildProbeByFrame.set(frame.id, {
              ...existingProbe,
              allowed: false,
              hasProtectedUrl: true,
            });
          }
        }
        if (!rootIsProtected && tree.childFrames) {
          for (const child of tree.childFrames) {
            if (treeHasProtectedUrl(child)) {
              recordFrameTree(child, frame.id, reportingSessionId, frameRoutingSessionId);
            }
          }
        }
        return existingStaged;
      }

      const protectedHere = isProtectedUrl(url);
      const canClearProtectedHere = canClearProtectedEvidence(
        url,
        protectedHere,
        policyResult.allowed,
      );
      const liveFrame = state.framesById.get(frame.id);
      const liveFrameIncarnation = liveFrame?.sessionIncarnation ?? null;
      const routingIncarnation = routingSession ? routingSession.incarnation : null;
      const priorProtectedHere =
        (liveFrame?.hasProtectedEvidence === true && liveFrameIncarnation === routingIncarnation) ||
        (isOopifRoot && routingSession?.hasProtectedEvidence === true);
      const nextHasProtectedEvidence = protectedHere
        ? true
        : canClearProtectedHere
          ? false
          : priorProtectedHere;
      if (protectedHere) {
        this.recordProtectedObservation(state);
      }
      const entry: StagedFrameEntry = {
        frameId: frame.id,
        parentFrameId: frame.parentId ?? parentFrameId,
        parentFromTree: hasConfirmedParent,
        sessionId: frameRoutingSessionId,
        sessionIncarnation: routingSession ? routingSession.incarnation : null,
        url,
        origin: policyResult.origin,
        allowed: policyResult.allowed,
        blockedCode: policyResult.blockedCode,
        provisional: !hasConfirmedParent,
        ...(loaderId !== undefined ? { loaderId } : {}),
        ...(nextHasProtectedEvidence ? { hasProtectedEvidence: true } : {}),
      };
      writeStagedFrame(nextFramesById, entry, {
        isProtectedUrl,
        authoritativeParent: hasConfirmedParent,
      });
      const merged = nextFramesById.get(frame.id) ?? entry;

      if (
        reportingSessionId !== null &&
        reportingSessionId === frameRoutingSessionId &&
        frame.id === state.sessionsById.get(reportingSessionId)?.sessionRootFrameId
      ) {
        ownerStagedFrameIds.add(frame.id);
      }

      // Stage SessionRecord update ONLY when reported by that session itself for its root frame.
      if (reportingSessionId !== null) {
        const reportingSession = state.sessionsById.get(reportingSessionId);
        if (reportingSession && frame.id === reportingSession.sessionRootFrameId) {
          stagedSessions.set(reportingSession, {
            url: merged.url,
            origin: merged.origin,
            allowed: merged.allowed,
            blockedCode: merged.blockedCode,
            frameId: frame.id,
            bindFrameId: frame.id,
            hasProtectedEvidence: merged.hasProtectedEvidence === true,
          });
        }
      }

      if (tree.childFrames) {
        for (const child of tree.childFrames) {
          recordFrameTree(child, frame.id, reportingSessionId, frameRoutingSessionId);
        }
      }
      return merged;
    };

    const rootFrame = recordFrameTree(rootTree.frameTree, null, null, null);

    const targetUrlById = new Map<string, string>();
    if (startSessions.size > 0) {
      const relevantTargetIds = new Set<string>();
      for (const session of state.sessionsById.values()) {
        if (session.targetId !== "") {
          relevantTargetIds.add(session.targetId);
        }
        if (session.sessionRootFrameId !== "") {
          relevantTargetIds.add(session.sessionRootFrameId);
        }
      }
      for (const session of startSessions) {
        if (session.targetId !== "") {
          relevantTargetIds.add(session.targetId);
        }
        if (session.sessionRootFrameId !== "") {
          relevantTargetIds.add(session.sessionRootFrameId);
        }
      }
      for (const fId of state.framesById.keys()) {
        relevantTargetIds.add(fId);
      }
      for (const fId of nextFramesById.keys()) {
        relevantTargetIds.add(fId);
      }
      try {
        const targets = await raceWithSignal(port.getTargets(), signal);
        if (Array.isArray(targets)) {
          let sawRelevantProtectedTarget = false;
          for (const target of targets) {
            if (
              typeof target?.id === "string" &&
              target.id !== "" &&
              typeof target?.url === "string" &&
              target.url.trim() !== ""
            ) {
              const trimmedUrl = target.url.trim();
              targetUrlById.set(target.id, trimmedUrl);
              if (
                isProtectedUrl(trimmedUrl) &&
                (relevantTargetIds.has(target.id) ||
                  Array.from(state.sessionsById.values()).some(
                    (s) => s.targetId === target.id || s.sessionRootFrameId === target.id,
                  ) ||
                  (typeof target.tabId === "number" && target.tabId === tabId))
              ) {
                sawRelevantProtectedTarget = true;
              }
            }
          }
          if (sawRelevantProtectedTarget) {
            this.recordProtectedObservation(state);
          }
        }
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) {
          throw err;
        }
      }
    }

    const syncMidLoopSession = (session: SessionRecord, effectiveStartSeq: number): void => {
      const parentSessionRootFrameId = session.parentSessionId
        ? (state.sessionsById.get(session.parentSessionId)?.sessionRootFrameId ?? null)
        : null;
      const res = reconcileLiveSession({
        session,
        rootFrameId: rootFrame.frameId,
        parentSessionRootFrameId,
        nextFramesById,
        liveFramesById: state.framesById,
        startLifecycleSeq: effectiveStartSeq,
        lastAuthUrlEventByFrame: state.lastAuthUrlEventByFrame,
        lastAuthRemovalSeqByFrame: state.lastAuthRemovalSeqByFrame,
        lastDomRemovalSeqByFrame: state.lastDomRemovalSeqByFrame,
        lastAuthParentEventByFrame: state.lastAuthParentEventByFrame,
        lastAuthNavEventByFrame: state.lastAuthNavEventByFrame,
        completedChildProbeByFrame,
        degradedFramesOut: degradedFrames,
        isProtectedUrl,
        isPlaceholderUrl,
      });
      if (res.protectedConflict) {
        throw makeProtectedConflictError(
          `Session "${session.sessionId}" URL changed from protected to allowed during refresh.`,
        );
      }
    };

    const isRefreshSessionDispatchValid = (
      session: SessionRecord,
      startEventRev: number,
      startPubRev: number,
    ): boolean =>
      state.sessionsById.get(session.sessionId) === session &&
      session.eventRevision === startEventRev &&
      !(session.publicationRevision !== startPubRev && !session.allowed);

    const probeSession = async (
      session: SessionRecord,
      startEventRev: number,
      startPubRev: number,
      useTargetSnapshot: boolean,
      effectiveStartSeq: number,
    ): Promise<void> => {
      throwIfAborted(signal);
      if (state.sessionsById.get(session.sessionId) !== session) {
        return;
      }

      const frameId = session.sessionRootFrameId;
      const existing = nextFramesById.get(frameId);
      const parentFrameId = existing?.parentFrameId ?? rootFrame.frameId;
      const liveTargetUrl = useTargetSnapshot ? (targetUrlById.get(session.targetId) ?? "") : "";

      if (!isRefreshSessionDispatchValid(session, startEventRev, startPubRev)) {
        if (liveTargetUrl !== "" && isProtectedUrl(liveTargetUrl) && !isProtectedUrl(session.url)) {
          throw makeProtectedConflictError(
            `Session "${session.sessionId}" had a protected target URL during concurrent update.`,
          );
        }
        syncMidLoopSession(session, effectiveStartSeq);
        return;
      }

      let preliminaryUrl = selectPreliminaryOopifUrl(
        existing,
        liveTargetUrl,
        session.url,
        isProtectedUrl,
        isPlaceholderUrl,
      );

      let probeStale = false;
      // Only probe Target.getTargetInfo (URL metadata only) when URL is still placeholder.
      if (
        isPlaceholderUrl(preliminaryUrl) &&
        isRefreshSessionDispatchValid(session, startEventRev, startPubRev)
      ) {
        try {
          const rootInfo = await port.sendCommand<{ targetInfo?: CdpTargetInfo }>(
            makeTarget(tabId, null),
            "Target.getTargetInfo",
            { targetId: session.targetId },
            attachmentGeneration,
            signal,
          );
          const candidateUrl =
            typeof rootInfo?.targetInfo?.url === "string" ? rootInfo.targetInfo.url.trim() : "";
          if (candidateUrl !== "" && isProtectedUrl(candidateUrl)) {
            this.recordProtectedObservation(state);
          }
          if (state.sessionsById.get(session.sessionId) !== session) {
            return;
          }
          if (!isRefreshSessionDispatchValid(session, startEventRev, startPubRev)) {
            if (candidateUrl !== "" && isProtectedUrl(candidateUrl) && !isProtectedUrl(session.url)) {
              throw makeProtectedConflictError(
                `Session "${session.sessionId}" returned a protected target URL during concurrent update.`,
              );
            }
            probeStale = true;
          } else if (candidateUrl !== "" && !isPlaceholderUrl(candidateUrl)) {
            preliminaryUrl = candidateUrl;
          }
        } catch (err) {
          if (isAbortError(err) || signal?.aborted || err instanceof PolicyError) {
            throw err;
          }
          if (state.sessionsById.get(session.sessionId) !== session) {
            return;
          }
          if (!isRefreshSessionDispatchValid(session, startEventRev, startPubRev)) {
            probeStale = true;
          }
        }
      }

      if (probeStale) {
        syncMidLoopSession(session, effectiveStartSeq);
        return;
      }

      if (
        isPlaceholderUrl(preliminaryUrl) &&
        isRefreshSessionDispatchValid(session, startEventRev, startPubRev)
      ) {
        try {
          const childInfo = await port.sendCommand<{ targetInfo?: CdpTargetInfo }>(
            makeTarget(tabId, session.sessionId),
            "Target.getTargetInfo",
            undefined,
            attachmentGeneration,
            signal,
          );
          const candidateUrl =
            typeof childInfo?.targetInfo?.url === "string" ? childInfo.targetInfo.url.trim() : "";
          if (candidateUrl !== "" && isProtectedUrl(candidateUrl)) {
            this.recordProtectedObservation(state);
          }
          if (state.sessionsById.get(session.sessionId) !== session) {
            return;
          }
          if (!isRefreshSessionDispatchValid(session, startEventRev, startPubRev)) {
            if (candidateUrl !== "" && isProtectedUrl(candidateUrl) && !isProtectedUrl(session.url)) {
              throw makeProtectedConflictError(
                `Session "${session.sessionId}" returned a protected target URL during concurrent update.`,
              );
            }
            probeStale = true;
          } else if (candidateUrl !== "") {
            preliminaryUrl = candidateUrl;
          }
        } catch (err) {
          if (isAbortError(err) || signal?.aborted || err instanceof PolicyError) {
            throw err;
          }
          if (state.sessionsById.get(session.sessionId) !== session) {
            return;
          }
          if (!isRefreshSessionDispatchValid(session, startEventRev, startPubRev)) {
            probeStale = true;
          }
        }
      }

      if (state.sessionsById.get(session.sessionId) !== session) {
        return;
      }
      if (probeStale || !isRefreshSessionDispatchValid(session, startEventRev, startPubRev)) {
        syncMidLoopSession(session, effectiveStartSeq);
        return;
      }

      const buildResponseContradictionInput = (
        session: SessionRecord,
        frameId: string,
        existing: StagedFrameEntry | undefined,
        probe: ChildProbeEvidence,
        effectiveStartSeq: number,
      ) => {
        const liveFrame = state.framesById.get(frameId);
        const stagedParentId = existing?.parentFromTree === true ? existing.parentFrameId : null;
        const liveParentId =
          liveFrame !== undefined && liveFrame.provisional !== true
            ? liveFrame.parentFrameId
            : null;
        const navAuth = resolveNavAuthority(
          state.lastAuthNavEventByFrame.get(frameId),
          state.lastAuthUrlEventByFrame.get(frameId),
          state.lastAuthParentEventByFrame.get(frameId),
          frameId,
          session.incarnation,
          effectiveStartSeq,
          session.url,
          state.lastAuthRemovalSeqByFrame,
          state.lastDomRemovalSeqByFrame,
        );
        return {
          liveFrame,
          navAuth,
          input: {
            probe,
            liveSessionUrl: session.url,
            liveSessionAllowed: session.allowed,
            stagedParentId,
            liveParentId,
            stagedLoaderId: existing?.loaderId,
            liveLoaderId: liveFrame?.loaderId ?? liveFrame?.confirmedIdentity?.loaderId,
            stagedUrl: existing?.url,
            liveUrl: liveFrame?.url || session.url,
            navUrlAuthoritative: navAuth.urlAuthoritative,
            navParentAuthoritative: navAuth.parentAuthoritative,
            phase: "response_time" as const,
            isProtectedUrl,
            isPlaceholderUrl,
          },
        };
      };

      const priorProtectedForSession = (session: SessionRecord, fId: string): boolean =>
        session.hasProtectedEvidence === true ||
        (state.framesById.get(fId)?.sessionIncarnation === session.incarnation &&
          state.framesById.get(fId)?.hasProtectedEvidence === true);

      const preliminaryPolicy = this.evaluateFramePolicy(preliminaryUrl, { isOopifSession: true });
      stagedSessions.set(session, {
        url: preliminaryUrl,
        origin: preliminaryPolicy.origin,
        allowed: preliminaryPolicy.allowed,
        blockedCode: preliminaryPolicy.blockedCode,
        frameId,
      });

      if (!preliminaryPolicy.allowed) {
        const prelimProtected = isProtectedUrl(preliminaryUrl);
        if (prelimProtected) {
          this.recordProtectedObservation(state);
        }
        const carryProtected = priorProtectedForSession(session, frameId) || prelimProtected;
        completedChildProbeByFrame.set(
          frameId,
          normalizeChildProbeEvidence({
            sessionIncarnation: session.incarnation,
            preliminaryUrl,
            preliminaryHasProtectedUrl: prelimProtected,
            subtreeValid: false,
            returnedFrame: undefined,
            returnedUrl: "",
            returnedAllowed: false,
            treeHasProtectedUrl: false,
            overrideOutcome: "policy_blocked",
          }),
        );
        writeStagedFrame(
          nextFramesById,
          {
            frameId,
            parentFrameId,
            parentFromTree: false,
            sessionId: session.sessionId,
            sessionIncarnation: session.incarnation,
            url: preliminaryUrl,
            origin: preliminaryPolicy.origin,
            allowed: false,
            blockedCode: preliminaryPolicy.blockedCode,
            provisional: existing?.provisional ?? state.framesById.get(frameId)?.provisional ?? true,
            ...(carryProtected ? { hasProtectedEvidence: true } : {}),
          },
          { isProtectedUrl, authoritativeParent: false },
        );
        if (carryProtected) {
          stagedSessions.set(session, {
            url: preliminaryUrl,
            origin: preliminaryPolicy.origin,
            allowed: false,
            blockedCode: preliminaryPolicy.blockedCode,
            frameId,
            hasProtectedEvidence: true,
          });
        }
        return;
      }

      assertRefreshOpValid();

      try {
        const enableResult = await this.ensureSessionDomainsEnabled(
          tabId,
          session,
          attachmentGeneration,
          signal,
          {
            forceAllowed: true,
            deferMarkEnabled: true,
            assertOperationValid: assertRefreshOpValid,
            isSessionValid: () => isRefreshSessionDispatchValid(session, startEventRev, startPubRev),
            cdp: port,
          },
        );
        if (enableResult === "session_changed") {
          if (state.sessionsById.get(session.sessionId) === session) {
            syncMidLoopSession(session, effectiveStartSeq);
          }
          return;
        }
        assertRefreshOpValid();
        if (state.sessionsById.get(session.sessionId) !== session) {
          return;
        }
        if (!isRefreshSessionDispatchValid(session, startEventRev, startPubRev)) {
          syncMidLoopSession(session, effectiveStartSeq);
          return;
        }
        if (enableResult === "enabled") {
          stagedDomainsEnabled.set(session.sessionId, session);
        }
        const childTree = await port.sendCommand<CdpGetFrameTreeResult>(
          makeTarget(tabId, session.sessionId),
          "Page.getFrameTree",
          undefined,
          attachmentGeneration,
          signal,
        );
        const hasProtected = treeHasProtectedUrl(childTree?.frameTree);
        if (hasProtected) {
          this.recordProtectedObservation(state);
        }
        if (state.sessionsById.get(session.sessionId) !== session) {
          return;
        }
        const returnedFrame = childTree?.frameTree?.frame;
        const subtreeValid = validateChildSubtreeIds(
          childTree?.frameTree,
          frameId,
          rootFrame.frameId,
          nextFramesById,
        );
        const returnedUrl = returnedFrame ? getEffectiveFrameUrl(returnedFrame) : "";
        const returnedPolicy = returnedFrame
          ? this.evaluateFramePolicy(returnedUrl, { isOopifSession: true })
          : undefined;
        const returnedParent =
          typeof returnedFrame?.parentId === "string" && returnedFrame.parentId !== ""
            ? returnedFrame.parentId
            : null;
        const returnedLoader =
          typeof returnedFrame?.loaderId === "string" && returnedFrame.loaderId !== ""
            ? returnedFrame.loaderId
            : undefined;
        const probe = normalizeChildProbeEvidence({
          sessionIncarnation: session.incarnation,
          preliminaryUrl,
          preliminaryHasProtectedUrl: isProtectedUrl(preliminaryUrl),
          subtreeValid,
          returnedFrame,
          returnedUrl,
          returnedAllowed: returnedPolicy?.allowed ?? false,
          treeHasProtectedUrl: hasProtected,
        });
        if (probe.hasProtectedUrl && !hasProtected) {
          this.recordProtectedObservation(state);
        }

        if (!isRefreshSessionDispatchValid(session, startEventRev, startPubRev)) {
          if (returnedFrame !== undefined && !subtreeValid) {
            if (probe.hasProtectedUrl || priorProtectedForSession(session, frameId)) {
              throw makeProtectedConflictError(
                `Session "${session.sessionId}" returned invalid subtree frame IDs with protected evidence after concurrent update.`,
              );
            }
            recordDegradedFrame(degradedFrames, frameId, session.incarnation, "invalid_subtree");
            completedChildProbeByFrame.set(frameId, probe);
            syncMidLoopSession(session, effectiveStartSeq);
            return;
          }
          const ctx = buildResponseContradictionInput(
            session,
            frameId,
            existing,
            probe,
            effectiveStartSeq,
          );
          if (hasChildProbeContradiction(ctx.input)) {
            if (probe.hasProtectedUrl || priorProtectedForSession(session, frameId)) {
              throw makeProtectedConflictError(
                `Session "${session.sessionId}" returned contradictory protected frame state after concurrent update.`,
              );
            }
            recordDegradedFrame(
              degradedFrames,
              frameId,
              session.incarnation,
              returnedFrame === undefined ? "missing_frame" : "probe_contradiction",
            );
            completedChildProbeByFrame.set(frameId, probe);
            syncMidLoopSession(session, effectiveStartSeq);
            return;
          }
          completedChildProbeByFrame.set(frameId, probe);
          if (
            !ctx.navAuth.urlAuthoritative &&
            subtreeValid &&
            childTree?.frameTree !== undefined &&
            returnedPolicy !== undefined &&
            returnedPolicy.allowed &&
            session.allowed
          ) {
            const isSpaFastPath =
              ctx.liveFrame?.provisional === true &&
              ctx.liveFrame.loaderId === undefined &&
              returnedLoader !== undefined &&
              ctx.liveFrame.confirmedIdentity?.loaderId === returnedLoader &&
              returnedFrame !== undefined &&
              stripUrlFragment(returnedUrl) === stripUrlFragment(session.url) &&
              (returnedParent !== null || existing?.parentFromTree === true);
            if (isSpaFastPath) {
              const confirmedParentId = returnedParent ?? existing?.parentFrameId ?? parentFrameId;
              recordFrameTree(
                childTree.frameTree,
                confirmedParentId,
                session.sessionId,
                session.sessionId,
              );
            } else if (childTree.frameTree.childFrames && childTree.frameTree.childFrames.length > 0) {
              const incomingDirectChildIds = new Set<string>();
              for (const child of childTree.frameTree.childFrames) {
                if (typeof child.frame?.id === "string" && child.frame.id !== "") {
                  incomingDirectChildIds.add(child.frame.id);
                }
                recordFrameTree(child, frameId, session.sessionId, session.sessionId);
              }
              for (const [fId, stagedEntry] of Array.from(nextFramesById.entries())) {
                if (
                  stagedEntry.parentFrameId === frameId &&
                  stagedEntry.sessionId === session.sessionId &&
                  !ownerStagedFrameIds.has(fId) &&
                  !incomingDirectChildIds.has(fId)
                ) {
                  nextFramesById.delete(fId);
                }
              }
            }
          }
          syncMidLoopSession(session, effectiveStartSeq);
          return;
        }
        completedChildProbeByFrame.set(frameId, probe);
        if (subtreeValid && childTree?.frameTree && returnedPolicy !== undefined) {
          recordFrameTree(childTree.frameTree, parentFrameId, session.sessionId, session.sessionId);
        } else {
          const carryProtected = priorProtectedForSession(session, frameId) || probe.hasProtectedUrl;
          writeStagedFrame(
            nextFramesById,
            {
              frameId,
              parentFrameId,
              parentFromTree: false,
              sessionId: session.sessionId,
              sessionIncarnation: session.incarnation,
              url: preliminaryUrl,
              origin: "opaque",
              allowed: false,
              blockedCode: "PROTECTED_ORIGIN",
              provisional:
                existing?.provisional ?? state.framesById.get(frameId)?.provisional ?? true,
              ...(carryProtected ? { hasProtectedEvidence: true } : {}),
            },
            { isProtectedUrl, authoritativeParent: false },
          );
          const merged = nextFramesById.get(frameId)!;
          stagedSessions.set(session, {
            url: merged.url,
            origin: merged.origin,
            allowed: false,
            blockedCode: merged.blockedCode ?? "PROTECTED_ORIGIN",
            frameId,
            ...(carryProtected ? { hasProtectedEvidence: true } : {}),
          });
        }
      } catch (err) {
        if (isAbortError(err) || signal?.aborted || err instanceof PolicyError) {
          throw err;
        }
        if (state.sessionsById.get(session.sessionId) !== session) {
          return;
        }
        const prelimProtected = isProtectedUrl(preliminaryUrl);
        if (prelimProtected) {
          this.recordProtectedObservation(state);
        }
        const commandFailedProbe = normalizeChildProbeEvidence({
          sessionIncarnation: session.incarnation,
          preliminaryUrl,
          preliminaryHasProtectedUrl: prelimProtected,
          subtreeValid: false,
          returnedFrame: undefined,
          returnedUrl: "",
          returnedAllowed: false,
          treeHasProtectedUrl: false,
          overrideOutcome: "command_failed",
        });
        completedChildProbeByFrame.set(frameId, commandFailedProbe);
        if (!isRefreshSessionDispatchValid(session, startEventRev, startPubRev)) {
          const ctx = buildResponseContradictionInput(
            session,
            frameId,
            existing,
            commandFailedProbe,
            effectiveStartSeq,
          );
          if (hasChildProbeContradiction(ctx.input)) {
            if (
              commandFailedProbe.hasProtectedUrl ||
              priorProtectedForSession(session, frameId)
            ) {
              throw makeProtectedConflictError(
                `Session "${session.sessionId}" failed frame probe with protected evidence after concurrent update.`,
              );
            }
            recordDegradedFrame(degradedFrames, frameId, session.incarnation, "command_failed");
            syncMidLoopSession(session, effectiveStartSeq);
            return;
          }
          syncMidLoopSession(session, effectiveStartSeq);
          return;
        }
        const carryProtected = priorProtectedForSession(session, frameId) || commandFailedProbe.hasProtectedUrl;
        writeStagedFrame(
          nextFramesById,
          {
            frameId,
            parentFrameId,
            parentFromTree: false,
            sessionId: session.sessionId,
            sessionIncarnation: session.incarnation,
            url: preliminaryUrl,
            origin: "opaque",
            allowed: false,
            blockedCode: "CDP_COMMAND_FAILED",
            provisional:
              existing?.provisional ?? state.framesById.get(frameId)?.provisional ?? true,
            ...(carryProtected ? { hasProtectedEvidence: true } : {}),
          },
          { isProtectedUrl, authoritativeParent: false },
        );
        const merged = nextFramesById.get(frameId)!;
        stagedSessions.set(session, {
          url: merged.url,
          origin: merged.origin,
          allowed: false,
          blockedCode: merged.blockedCode ?? "CDP_COMMAND_FAILED",
          frameId,
          ...(carryProtected ? { hasProtectedEvidence: true } : {}),
        });
      }
    };

    const probeStartSeqBySession = new Map<SessionRecord, number>();

    for (const session of startSessions) {
      await probeSession(
        session,
        startEventRevBySession.get(session) ?? session.eventRevision,
        startPubRevBySession.get(session) ?? session.publicationRevision,
        true,
        startLifecycleSeq,
      );
    }

    // Bounded single extra pass for newly attached OOPIFs lacking a tree-confirmed parent.
    const extraSessions = Array.from(state.sessionsById.values()).filter(
      (s) => !startSessions.has(s) && nextFramesById.get(s.sessionRootFrameId)?.parentFromTree !== true,
    );
    for (const session of extraSessions) {
      const extraEventRev = session.eventRevision;
      const extraPubRev = session.publicationRevision;
      const extraStartSeq = state.lifecycleSeq;
      probedSessions.add(session);
      startEventRevBySession.set(session, extraEventRev);
      startPubRevBySession.set(session, extraPubRev);
      probeStartSeqBySession.set(session, extraStartSeq);
      await probeSession(session, extraEventRev, extraPubRev, false, extraStartSeq);
    }

    // Reconcile staged frames against live sessions and monotonic lifecycleSeq.
    const reconcileResult = reconcileStagedFrames({
      rootFrameId: rootFrame.frameId,
      nextFramesById,
      liveFramesById: state.framesById,
      sessionsById: state.sessionsById,
      startSessions: probedSessions,
      startEventRevBySession,
      startLifecycleSeq,
      probeStartSeqBySession,
      lastSwapSeqByFrame: state.lastSwapSeqByFrame,
      lastAuthUrlEventByFrame: state.lastAuthUrlEventByFrame,
      lastAuthRemovalSeqByFrame: state.lastAuthRemovalSeqByFrame,
      lastDomRemovalSeqByFrame: state.lastDomRemovalSeqByFrame,
      lastAuthParentEventByFrame: state.lastAuthParentEventByFrame,
      lastAuthNavEventByFrame: state.lastAuthNavEventByFrame,
      completedChildProbeByFrame,
      degradedFramesOut: degradedFrames,
      isProtectedUrl,
      isPlaceholderUrl,
    });
    if (reconcileResult.protectedConflict) {
      const message =
        reconcileResult.conflictReason === "protected"
          ? "Protected-origin frame conflicted with concurrent navigation during refresh."
          : "Frame state conflicted with a concurrent update during refresh.";
      throw makeProtectedConflictError(message);
    }

    // Apply all accumulated non-protected degradation markers before validation & commit.
    applyDegradedFlagsToStagedFrames(nextFramesById, degradedFrames, state.framesById);

    // Ancestry & owning-session validation pass using staged session verdicts.
    const validatedMemo = new Map<string, { allowed: boolean; blockedCode?: ErrorCode }>();
    const validateEntry = (
      fId: string,
      stack: Set<string>,
    ): { allowed: boolean; blockedCode?: ErrorCode } => {
      const cached = validatedMemo.get(fId);
      if (cached) return cached;
      if (stack.has(fId)) {
        return { allowed: false, blockedCode: "PROTECTED_ORIGIN" };
      }
      const entry = nextFramesById.get(fId);
      if (!entry) {
        return { allowed: false, blockedCode: "PROTECTED_ORIGIN" };
      }
      if (!entry.allowed) {
        const res = { allowed: false, blockedCode: entry.blockedCode ?? "PROTECTED_ORIGIN" };
        validatedMemo.set(fId, res);
        return res;
      }
      if (entry.sessionId !== null) {
        const owningSession = state.sessionsById.get(entry.sessionId);
        if (!owningSession || owningSession.incarnation !== entry.sessionIncarnation) {
          entry.allowed = false;
          entry.blockedCode = "PROTECTED_ORIGIN";
          const res: { allowed: boolean; blockedCode?: ErrorCode } = {
            allowed: false,
            blockedCode: "PROTECTED_ORIGIN",
          };
          validatedMemo.set(fId, res);
          return res;
        }
        const isCurrentUnchanged =
          probedSessions.has(owningSession) &&
          owningSession.eventRevision === startEventRevBySession.get(owningSession);
        const stagedVerdict = isCurrentUnchanged ? stagedSessions.get(owningSession) : undefined;
        const effectiveAllowed = stagedVerdict ? stagedVerdict.allowed : owningSession.allowed;
        const effectiveBlockedCode = stagedVerdict
          ? stagedVerdict.blockedCode
          : owningSession.blockedCode;
        if (!effectiveAllowed) {
          const code = effectiveBlockedCode ?? "PROTECTED_ORIGIN";
          entry.allowed = false;
          entry.blockedCode = code;
          const res = { allowed: false, blockedCode: code };
          validatedMemo.set(fId, res);
          return res;
        }
      }
      if (fId === rootFrame.frameId) {
        const res = { allowed: true };
        validatedMemo.set(fId, res);
        return res;
      }
      if (entry.parentFrameId === null) {
        entry.allowed = false;
        entry.blockedCode = "PROTECTED_ORIGIN";
        const res: { allowed: boolean; blockedCode?: ErrorCode } = {
          allowed: false,
          blockedCode: "PROTECTED_ORIGIN",
        };
        validatedMemo.set(fId, res);
        return res;
      }
      stack.add(fId);
      const parentRes = validateEntry(entry.parentFrameId, stack);
      stack.delete(fId);
      if (!parentRes.allowed) {
        entry.allowed = false;
        entry.blockedCode = parentRes.blockedCode ?? "PROTECTED_ORIGIN";
        const res = { allowed: false, blockedCode: entry.blockedCode };
        validatedMemo.set(fId, res);
        return res;
      }
      const res = { allowed: true };
      validatedMemo.set(fId, res);
      return res;
    };
    for (const fId of nextFramesById.keys()) {
      validateEntry(fId, new Set());
    }

    // Final publication fence: discard ALL staged state and throw if superseded/detached/navigated
    // or if an incompatible publication happened concurrently.
    assertRefreshOpValid();
    if (
      state.publicationChangeRevision !== startPubChangeRev &&
      !isStagedEquivalentToLive(
        state.framesById,
        state.sessionsById,
        nextFramesById,
        stagedSessions,
        startEventRevBySession,
      )
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Frame tree refresh conflicted with a concurrent publication.",
          "not_started",
          true,
        ),
      );
    }

    // Commit atomically (synchronous, zero awaits).
    const prevFramesById = state.framesById;
    state.lastPublishedRefreshSeq = refreshSeq;
    state.rootFrameId = rootFrame.frameId;
    for (const [sId, stagedSession] of stagedDomainsEnabled.entries()) {
      if (state.sessionsById.get(sId) === stagedSession) {
        stagedSession.domainsEnabled = true;
      }
    }
    let anySessionChanged = false;
    for (const [session, staged] of stagedSessions.entries()) {
      if (
        state.sessionsById.get(session.sessionId) === session &&
        session.eventRevision === startEventRevBySession.get(session)
      ) {
        const prevRootFrame = prevFramesById.get(staged.frameId);
        const nextRootFrame = nextFramesById.get(staged.frameId);
        const prevEffectiveLoader =
          prevRootFrame?.loaderId ?? prevRootFrame?.confirmedIdentity?.loaderId;
        const prevEffectiveParent =
          prevRootFrame?.provisional === true
            ? (prevRootFrame.confirmedIdentity?.parentFrameId ?? prevRootFrame.parentFrameId)
            : prevRootFrame?.parentFrameId;
        const sameConfirmedLoader =
          prevRootFrame !== undefined &&
          nextRootFrame !== undefined &&
          prevEffectiveLoader !== undefined &&
          nextRootFrame.loaderId !== undefined &&
          prevEffectiveLoader === nextRootFrame.loaderId &&
          prevRootFrame.origin === nextRootFrame.origin &&
          prevRootFrame.allowed &&
          nextRootFrame.allowed &&
          prevRootFrame.sessionId === session.sessionId &&
          nextRootFrame.sessionId === session.sessionId &&
          prevRootFrame.sessionIncarnation === session.incarnation &&
          nextRootFrame.sessionIncarnation === session.incarnation &&
          prevEffectiveParent === nextRootFrame.parentFrameId &&
          nextRootFrame.provisional !== true;
        const sessionInvalidatesRefs =
          session.origin !== staged.origin ||
          session.allowed !== staged.allowed ||
          session.frameId !== staged.frameId ||
          (stripUrlFragment(session.url) !== stripUrlFragment(staged.url) && !sameConfirmedLoader);
        const sessionChanged =
          sessionInvalidatesRefs ||
          session.url !== staged.url ||
          session.blockedCode !== staged.blockedCode ||
          (session.hasProtectedEvidence === true) !== (staged.hasProtectedEvidence === true);
        session.url = staged.url;
        session.origin = staged.origin;
        session.allowed = staged.allowed;
        session.blockedCode = staged.blockedCode;
        session.frameId = staged.frameId;
        session.hasProtectedEvidence = staged.hasProtectedEvidence === true;
        if (sessionChanged) {
          session.publicationRevision += 1;
          anySessionChanged = true;
        }
        if (staged.bindFrameId) {
          state.sessionIdByFrameId.set(staged.bindFrameId, session.sessionId);
        }
        if (sessionInvalidatesRefs) {
          this.purgeRefsForFrameSubtree(state, staged.frameId);
          this.purgeRefsForSession(state, session.sessionId);
        }
      }
    }

    const committedFramesById = new Map<string, FrameEntry>();
    for (const [fId, staged] of nextFramesById.entries()) {
      const plain: FrameEntry = {
        frameId: staged.frameId,
        parentFrameId: staged.parentFrameId,
        sessionId: staged.sessionId,
        sessionIncarnation: staged.sessionIncarnation,
        url: staged.url,
        origin: staged.origin,
        allowed: staged.allowed,
        ...(staged.blockedCode !== undefined ? { blockedCode: staged.blockedCode } : {}),
        ...(staged.loaderId !== undefined ? { loaderId: staged.loaderId } : {}),
        ...(staged.provisional !== undefined ? { provisional: staged.provisional } : {}),
        ...(staged.hasProtectedEvidence ? { hasProtectedEvidence: true } : {}),
        ...(staged.identityDegraded ? { identityDegraded: true } : {}),
        ...(staged.identityDegraded && staged.degradedReason !== undefined
          ? { degradedReason: staged.degradedReason }
          : {}),
      };
      committedFramesById.set(fId, stampConfirmedIdentity(prevFramesById.get(fId), plain));
    }

    const diff = computeFrameCommitDiff(prevFramesById, committedFramesById, isPlaceholderUrl);
    for (const fId of diff.changedFrameIds) {
      this.bumpChildDocRevision(state, fId);
    }
    for (const fId of diff.invalidatedRefFrameIds) {
      this.purgeRefsForFrame(state, fId);
    }
    if (anySessionChanged || diff.anyTopologyOrContentChange) {
      state.publicationChangeRevision += 1;
      state.frameIdentityRevision += 1;
    }

    state.framesById = committedFramesById;
    return committedFramesById.get(rootFrame.frameId) ?? {
      frameId: rootFrame.frameId,
      parentFrameId: rootFrame.parentFrameId,
      sessionId: rootFrame.sessionId,
      sessionIncarnation: rootFrame.sessionIncarnation,
      url: rootFrame.url,
      origin: rootFrame.origin,
      allowed: rootFrame.allowed,
      ...(rootFrame.blockedCode !== undefined ? { blockedCode: rootFrame.blockedCode } : {}),
      ...(rootFrame.loaderId !== undefined ? { loaderId: rootFrame.loaderId } : {}),
      ...(rootFrame.provisional !== undefined ? { provisional: rootFrame.provisional } : {}),
    };
  }

  private async indexSessionDom(
    tabId: number,
    sessionId: string | null,
    defaultFrameId: string,
    attachmentGeneration: AttachmentGeneration,
    state: TabTargetState,
    iframeBackendByFrameId: Map<string, IframeLocator>,
    openShadowNodes: IndexedDomNode[],
    domByBackendId: Map<number, IndexedDomNode>,
    signal?: AbortSignal,
    cdp?: CdpPort,
    options?: { collectShadowMetadata?: boolean },
  ): Promise<void> {
    throwIfAborted(signal);
    const collectShadowMetadata = options?.collectShadowMetadata === true;
    const port = cdp ?? this.debuggerTransport;
    const startOwnerSession = sessionId !== null ? state.sessionsById.get(sessionId) : undefined;
    const ownerSessionIncarnation = startOwnerSession ? startOwnerSession.incarnation : null;
    const preDocFrames = new Map<string, AncestorFrameDependency>();
    for (const [fId, frame] of state.framesById.entries()) {
      preDocFrames.set(fId, {
        frameId: frame.frameId,
        parentFrameId: frame.parentFrameId,
        sessionId: frame.sessionId,
        sessionIncarnation: frame.sessionIncarnation,
        childDocRev: state.childDocRevisionByFrame.get(fId) ?? 0,
      });
    }
    const collectPreDocAncestorDeps = (startFrameId: string): AncestorFrameDependency[] => {
      if (!preDocFrames.has(startFrameId)) {
        return this.collectAncestorFrameDeps(state, startFrameId);
      }
      const deps: AncestorFrameDependency[] = [];
      const visited = new Set<string>();
      let cur: string | null = startFrameId;
      while (cur !== null) {
        if (visited.has(cur)) break;
        visited.add(cur);
        const entry = preDocFrames.get(cur);
        if (!entry) break;
        deps.push(entry);
        cur = entry.parentFrameId;
      }
      return deps;
    };
    const docRes = await port.sendCommand<CdpGetDocumentResult>(
      makeTarget(tabId, sessionId),
      "DOM.getDocument",
      { depth: -1, pierce: true },
      attachmentGeneration,
      signal,
    );
    if (!docRes?.root) return;
    if (sessionId !== null) {
      const currentOwnerSession = state.sessionsById.get(sessionId);
      if (
        !startOwnerSession ||
        currentOwnerSession !== startOwnerSession ||
        currentOwnerSession.incarnation !== ownerSessionIncarnation
      ) {
        return;
      }
    }

    interface SlotPropagationFlags {
      hidden: WeakSet<CdpDomNode>;
      modal: WeakSet<CdpDomNode>;
      status: WeakSet<CdpDomNode>;
    }
    const createSlotFlags = (): SlotPropagationFlags => ({
      hidden: new WeakSet<CdpDomNode>(),
      modal: new WeakSet<CdpDomNode>(),
      status: new WeakSet<CdpDomNode>(),
    });
    const hostLabelByNode = collectShadowMetadata ? new Map<CdpDomNode, string>() : undefined;
    const rootScopeInfo = collectShadowMetadata ? buildShadowScopeInfo(docRes.root) : undefined;
    const walk = (
      node: CdpDomNode,
      currentFrameId: string,
      inOpenShadowRoot: boolean,
      inHiddenSubtree: boolean,
      inSensitiveSubtree: boolean,
      inModalSubtree: boolean,
      inStatusSubtree: boolean,
      depth: number,
      slotFlags: SlotPropagationFlags,
      scopeNodesById?: ReadonlyMap<string, CdpDomNode>,
      excludedLabelIds?: ReadonlySet<string>,
      hostLightChildren?: ReadonlyArray<CdpDomNode>,
      slotOwnershipMap?: SlotOwnershipMap,
    ): void => {
      const attrs = parseAttributes(node.attributes);
      const nodeName = node.nodeName ?? "";
      const tag = nodeName.toUpperCase();

      if (tag === "IFRAME" || tag === "FRAME") {
        const targetFrameId =
          typeof node.frameId === "string" && node.frameId !== "" ? node.frameId : null;
        if (targetFrameId) {
          iframeBackendByFrameId.set(targetFrameId, {
            sessionId,
            sessionIncarnation: ownerSessionIncarnation,
            parentFrameId: currentFrameId,
            backendNodeId: typeof node.backendNodeId === "number" ? node.backendNodeId : null,
            nodeId: node.nodeId,
            ancestorFrames: collectPreDocAncestorDeps(currentFrameId),
          });
        }
      }

      const frameEntry = state.framesById.get(currentFrameId);
      if (!frameEntry || !frameEntry.allowed || frameEntry.identityDegraded === true) {
        return;
      }

      const nextHiddenSubtree =
        inHiddenSubtree ||
        slotFlags.hidden.has(node) ||
        isElementHiddenByAttrs(attrs) ||
        isClosedDialogElement(tag, attrs);
      const isOverlay = isOverlayElement(nodeName, attrs);
      const nextSensitiveSubtree = inSensitiveSubtree || isSensitiveInputAttrs(nodeName, attrs);
      const attrRole = collectShadowMetadata ? (attrs.role ?? "").trim().toLowerCase() : "";
      const nextModalSubtree =
        collectShadowMetadata &&
        !nextHiddenSubtree &&
        (inModalSubtree ||
          slotFlags.modal.has(node) ||
          isActiveModalDomElement(tag, attrRole, attrs, nextHiddenSubtree));
      let statusLabel = "";
      if (
        collectShadowMetadata &&
        !nextHiddenSubtree &&
        !nextModalSubtree &&
        !inStatusSubtree &&
        !slotFlags.status.has(node)
      ) {
        if (NAMED_STATUS_LANDMARK_ROLES.has(attrRole)) {
          const ariaLabel = attrs["aria-label"]?.trim() ?? "";
          if (ariaLabel !== "") {
            statusLabel = ariaLabel;
          } else {
            const labelledByText = attrs["aria-labelledby"]?.trim()
              ? extractAriaLabelledByText(node, {
                  scopeNodesById,
                  hostLightChildren,
                  slotOwnershipMap,
                })
              : "";
            statusLabel = firstNonEmptyTrimmed(labelledByText, attrs.title);
          }
        } else {
          statusLabel = firstNonEmptyTrimmed(attrs["aria-label"], attrs.title);
        }
      }
      const nextStatusSubtree =
        collectShadowMetadata &&
        !nextHiddenSubtree &&
        !nextModalSubtree &&
        (inStatusSubtree || slotFlags.status.has(node) || isStatusLandmark(attrRole, statusLabel));
      if (tag === "SLOT" && slotOwnershipMap) {
        const assigned = slotOwnershipMap.get(node);
        if (assigned) {
          for (const lightChild of assigned) {
            if (nextHiddenSubtree) slotFlags.hidden.add(lightChild);
            else if (nextModalSubtree) slotFlags.modal.add(lightChild);
            else if (nextStatusSubtree) slotFlags.status.add(lightChild);
          }
        }
      }
      let hostLabel: string | undefined;
      if (collectShadowMetadata && hostLabelByNode && !isOverlay && !nextSensitiveSubtree) {
        const inheritedHostLabel = hostLabelByNode.get(node);
        if (
          inheritedHostLabel &&
          (tag === "BUTTON" || attrRole === "button") &&
          !hasOwnButtonLabel(node, attrs, scopeNodesById, hostLightChildren, slotOwnershipMap)
        ) {
          hostLabel = inheritedHostLabel;
        }
        if (tag.includes("-") && tag.endsWith("-BUTTON")) {
          const hostOwnLabel = firstNonEmptyTrimmed(attrs["aria-label"], attrs.title);
          if (hostOwnLabel !== "") {
            const innerButton = findIconButtonHostTarget(node);
            if (innerButton) {
              hostLabelByNode.set(innerButton, hostOwnLabel);
            }
          }
        }
      }
      const indexed: IndexedDomNode = {
        nodeId: node.nodeId,
        backendNodeId: typeof node.backendNodeId === "number" ? node.backendNodeId : null,
        nodeName,
        frameId: currentFrameId,
        attributes: attrs,
        inOpenShadowRoot,
        inHiddenSubtree: nextHiddenSubtree,
        ...(isOverlay ? { inOverlay: true } : {}),
        ...(nextModalSubtree ? { inModalSubtree: true } : {}),
        ...(nextStatusSubtree ? { inStatusSubtree: true } : {}),
        ...(hostLabel ? { hostLabel } : {}),
        depth,
        node,
        ...(collectShadowMetadata && scopeNodesById ? { scopeNodesById } : {}),
        ...(collectShadowMetadata && excludedLabelIds && excludedLabelIds.size > 0
          ? { excludedLabelIds }
          : {}),
        ...(collectShadowMetadata && hostLightChildren ? { hostLightChildren } : {}),
        ...(collectShadowMetadata && slotOwnershipMap ? { slotOwnershipMap } : {}),
      };
      if (indexed.backendNodeId !== null) {
        domByBackendId.set(indexed.backendNodeId, indexed);
      }
      if (isOverlay) {
        // Record host in domByBackendId so AX tree skips it, and never descend into overlay.
        return;
      }
      const isElement =
        node.nodeType === 1 ||
        (node.nodeType === undefined && nodeName !== "" && !nodeName.startsWith("#"));
      if (inOpenShadowRoot && isElement && !nextSensitiveSubtree) {
        openShadowNodes.push(indexed);
      }

      if (node.shadowRoots) {
        for (const shadowRoot of node.shadowRoots) {
          // Only pierce explicit open shadow roots (skip closed & user-agent).
          if (shadowRoot.shadowRootType !== "open") continue;
          const innerScopeInfo = collectShadowMetadata
            ? buildShadowScopeInfo(shadowRoot)
            : undefined;
          const innerHostLight = collectShadowMetadata ? (node.children ?? []) : undefined;
          const innerSlotOwnership = collectShadowMetadata
            ? buildShadowSlotOwnershipMap(shadowRoot, innerHostLight!)
            : undefined;
          if (shadowRoot.children) {
            for (const child of shadowRoot.children) {
              walk(
                child,
                currentFrameId,
                true,
                nextHiddenSubtree,
                nextSensitiveSubtree,
                nextModalSubtree,
                nextStatusSubtree,
                depth + 1,
                slotFlags,
                innerScopeInfo?.byId,
                innerScopeInfo?.excludedIds,
                innerHostLight,
                innerSlotOwnership,
              );
            }
          }
        }
      }

      if (node.contentDocument) {
        const childFrameId =
          typeof node.frameId === "string" && node.frameId !== "" ? node.frameId : "";
        const childFrameEntry = childFrameId ? state.framesById.get(childFrameId) : undefined;
        // Fail closed: skip unregistered, srcdoc, degraded, or disallowed contentDocuments.
        if (childFrameEntry && childFrameEntry.allowed && childFrameEntry.identityDegraded !== true) {
          const childScopeInfo = collectShadowMetadata
            ? buildShadowScopeInfo(node.contentDocument)
            : undefined;
          walk(
            node.contentDocument,
            childFrameId,
            false,
            nextHiddenSubtree,
            nextSensitiveSubtree,
            false,
            false,
            depth + 1,
            createSlotFlags(),
            childScopeInfo?.byId,
            childScopeInfo?.excludedIds,
          );
        }
      }

      if (node.children) {
        for (const child of node.children) {
          walk(
            child,
            currentFrameId,
            inOpenShadowRoot,
            nextHiddenSubtree,
            nextSensitiveSubtree,
            nextModalSubtree,
            nextStatusSubtree,
            depth + 1,
            slotFlags,
            scopeNodesById,
            excludedLabelIds,
            hostLightChildren,
            slotOwnershipMap,
          );
        }
      }
    };

    walk(
      docRes.root,
      defaultFrameId,
      false,
      false,
      false,
      false,
      false,
      0,
      createSlotFlags(),
      rootScopeInfo?.byId,
      rootScopeInfo?.excludedIds,
    );
  }

  private async getNodeBox(
    tabId: number,
    sessionId: string | null,
    backendNodeId: number | null,
    nodeId: number | null,
    attachmentGeneration: AttachmentGeneration,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<{ box: BoundingBox; contentQuad: number[] } | null> {
    throwIfAborted(signal);
    const port = cdp ?? this.debuggerTransport;
    const params: Record<string, unknown> = {};
    if (backendNodeId !== null) {
      params.backendNodeId = backendNodeId;
    } else if (nodeId !== null && nodeId > 0) {
      params.nodeId = nodeId;
    } else {
      return null;
    }

    try {
      const res = await port.sendCommand<CdpBoxModelResult>(
        makeTarget(tabId, sessionId),
        "DOM.getBoxModel",
        params,
        attachmentGeneration,
        signal,
      );
      const model = res?.model;
      if (!model) return null;
      const borderOrContent = model.border ?? model.content;
      const contentQuad = model.content ?? model.border;
      if (!Array.isArray(borderOrContent) || borderOrContent.length < 8) return null;
      if (!Array.isArray(contentQuad) || contentQuad.length < 8) return null;
      const box = quadToBoundingBox(borderOrContent);
      if (!box) return null;
      return { box, contentQuad };
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      return null;
    }
  }

  private async getSessionViewport(
    tabId: number,
    sessionId: string | null,
    attachmentGeneration: AttachmentGeneration,
    fallbackBox?: BoundingBox,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<{ width: number; height: number; devicePixelRatio: number; pageX: number; pageY: number }> {
    throwIfAborted(signal);
    const port = cdp ?? this.debuggerTransport;
    try {
      const metrics = await port.sendCommand<CdpLayoutMetricsResult>(
        makeTarget(tabId, sessionId),
        "Page.getLayoutMetrics",
        undefined,
        attachmentGeneration,
        signal,
      );
      const width =
        metrics?.cssLayoutViewport?.clientWidth ??
        metrics?.layoutViewport?.clientWidth ??
        metrics?.cssVisualViewport?.clientWidth ??
        metrics?.visualViewport?.clientWidth ??
        metrics?.contentSize?.width ??
        fallbackBox?.width ??
        0;
      const height =
        metrics?.cssLayoutViewport?.clientHeight ??
        metrics?.layoutViewport?.clientHeight ??
        metrics?.cssVisualViewport?.clientHeight ??
        metrics?.visualViewport?.clientHeight ??
        metrics?.contentSize?.height ??
        fallbackBox?.height ??
        0;
      const scale = metrics?.cssVisualViewport?.scale ?? metrics?.visualViewport?.scale ?? 1;
      const pageX = metrics?.cssVisualViewport?.pageX ?? metrics?.visualViewport?.pageX ?? 0;
      const pageY = metrics?.cssVisualViewport?.pageY ?? metrics?.visualViewport?.pageY ?? 0;
      return {
        width: Number.isFinite(width) && width > 0 ? width : 0,
        height: Number.isFinite(height) && height > 0 ? height : 0,
        devicePixelRatio: Number.isFinite(scale) && scale > 0 ? scale : 1,
        pageX: Number.isFinite(pageX) ? pageX : 0,
        pageY: Number.isFinite(pageY) ? pageY : 0,
      };
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      return {
        width: fallbackBox?.width ?? 0,
        height: fallbackBox?.height ?? 0,
        devicePixelRatio: 1,
        pageX: 0,
        pageY: 0,
      };
    }
  }

  private async readPageMetadata(
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<{ url: string; title: string }> {
    throwIfAborted(signal);
    const port = cdp ?? this.debuggerTransport;
    try {
      const evalRes = await port.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, null),
        "Runtime.evaluate",
        {
          expression: "({ url: location.href, title: document.title || '' })",
          returnByValue: true,
        },
        attachmentGeneration,
        signal,
      );
      const val = evalRes?.result?.value as { url?: unknown; title?: unknown } | undefined;
      return {
        url: typeof val?.url === "string" ? val.url : "",
        title: typeof val?.title === "string" ? val.title : "",
      };
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      return { url: "", title: "" };
    }
  }

  private collectAncestorFrameDeps(
    state: TabTargetState,
    startParentFrameId: string | null,
  ): AncestorFrameDependency[] {
    const deps: AncestorFrameDependency[] = [];
    const visited = new Set<string>();
    let cur: string | null = startParentFrameId;
    while (cur !== null) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const frame = state.framesById.get(cur);
      if (!frame) break;
      deps.push({
        frameId: frame.frameId,
        parentFrameId: frame.parentFrameId,
        sessionId: frame.sessionId,
        sessionIncarnation: frame.sessionIncarnation,
        childDocRev: state.childDocRevisionByFrame.get(cur) ?? 0,
      });
      cur = frame.parentFrameId;
    }
    return deps;
  }

  private areAncestorFramesValid(
    state: TabTargetState,
    ancestorFrames: ReadonlyArray<AncestorFrameDependency>,
  ): boolean {
    for (const anc of ancestorFrames) {
      const live = state.framesById.get(anc.frameId);
      if (
        !live ||
        !live.allowed ||
        live.provisional === true ||
        live.identityDegraded === true ||
        live.parentFrameId !== anc.parentFrameId ||
        live.sessionId !== anc.sessionId ||
        live.sessionIncarnation !== anc.sessionIncarnation ||
        (state.childDocRevisionByFrame.get(anc.frameId) ?? 0) !== anc.childDocRev
      ) {
        return false;
      }
      if (anc.sessionId !== null) {
        const sess = state.sessionsById.get(anc.sessionId);
        if (!sess || !sess.allowed || sess.incarnation !== anc.sessionIncarnation) {
          return false;
        }
      }
    }
    return true;
  }

  private isGeometryDepValid(state: TabTargetState, dep: GeometryDependency): boolean {
    const childSession = state.sessionsById.get(dep.sessionId);
    if (
      !childSession ||
      !childSession.allowed ||
      childSession.incarnation !== dep.sessionIncarnation
    ) {
      return false;
    }
    const liveChild = state.framesById.get(dep.frameId);
    if (!liveChild || !this.isFrameAndAncestorsAllowed(state, dep.frameId)) {
      return false;
    }
    if (dep.locatorParentFrameId !== undefined) {
      if (liveChild.parentFrameId !== dep.locatorParentFrameId) {
        return false;
      }
      const liveParent = state.framesById.get(dep.locatorParentFrameId);
      if (
        !liveParent ||
        liveParent.sessionId !== dep.locatorSessionId ||
        liveParent.sessionIncarnation !== dep.locatorSessionIncarnation
      ) {
        return false;
      }
      if (!this.isFrameAndAncestorsAllowed(state, dep.locatorParentFrameId)) {
        return false;
      }
      if (dep.locatorSessionId !== null && dep.locatorSessionId !== undefined) {
        const locSess = state.sessionsById.get(dep.locatorSessionId);
        if (!locSess || !locSess.allowed || locSess.incarnation !== dep.locatorSessionIncarnation) {
          return false;
        }
      }
    }
    if (!this.areAncestorFramesValid(state, dep.ancestorFrames)) {
      return false;
    }
    return true;
  }

  private collectGeometryDeps(
    sessionId: string,
    geometryBySessionId: ReadonlyMap<string, SessionGeometry>,
  ): GeometryDependency[] {
    const deps: GeometryDependency[] = [];
    let currentSessionId: string | null = sessionId;
    const visited = new Set<string>();
    while (currentSessionId !== null) {
      if (visited.has(currentSessionId)) break;
      visited.add(currentSessionId);
      const geom = geometryBySessionId.get(currentSessionId);
      if (!geom || geom.sessionId === null) break;
      deps.push({
        sessionId: geom.sessionId,
        sessionIncarnation: geom.sessionIncarnation,
        frameId: geom.frameId,
        ...(geom.locatorParentFrameId !== undefined
          ? {
              locatorParentFrameId: geom.locatorParentFrameId,
              locatorSessionId: geom.locatorSessionId,
              locatorSessionIncarnation: geom.locatorSessionIncarnation,
            }
          : {}),
        ancestorFrames: geom.ancestorFrames,
      });
      currentSessionId = geom.parentSessionId;
    }
    return deps;
  }

  private isGeometryDepsValid(
    state: TabTargetState,
    deps: ReadonlyArray<GeometryDependency>,
  ): boolean {
    for (const dep of deps) {
      if (!this.isGeometryDepValid(state, dep)) {
        return false;
      }
    }
    return true;
  }

  private isSessionGeometryValid(state: TabTargetState, geom: SessionGeometry): boolean {
    if (geom.sessionId !== null) {
      return this.isGeometryDepValid(state, {
        sessionId: geom.sessionId,
        sessionIncarnation: geom.sessionIncarnation,
        frameId: geom.frameId,
        ...(geom.locatorParentFrameId !== undefined
          ? {
              locatorParentFrameId: geom.locatorParentFrameId,
              locatorSessionId: geom.locatorSessionId,
              locatorSessionIncarnation: geom.locatorSessionIncarnation,
            }
          : {}),
        ancestorFrames: geom.ancestorFrames,
      });
    }
    const liveChild = state.framesById.get(geom.frameId);
    if (!liveChild || !this.isFrameAndAncestorsAllowed(state, geom.frameId)) {
      return false;
    }
    if (geom.locatorParentFrameId !== undefined) {
      if (liveChild.parentFrameId !== geom.locatorParentFrameId) {
        return false;
      }
      const liveParent = state.framesById.get(geom.locatorParentFrameId);
      if (
        !liveParent ||
        liveParent.sessionId !== geom.locatorSessionId ||
        liveParent.sessionIncarnation !== geom.locatorSessionIncarnation
      ) {
        return false;
      }
      if (!this.isFrameAndAncestorsAllowed(state, geom.locatorParentFrameId)) {
        return false;
      }
      if (geom.locatorSessionId !== null && geom.locatorSessionId !== undefined) {
        const locSess = state.sessionsById.get(geom.locatorSessionId);
        if (!locSess || !locSess.allowed || locSess.incarnation !== geom.locatorSessionIncarnation) {
          return false;
        }
      }
    }
    if (!this.areAncestorFramesValid(state, geom.ancestorFrames)) {
      return false;
    }
    return true;
  }

  private isGeometryChainValid(
    state: TabTargetState,
    sessionId: string,
    geometryBySessionId: ReadonlyMap<string, SessionGeometry>,
  ): boolean {
    let currentSessionId: string | null = sessionId;
    const visited = new Set<string>();
    while (currentSessionId !== null) {
      if (visited.has(currentSessionId)) return false;
      visited.add(currentSessionId);
      const geom = geometryBySessionId.get(currentSessionId);
      if (
        !geom ||
        !geom.iframeQuadInParent ||
        geom.viewportWidth <= 0 ||
        geom.viewportHeight <= 0 ||
        !this.isSessionGeometryValid(state, geom)
      ) {
        return false;
      }
      currentSessionId = geom.parentSessionId;
    }
    return true;
  }

  private async resolveSingleSessionGeometry(
    tabId: number,
    state: TabTargetState,
    session: SessionRecord,
    attachmentGeneration: AttachmentGeneration,
    iframeBackendByFrameId: ReadonlyMap<string, IframeLocator>,
    isValid: () => boolean,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<SessionGeometry | null> {
    const frameId = session.sessionRootFrameId;
    const iframeLocator = iframeBackendByFrameId.get(frameId);
    const isLocatorValid = (): boolean => {
      if (!iframeLocator) return true;
      const liveChild = state.framesById.get(frameId);
      if (!liveChild || liveChild.parentFrameId !== iframeLocator.parentFrameId) {
        return false;
      }
      const liveParent = state.framesById.get(iframeLocator.parentFrameId);
      if (
        !liveParent ||
        liveParent.sessionId !== iframeLocator.sessionId ||
        liveParent.sessionIncarnation !== iframeLocator.sessionIncarnation
      ) {
        return false;
      }
      if (!this.isFrameAndAncestorsAllowed(state, iframeLocator.parentFrameId)) {
        return false;
      }
      if (iframeLocator.sessionId !== null) {
        const locSess = state.sessionsById.get(iframeLocator.sessionId);
        if (!locSess || !locSess.allowed || locSess.incarnation !== iframeLocator.sessionIncarnation) {
          return false;
        }
      }
      if (!this.areAncestorFramesValid(state, iframeLocator.ancestorFrames)) {
        return false;
      }
      return true;
    };

    const ancestorFrames = iframeLocator
      ? iframeLocator.ancestorFrames
      : this.collectAncestorFrameDeps(state, state.framesById.get(frameId)?.parentFrameId ?? null);
    let iframeQuadInParent: number[] | null = null;
    let fallbackBox: BoundingBox | undefined;
    if (iframeLocator) {
      if (!isValid() || !isLocatorValid() || !this.areAncestorFramesValid(state, ancestorFrames)) {
        return null;
      }
      const boxRes = await this.getNodeBox(
        tabId,
        iframeLocator.sessionId,
        iframeLocator.backendNodeId,
        iframeLocator.nodeId,
        attachmentGeneration,
        signal,
        cdp,
      );
      if (!isValid() || !isLocatorValid() || !this.areAncestorFramesValid(state, ancestorFrames)) {
        return null;
      }
      if (boxRes) {
        iframeQuadInParent = boxRes.contentQuad;
        fallbackBox = boxRes.box;
      }
    }
    if (!isValid() || !isLocatorValid() || !this.areAncestorFramesValid(state, ancestorFrames)) {
      return null;
    }
    const viewport = await this.getSessionViewport(
      tabId,
      session.sessionId,
      attachmentGeneration,
      fallbackBox,
      signal,
      cdp,
    );
    if (!isValid() || !isLocatorValid() || !this.areAncestorFramesValid(state, ancestorFrames)) {
      return null;
    }
    return {
      sessionId: session.sessionId,
      sessionIncarnation: session.incarnation,
      frameId,
      parentSessionId: iframeLocator !== undefined ? iframeLocator.sessionId : session.parentSessionId,
      ...(iframeLocator !== undefined
        ? {
            locatorParentFrameId: iframeLocator.parentFrameId,
            locatorSessionId: iframeLocator.sessionId,
            locatorSessionIncarnation: iframeLocator.sessionIncarnation,
          }
        : {}),
      ancestorFrames,
      iframeQuadInParent,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    };
  }

  private async buildGeometryForSessions(
    tabId: number,
    state: TabTargetState,
    attachmentGeneration: AttachmentGeneration,
    iframeBackendByFrameId: ReadonlyMap<string, IframeLocator>,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<Map<string, SessionGeometry>> {
    const geometryBySessionId = new Map<string, SessionGeometry>();
    const startNavRev = this.getTabNavRevision(tabId);
    const snapshotSessions = Array.from(state.sessionsById.values());
    for (const session of snapshotSessions) {
      throwIfAborted(signal);
      if (!session.allowed || !this.isFrameAndAncestorsAllowed(state, session.sessionRootFrameId)) {
        continue;
      }
      const sessionEventRev = session.eventRevision;
      const sessionPubRev = session.publicationRevision;
      const isValid = (): boolean =>
        this.debuggerTransport.getAttachmentGeneration(tabId) === attachmentGeneration &&
        this.getTabNavRevision(tabId) === startNavRev &&
        state.sessionsById.get(session.sessionId) === session &&
        session.allowed &&
        session.eventRevision === sessionEventRev &&
        session.publicationRevision === sessionPubRev &&
        this.isFrameAndAncestorsAllowed(state, session.sessionRootFrameId);
      const geom = await this.resolveSingleSessionGeometry(
        tabId,
        state,
        session,
        attachmentGeneration,
        iframeBackendByFrameId,
        isValid,
        signal,
        cdp,
      );
      if (geom) {
        geometryBySessionId.set(session.sessionId, geom);
      }
    }
    return geometryBySessionId;
  }

  /**
   * Re-measures fresh bounding boxes for existing `refs` without allocating new
   * `@eN` IDs. Omits `boundingBox` whenever a box cannot be measured or any
   * ancestor OOPIF quad projection fails.
   */
  public async refreshRefBoxes(
    tabId: number,
    documentGeneration: DocumentGeneration,
    refs: ReadonlyArray<ElementRefEntry>,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<ElementRefEntry[]> {
    throwIfAborted(signal);
    const attachmentGeneration = await this.ensureTabPrepared(tabId, signal, cdp ? { cdp } : undefined);
    const state = this.getOrCreateState(tabId);
    const rootFrame = await this.refreshFrameTree(tabId, state, attachmentGeneration, signal, cdp);
    if (!rootFrame.allowed) {
      throw new PolicyError(
        makeProtocolError(
          rootFrame.blockedCode ?? "PROTECTED_ORIGIN",
          `Tab ${tabId} origin is blocked by policy.`,
          "not_started",
          false,
        ),
      );
    }

    const iframeBackendByFrameId = new Map<string, IframeLocator>();
    const hasOopifRef = refs.some((r) => r.sessionId !== null);
    if (hasOopifRef) {
      await this.indexSessionDom(
        tabId,
        null,
        rootFrame.frameId,
        attachmentGeneration,
        state,
        iframeBackendByFrameId,
        [],
        new Map(),
        signal,
        cdp,
      );
      const snapshotSessions = Array.from(state.sessionsById.values());
      for (const session of snapshotSessions) {
        if (!session.allowed || !this.isFrameAndAncestorsAllowed(state, session.sessionRootFrameId)) {
          continue;
        }
        try {
          await this.indexSessionDom(
            tabId,
            session.sessionId,
            session.sessionRootFrameId,
            attachmentGeneration,
            state,
            iframeBackendByFrameId,
            [],
            new Map(),
            signal,
            cdp,
          );
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw err;
        }
      }
    }

    const geometryBySessionId = hasOopifRef
      ? await this.buildGeometryForSessions(
          tabId,
          state,
          attachmentGeneration,
          iframeBackendByFrameId,
          signal,
          cdp,
        )
      : new Map<string, SessionGeometry>();

    const out = new Array<ElementRefEntry>(refs.length);
    const workerCount = Math.min(BOX_REFRESH_CONCURRENCY, refs.length);
    let nextIndex = 0;
    let firstError: unknown;
    let hasError = false;

    const processRefAt = async (index: number): Promise<void> => {
      const refEntry = refs[index]!;
      throwIfAborted(signal);
      if (
        !this.isRefEntryLive(
          state,
          state.refsByDocKey.get(docKey(attachmentGeneration, documentGeneration)),
          refEntry,
          attachmentGeneration,
          documentGeneration,
        )
      ) {
        out[index] = { ...refEntry, boundingBox: undefined };
        return;
      }
      const preAncestorFrameDeps =
        refEntry.frameId !== rootFrame.frameId
          ? this.collectAncestorFrameDeps(state, state.framesById.get(refEntry.frameId)?.parentFrameId ?? null)
          : undefined;
      const boxRes = await this.getNodeBox(
        tabId,
        refEntry.sessionId,
        refEntry.backendNodeId,
        refEntry.nodeId,
        attachmentGeneration,
        signal,
        cdp,
      );
      const ancestorDepsStillValid =
        preAncestorFrameDeps === undefined || this.areAncestorFramesValid(state, preAncestorFrameDeps);
      const boundingBox =
        boxRes && ancestorDepsStillValid
          ? projectBoxToRoot(boxRes.box, refEntry.sessionId, geometryBySessionId, (geom) =>
              this.isSessionGeometryValid(state, geom),
            )
          : undefined;
      const geometryDeps =
        boundingBox && refEntry.sessionId !== null
          ? this.collectGeometryDeps(refEntry.sessionId, geometryBySessionId)
          : undefined;
      const ancestorFrameDeps = boundingBox ? preAncestorFrameDeps : undefined;
      out[index] = {
        ...refEntry,
        documentGeneration,
        attachmentGeneration,
        ...(boundingBox ? { boundingBox } : { boundingBox: undefined }),
        ...(geometryDeps ? { geometryDeps } : { geometryDeps: undefined }),
        ...(ancestorFrameDeps ? { ancestorFrameDeps } : { ancestorFrameDeps: undefined }),
      };
    };

    const runWorker = async (): Promise<void> => {
      while (!hasError && !signal?.aborted) {
        const idx = nextIndex;
        if (idx >= refs.length) return;
        nextIndex += 1;
        try {
          await processRefAt(idx);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    if (hasError) {
      throw firstError;
    }
    throwIfAborted(signal);

    const finalAttachmentGen = this.debuggerTransport.getAttachmentGeneration(tabId);
    const finalLiveRefMap =
      finalAttachmentGen === attachmentGeneration
        ? state.refsByDocKey.get(docKey(attachmentGeneration, documentGeneration))
        : undefined;
    return out.map((entry) => {
      if (!this.isRefEntryLive(state, finalLiveRefMap, entry, attachmentGeneration, documentGeneration)) {
        return { ...entry, boundingBox: undefined, geometryDeps: undefined, ancestorFrameDeps: undefined };
      }
      if (
        (entry.sessionId !== null &&
          entry.boundingBox !== undefined &&
          !this.isGeometryChainValid(state, entry.sessionId, geometryBySessionId)) ||
        (entry.ancestorFrameDeps !== undefined &&
          !this.areAncestorFramesValid(state, entry.ancestorFrameDeps))
      ) {
        return { ...entry, boundingBox: undefined, geometryDeps: undefined, ancestorFrameDeps: undefined };
      }
      return entry;
    });
  }

  /**
   * Captures a compact accessibility + pierced open Shadow DOM snapshot across
   * the root frame, same-process iframes, and flattened OOPIF sessions while
   * skipping/redacting disallowed frames without reading their DOM or AX trees.
   */
  public async captureSnapshot(
    tabId: number,
    documentGeneration: DocumentGeneration,
    options: SnapshotCaptureOptions = {},
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<{ snapshot: SnapshotOutput; visibleRefs: ElementRefEntry[]; publish?: () => boolean }> {
    const port = cdp ?? this.debuggerTransport;
    return this.withSnapshotLock(tabId, signal, async () => {
      throwIfAborted(signal);
      const compact = options.compact === true;
      const deferPublish = options.deferPublish === true;
      const maxSerializedContentBytes =
        typeof options.maxSerializedContentBytes === "number" &&
        Number.isFinite(options.maxSerializedContentBytes) &&
        options.maxSerializedContentBytes > 0
          ? Math.floor(options.maxSerializedContentBytes)
          : null;
      const doubleEscapeBudget = options.doubleEscapeBudget === true;
      const includeHidden = options.includeHidden === true;
      const interactiveOnly = options.interactiveOnly === true;
      const maxStaticTextChars =
        typeof options.maxStaticTextChars === "number" &&
        Number.isFinite(options.maxStaticTextChars) &&
        options.maxStaticTextChars > 0
          ? Math.floor(options.maxStaticTextChars)
          : null;
      const maxValueChars =
        typeof options.maxValueChars === "number" &&
        Number.isFinite(options.maxValueChars) &&
        options.maxValueChars > 0
          ? Math.floor(options.maxValueChars)
          : null;
      const maxLabelChars =
        typeof options.maxLabelChars === "number" &&
        Number.isFinite(options.maxLabelChars) &&
        options.maxLabelChars > 0
          ? Math.floor(options.maxLabelChars)
          : null;
      const inlineFallbackInteractive = options.inlineFallbackInteractive === true;
      const maxNodes = clampMaxNodes(options.maxNodes);
      const maxDepth = normalizeMaxDepth(options.maxDepth);
      const requestedFrameId =
        typeof options.frameId === "string" && options.frameId.trim() !== ""
          ? options.frameId.trim()
          : null;

      const startNavRev = this.getTabNavRevision(tabId);
      const attachmentGeneration = await this.ensureTabPrepared(tabId, signal, cdp ? { cdp } : undefined);
      const state = this.getOrCreateState(tabId);
      const key = docKey(attachmentGeneration, documentGeneration);

      // Fast path for annotated screenshots: reuse existing cached refs without
      // running a redundant capture or retiring live element refs.
      if (options.reuseCachedIfPresent === true) {
        const existingList = state.visibleRefListByDocKey.get(key);
        if (existingList && existingList.length > 0) {
          const cachedOrigin =
            requestedFrameId !== null
              ? (state.framesById.get(requestedFrameId)?.origin ?? existingList[0]!.origin)
              : state.rootFrameId
                ? (state.framesById.get(state.rootFrameId)?.origin ?? existingList[0]!.origin)
                : existingList[0]!.origin;
          const cachedUrl =
            requestedFrameId !== null
              ? (state.framesById.get(requestedFrameId)?.url ?? "")
              : state.rootFrameId
                ? (state.framesById.get(state.rootFrameId)?.url ?? "")
                : "";
          const cachedBoundary = createUntrustedBoundary(this.randomHex);
          const cachedRefsMeta: SnapshotRefMeta[] = compact
            ? []
            : existingList.map((entry) => ({
                ref: entry.ref,
                role: entry.role,
                origin: entry.origin,
                frameId: entry.frameId,
                documentGeneration,
                name:
                  entry.name !== ""
                    ? wrapUntrustedContent(entry.origin, entry.name, { boundary: cachedBoundary }).content
                    : null,
              }));
          const urlMeta = truncateMetadata(sanitizeOutgoingString(cachedUrl));
          const wrapped = wrapUntrustedContent(cachedOrigin, "", { boundary: cachedBoundary });
          return {
            snapshot: {
              tabId,
              attachmentGeneration,
              documentGeneration,
              url: urlMeta.value,
              urlTruncated: urlMeta.truncated,
              title: "",
              titleTruncated: false,
              nodeCount: existingList.length,
              truncated: false,
              content: wrapped.content,
              refs: cachedRefsMeta,
            },
            visibleRefs: [...existingList],
          };
        }
      }

      const prevTargetSnapshot =
        requestedFrameId !== null ? this.captureTargetedPreRefresh(state, requestedFrameId) : undefined;
      const rootFrame = await this.refreshFrameTree(tabId, state, attachmentGeneration, signal, cdp);

      if (!rootFrame.allowed) {
        throw new PolicyError(
          makeProtocolError(
            rootFrame.blockedCode ?? "PROTECTED_ORIGIN",
            `Tab ${tabId} origin is blocked by policy.`,
            "not_started",
            false,
          ),
        );
      }

      let snapshotTargetFrame: FrameEntry = rootFrame;
      let targetAncestryFence: AncestryFence | undefined;
      let requestedBaselineChildRev = 0;
      if (requestedFrameId !== null && prevTargetSnapshot) {
        const verified = this.verifyTargetedPostRefresh(
          state,
          requestedFrameId,
          prevTargetSnapshot,
        );
        snapshotTargetFrame = verified.targetFrame;
        targetAncestryFence = verified.ancestryFence;
        requestedBaselineChildRev = verified.baselineChildRev;
      }

      const assertSnapshotDispatchValid = (): void => {
        this.assertOperationFence(
          tabId,
          attachmentGeneration,
          documentGeneration,
          startNavRev,
          signal,
          requestedFrameId !== null
            ? new Map<string, number>([[requestedFrameId, requestedBaselineChildRev]])
            : undefined,
          false,
        );
        if (requestedFrameId !== null && !state.framesById.has(requestedFrameId)) {
          throw new PolicyError(
            makeProtocolError(
              "STALE_ELEMENT_REF",
              `Requested frame "${requestedFrameId}" detached during capture.`,
              "not_started",
              true,
            ),
          );
        }
        if (targetAncestryFence) {
          this.assertAncestryFence(state, targetAncestryFence);
        }
      };

      const boundary = createUntrustedBoundary(this.randomHex);
      const lines: Array<{
        frameId: string;
        text: string;
        isNode: boolean;
        ref?: string;
        priorityTier?: 1 | 2 | 3 | 4;
        statusPriority?: boolean;
      }> = [];
      let refsMeta: SnapshotRefMeta[] = [];
      let visibleRefs: ElementRefEntry[] = [];
      const refMap = new Map<string, ElementRefEntry>();
      const iframeBackendByFrameId = new Map<string, IframeLocator>();
      const geometryBySessionId = new Map<string, SessionGeometry>();
      const seenAxNodeIds = new Set<string>();
      const seenRedactedFrames = new Set<string>();
      const capturedFrameIds = new Set<string>();
      const axCompleteFrameIds = new Set<string>();
      const axCompleteFrameMeta = new Map<
        string,
        { sessionIncarnation: number | null; childDocRev: number }
      >();
      const isFrameAxComplete = (frameId: string): boolean => {
        if (!axCompleteFrameIds.has(frameId)) return false;
        const meta = axCompleteFrameMeta.get(frameId);
        const frameEntry = state.framesById.get(frameId);
        if (!meta || !frameEntry) return false;
        const curRev = state.childDocRevisionByFrame.get(frameId) ?? 0;
        return (
          frameEntry.sessionIncarnation === meta.sessionIncarnation &&
          curRev === meta.childDocRev
        );
      };
      const sessionShadowCaches = new Map<string, SessionShadowCache>();
      const shadowCacheSeenIds = new Map<SessionShadowCache, Map<string, Set<number>>>();
      const getSessionShadowCache = (
        sessionId: string | null,
        sessionIncarnation: number | null,
      ): SessionShadowCache => {
        const cacheKey = sessionId ?? "__root__";
        const existing = sessionShadowCaches.get(cacheKey);
        if (existing && existing.sessionIncarnation === sessionIncarnation) {
          return existing;
        }
        const created = createSessionShadowCache(sessionId, sessionIncarnation);
        sessionShadowCaches.set(cacheKey, created);
        return created;
      };
      const appendOpenShadowNodes = (
        cache: SessionShadowCache,
        nodes: ReadonlyArray<IndexedDomNode>,
      ): void => {
        let byFrame = shadowCacheSeenIds.get(cache);
        if (!byFrame) {
          byFrame = new Map<string, Set<number>>();
          shadowCacheSeenIds.set(cache, byFrame);
        }
        for (const sNode of nodes) {
          let list = cache.openShadowNodesByFrame.get(sNode.frameId);
          if (!list) {
            list = [];
            cache.openShadowNodesByFrame.set(sNode.frameId, list);
          }
          let seenIds = byFrame.get(sNode.frameId);
          if (!seenIds) {
            seenIds = new Set<number>();
            for (const existing of list) {
              if (existing.backendNodeId !== null) seenIds.add(existing.backendNodeId);
            }
            byFrame.set(sNode.frameId, seenIds);
          }
          if (sNode.backendNodeId === null) {
            list.push(sNode);
          } else if (!seenIds.has(sNode.backendNodeId)) {
            seenIds.add(sNode.backendNodeId);
            list.push(sNode);
          }
        }
      };
      const frameStartChildRev = new Map<string, number>();
      const parentByFrameId = new Map<string, string | null>();
      for (const [fId, entry] of state.framesById.entries()) {
        parentByFrameId.set(fId, entry.parentFrameId);
      }
      if (requestedFrameId !== null) {
        frameStartChildRev.set(requestedFrameId, requestedBaselineChildRev);
      }

      const recordFrameCaptureStart = (frameId: string): void => {
        capturedFrameIds.add(frameId);
        if (!frameStartChildRev.has(frameId)) {
          frameStartChildRev.set(frameId, state.childDocRevisionByFrame.get(frameId) ?? 0);
        }
        const entry = state.framesById.get(frameId);
        if (entry) {
          parentByFrameId.set(frameId, entry.parentFrameId);
        }
      };

      // Root frame is verified allowed before issuing DOM/AX/Runtime.evaluate.
      const targetingOopif = requestedFrameId !== null && snapshotTargetFrame.sessionId !== null;
      const rootDomByBackendId = new Map<number, IndexedDomNode>();
      const rootOpenShadowNodes: IndexedDomNode[] = [];
      let rootAxRes: CdpGetFullAxTreeResult | undefined;
      let rootMeta: { url: string; title: string };
      let rootPrefetched = false;

      if (!targetingOopif) {
        assertSnapshotDispatchValid();
        // Sample root and existing same-process child frame revisions BEFORE DOM.getDocument.
        recordFrameCaptureStart(rootFrame.frameId);
        for (const frame of state.framesById.values()) {
          if (frame.sessionId === null && frame.allowed) {
            recordFrameCaptureStart(frame.frameId);
          }
        }
        // Issue DOM.getDocument before Accessibility.getFullAXTree alongside readPageMetadata.
        const rootDomPromise = this.indexSessionDom(
          tabId,
          null,
          rootFrame.frameId,
          attachmentGeneration,
          state,
          iframeBackendByFrameId,
          rootOpenShadowNodes,
          rootDomByBackendId,
          signal,
          cdp,
          { collectShadowMetadata: true },
        );
        const rootAxPromise = port.sendCommand<CdpGetFullAxTreeResult>(
          makeTarget(tabId, null),
          "Accessibility.getFullAXTree",
          undefined,
          attachmentGeneration,
          signal,
        );
        const rootMetaPromise = this.readPageMetadata(tabId, attachmentGeneration, signal, cdp);
        rootDomPromise.catch(() => undefined);
        rootAxPromise.catch(() => undefined);
        rootMetaPromise.catch(() => undefined);
        const [domSettled, axSettled, metaSettled] = await Promise.allSettled([
          rootDomPromise,
          rootAxPromise,
          rootMetaPromise,
        ]);
        throwIfAborted(signal);
        for (const res of [domSettled, axSettled, metaSettled]) {
          if (res.status === "rejected" && isAbortError(res.reason)) throw res.reason;
        }
        if (domSettled.status === "rejected") throw domSettled.reason;
        if (axSettled.status === "rejected") throw axSettled.reason;
        if (metaSettled.status === "rejected") throw metaSettled.reason;
        rootAxRes = axSettled.value;
        rootMeta = metaSettled.value;
        rootPrefetched = true;
      } else {
        rootMeta = await this.readPageMetadata(tabId, attachmentGeneration, signal, cdp);
      }
      assertSnapshotDispatchValid();
      const effectiveUrl =
        requestedFrameId !== null ? snapshotTargetFrame.url : rootFrame.url || rootMeta.url;
      const effectiveOrigin = snapshotTargetFrame.origin;

      interface CachedAxBlock {
        sessionId: string | null;
        defaultFrameId: string;
        baseDepth: number;
        axNodes: CdpAxNode[];
        domByBackendId: ReadonlyMap<number, IndexedDomNode>;
        shadowCache: SessionShadowCache;
      }
      interface CachedShadowSession {
        sessionId: string | null;
        sessionIncarnation: number | null;
        defaultFrameId: string;
        baseDepth: number;
        shadowCache: SessionShadowCache;
        isSessionValid: () => boolean;
      }
      const cachedAxBlocks: CachedAxBlock[] = [];
      const cachedShadowSessions: CachedShadowSession[] = [];
      const seenCachedShadowSessions = new Set<string>();

      let nodeCount = 0;
      let contentBytes = 0;
      let depthLimited = false;
      let nodeBudgetExhausted = false;
      let byteBudgetExhausted = false;
      let textCapped = false;
      let fallbackTriggered = false;
      let shadowIncomplete = false;
      let lastPersistedRefNum = state.nextRefNum;
      let shadowProbeCount = 0;
      let shadowProbeElapsedMs = 0;
      let modalCtxLinesUsed = 0;
      let modalCtxBytesUsed = 0;
      let lastEmittedFrameId: string | null = null;

      const shouldSuppressCustomButtonHost = (
        hostNode: CdpDomNode,
        shadowCache: SessionShadowCache,
      ): boolean => {
        const innerButton = findIconButtonHostTarget(hostNode);
        if (!innerButton) return false;
        const innerBackendId =
          typeof innerButton.backendNodeId === "number" ? innerButton.backendNodeId : null;
        if (innerBackendId === null) return false;
        return (
          shadowCache.axInteractiveBackendIds.has(innerBackendId) &&
          !shadowCache.forbiddenBackendIds.has(innerBackendId)
        );
      };

      const probeShadowVisibility = async (
        sessionId: string | null,
        shadowCache: SessionShadowCache,
        backendNodeId: number | null,
        nodeId: number,
      ): Promise<ShadowProbeResult> => {
        if (backendNodeId !== null && shadowCache.visibilityCache.has(backendNodeId)) {
          return shadowCache.visibilityCache.get(backendNodeId)!;
        }
        const target = makeTarget(tabId, sessionId);
        const resolveParams: Record<string, unknown> = {};
        if (backendNodeId !== null) {
          resolveParams.backendNodeId = backendNodeId;
        } else if (nodeId > 0) {
          resolveParams.nodeId = nodeId;
        } else {
          return { visible: false };
        }
        let objectId: string | undefined;
        let probeResult: ShadowProbeResult;
        const probeStart = Date.now();
        try {
          const resolved = await port.sendCommand<{ object?: { objectId?: string } }>(
            target,
            "DOM.resolveNode",
            resolveParams,
            attachmentGeneration,
            signal,
          );
          objectId =
            typeof resolved?.object?.objectId === "string" && resolved.object.objectId !== ""
              ? resolved.object.objectId
              : undefined;
          if (!objectId) {
            probeResult = { visible: false };
          } else {
            const callRes = await port.sendCommand<CdpRuntimeEvalResult>(
              target,
              "Runtime.callFunctionOn",
              {
                objectId,
                functionDeclaration: VISIBILITY_PROBE_FUNCTION,
                returnByValue: true,
              },
              attachmentGeneration,
              signal,
            );
            probeResult = parseShadowProbeResult(callRes);
          }
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw err;
          probeResult = { visible: false };
        } finally {
          try {
            if (objectId) {
              const releaseSignal = signal?.aborted ? AbortSignal.timeout(500) : signal;
              await port
                .sendCommand(
                  target,
                  "Runtime.releaseObject",
                  { objectId },
                  attachmentGeneration,
                  releaseSignal,
                )
                .catch(() => undefined);
            }
          } finally {
            shadowProbeElapsedMs += Math.max(0, Date.now() - probeStart);
          }
        }
        if (backendNodeId !== null) {
          shadowCache.visibilityCache.set(backendNodeId, probeResult);
        }
        return probeResult;
      };

      const effectiveContentByteLimit = maxSerializedContentBytes ?? MAX_SNAPSHOT_CONTENT_BYTES;
      const modalContextBudget = createModalContextBudget(
        effectiveContentByteLimit,
        maxStaticTextChars,
      );

      interface PreparedShadowCandidate {
        role: string;
        name: string;
        displayName: string;
        labelTruncated: boolean;
        sensitive: boolean;
        interactive: boolean;
        isNonRefReadable: boolean;
        assignShadowRef: boolean;
        shadowTier: 1 | 2 | 3 | 4;
        statusPriority: boolean;
      }
      const prepareShadowCandidate = (
        shadowNode: IndexedDomNode,
        effectiveInteractiveOnly: boolean,
      ): PreparedShadowCandidate | null => {
        if (isCustomButtonHostWithInnerButton(shadowNode.node)) {
          return null;
        }
        const role = inferRoleFromDom(shadowNode.nodeName, shadowNode.attributes);
        if (!role) return null;
        const statusPriority =
          shadowNode.inModalSubtree !== true && shadowNode.inStatusSubtree === true;
        const isBaseStatusContextLine =
          effectiveInteractiveOnly &&
          statusPriority &&
          (role === "heading" || role === "status");
        const isPotentialStatusLandmark =
          effectiveInteractiveOnly &&
          statusPriority &&
          NAMED_STATUS_LANDMARK_ROLES.has(role);
        const isBaseNonRefReadable =
          shouldEmitNonRefShadowRole(
            role,
            shadowNode.inModalSubtree === true,
            effectiveInteractiveOnly,
          ) || isBaseStatusContextLine;
        const isStructuralTableRole =
          role === "row" || role === "cell" || role === "columnheader";
        const sensitive = isSensitiveInputAttrs(shadowNode.nodeName, shadowNode.attributes);
        const interactive = !isStructuralTableRole && isInteractiveRole(role);
        if (
          effectiveInteractiveOnly &&
          !interactive &&
          !isBaseNonRefReadable &&
          !isPotentialStatusLandmark
        ) {
          return null;
        }
        const labelledByText = sensitive
          ? ""
          : extractAriaLabelledByText(shadowNode.node, {
              scopeNodesById: shadowNode.scopeNodesById,
              hostLightChildren: shadowNode.hostLightChildren,
              slotOwnershipMap: shadowNode.slotOwnershipMap,
            });
        const ownAttrName = sensitive
          ? ""
          : firstNonEmptyTrimmed(
              shadowNode.attributes["aria-label"],
              labelledByText,
              shadowNode.attributes.placeholder,
              shadowNode.attributes.title,
            );
        const ownContentText =
          sensitive || ownAttrName !== ""
            ? ""
            : extractCdpNodeText(shadowNode.node, {
                scopeNodesById: shadowNode.scopeNodesById,
                hostLightChildren: shadowNode.hostLightChildren,
                slotOwnershipMap: shadowNode.slotOwnershipMap,
              });
        const inheritedHostName =
          !sensitive && ownAttrName === "" && role === "button" && shadowNode.hostLabel
            ? resolveInheritedHostButtonLabel(shadowNode.hostLabel, ownContentText)
            : null;
        const rawName = sensitive
          ? ""
          : firstNonEmptyTrimmed(ownAttrName, inheritedHostName, ownContentText);
        const sanitizedShadowName = sanitizeOutgoingString(rawName).trim();
        const name = this.redactor ? this.redactor.redactText(sanitizedShadowName) : sanitizedShadowName;
        const isStatusContextLine =
          isBaseStatusContextLine ||
          (isPotentialStatusLandmark && isStatusLandmark(role, rawName));
        const isNonRefReadable = isBaseNonRefReadable || isStatusContextLine;
        if (effectiveInteractiveOnly && !interactive && !isNonRefReadable) return null;
        if (!interactive && !isNonRefReadable && !isSemanticRefRole(role, name)) return null;
        if (isNonRefReadable && name === "") return null;

        const isModalContextLine =
          effectiveInteractiveOnly &&
          isNonRefReadable &&
          (shadowNode.inModalSubtree === true || isStatusContextLine);
        let displayName = name;
        let labelTruncated = false;
        const effectiveLabelCap = isModalContextLine
          ? maxLabelChars !== null
            ? Math.min(maxLabelChars, modalContextBudget.maxCharsPerLine)
            : modalContextBudget.maxCharsPerLine
          : maxLabelChars;
        if (effectiveLabelCap !== null && displayName !== "" && displayName !== REDACTED_VALUE) {
          const capped = capTextPreservingMasks(displayName, effectiveLabelCap, REDACTED_VALUE);
          displayName = capped.text;
          if (capped.truncated) labelTruncated = true;
        }
        const assignShadowRef = !isNonRefReadable;
        const shadowTier: 1 | 2 | 3 | 4 =
          shadowNode.inModalSubtree && interactive
            ? 2
            : shadowNode.inModalSubtree
              ? 3
              : 4;
        return {
          role,
          name,
          displayName,
          labelTruncated,
          sensitive,
          interactive,
          isNonRefReadable,
          assignShadowRef,
          shadowTier,
          statusPriority,
        };
      };
      const formatShadowCandidateLine = (
        shadowDepth: number,
        prepared: PreparedShadowCandidate,
        predictedRefNum: number,
      ): string => {
        const namePart = prepared.displayName !== "" ? ` ${JSON.stringify(prepared.displayName)}` : "";
        const valPart = prepared.sensitive ? ` value=${JSON.stringify(REDACTED_VALUE)}` : "";
        const linePrefix = prepared.assignShadowRef ? `[@e${predictedRefNum}] ` : "";
        return `${"  ".repeat(shadowDepth)}${linePrefix}${prepared.role}${namePart}${valPart} [shadow]`;
      };

      const lineExtraBytes = (text: string): number =>
        computeLineExtraBytes(
          lines.length > 0,
          text,
          maxSerializedContentBytes !== null,
          doubleEscapeBudget,
        );

      const canPushLine = (text: string): boolean => {
        return contentBytes + lineExtraBytes(text) <= effectiveContentByteLimit;
      };

      const pushLine = (
        frameId: string,
        text: string,
        isNode = false,
        ref?: string,
        priorityTier?: 1 | 2 | 3 | 4,
      ): boolean => {
        const extra = lineExtraBytes(text);
        if (contentBytes + extra > effectiveContentByteLimit) {
          byteBudgetExhausted = true;
          return false;
        }
        lines.push({
          frameId,
          text,
          isNode,
          ...(ref !== undefined ? { ref } : {}),
          ...(priorityTier !== undefined ? { priorityTier } : {}),
        });
        contentBytes += extra;
        lastEmittedFrameId = frameId;
        return true;
      };

      const emitRedactedFrame = (frameId: string, blockedCode: ErrorCode | undefined, depth: number): void => {
        if (seenRedactedFrames.has(frameId)) return;
        seenRedactedFrames.add(frameId);
        pushLine(
          frameId,
          `${"  ".repeat(depth)}[frame ${JSON.stringify(frameId)} redacted: ${blockedCode ?? "PROTECTED_ORIGIN"}]`,
          false,
        );
      };

      const addRefEntry = async (
        params: {
          role: string;
          name: string;
          frameId: string;
          sessionId: string | null;
          sessionIncarnation: number | null;
          origin: string;
          backendNodeId: number | null;
          nodeId: number | null;
          premeasuredBox?: { box: BoundingBox; contentQuad: number[] } | null;
          premeasuredAncestorFrameDeps?: ReadonlyArray<AncestorFrameDependency>;
        },
        isDispatchValid?: (frameId: string) => boolean,
        targetBundle?: {
          refMap: Map<string, ElementRefEntry>;
          visibleRefs: ElementRefEntry[];
          refsMeta: SnapshotRefMeta[];
        },
      ): Promise<string | null> => {
        if (params.premeasuredBox === undefined && isDispatchValid && !isDispatchValid(params.frameId)) {
          return null;
        }

        const preAncestorFrameDeps =
          params.premeasuredAncestorFrameDeps !== undefined
            ? params.premeasuredAncestorFrameDeps
            : params.premeasuredBox !== undefined
              ? undefined
              : params.frameId !== state.rootFrameId
                ? this.collectAncestorFrameDeps(
                    state,
                    state.framesById.get(params.frameId)?.parentFrameId ?? null,
                  )
                : undefined;
        const boxRes =
          params.premeasuredBox !== undefined
            ? params.premeasuredBox
            : compact
              ? null
              : await this.getNodeBox(
                  tabId,
                  params.sessionId,
                  params.backendNodeId,
                  params.nodeId,
                  attachmentGeneration,
                  signal,
                  cdp,
                );
        if (
          params.premeasuredBox === undefined &&
          !compact &&
          isDispatchValid &&
          !isDispatchValid(params.frameId)
        ) {
          return null;
        }

        const ref = `@e${state.nextRefNum}`;
        state.nextRefNum += 1;

        const ancestorDepsStillValid =
          preAncestorFrameDeps === undefined ||
          this.areAncestorFramesValid(state, preAncestorFrameDeps);
        const boundingBox =
          boxRes && ancestorDepsStillValid
            ? projectBoxToRoot(boxRes.box, params.sessionId, geometryBySessionId, (geom) =>
                this.isSessionGeometryValid(state, geom),
              )
            : undefined;
        const geometryDeps =
          boundingBox && params.sessionId !== null
            ? this.collectGeometryDeps(params.sessionId, geometryBySessionId)
            : undefined;
        const ancestorFrameDeps = boundingBox ? preAncestorFrameDeps : undefined;

        const entry: ElementRefEntry = {
          ref,
          role: params.role,
          name: params.name,
          frameId: params.frameId,
          sessionId: params.sessionId,
          sessionIncarnation: params.sessionIncarnation,
          origin: params.origin,
          backendNodeId: params.backendNodeId,
          nodeId: params.nodeId,
          documentGeneration,
          attachmentGeneration,
          ...(boundingBox ? { boundingBox } : {}),
          ...(geometryDeps ? { geometryDeps } : {}),
          ...(ancestorFrameDeps ? { ancestorFrameDeps } : {}),
        };
        const activeRefMap = targetBundle ? targetBundle.refMap : refMap;
        const activeVisibleRefs = targetBundle ? targetBundle.visibleRefs : visibleRefs;
        const activeRefsMeta = targetBundle ? targetBundle.refsMeta : refsMeta;
        activeRefMap.set(ref, entry);
        activeVisibleRefs.push(entry);

        if (!compact) {
          const rawRefName =
            params.name !== ""
              ? this.redactor
                ? this.redactor.redactText(params.name)
                : params.name
              : "";
          const wrappedRefName =
            rawRefName !== ""
              ? wrapUntrustedContent(params.origin, rawRefName, { boundary }).content
              : null;
          activeRefsMeta.push({
            ref,
            role: params.role,
            origin: params.origin,
            frameId: params.frameId,
            documentGeneration,
            name:
              wrappedRefName && this.redactor
                ? this.redactor.redactUntrusted(wrappedRefName)
                : wrappedRefName,
          });
        }
        return ref;
      };

      const resolveSessionGeometry = async (
        session: SessionRecord,
        isSessionValid: () => boolean,
      ): Promise<boolean> => {
        const geom = await this.resolveSingleSessionGeometry(
          tabId,
          state,
          session,
          attachmentGeneration,
          iframeBackendByFrameId,
          () => {
            assertSnapshotDispatchValid();
            return isSessionValid();
          },
          signal,
          cdp,
        );
        if (!geom) return false;
        geometryBySessionId.set(session.sessionId, geom);
        return true;
      };

      const processAxTree = async (
        axNodes: CdpAxNode[],
        defaultFrameId: string,
        sessionId: string | null,
        baseDepth: number,
        domByBackendId: ReadonlyMap<number, IndexedDomNode>,
        shadowCache: SessionShadowCache,
        attemptEmittedBackendIds: Set<number>,
        attemptSuppressedBackendIds: Set<number>,
        isDispatchValid?: (frameId: string) => boolean,
      ): Promise<void> => {
        const axById = new Map<string, CdpAxNode>();
        const hasParent = new Set<string>();
        for (const n of axNodes) {
          axById.set(n.nodeId, n);
          if (n.childIds) {
            for (const cid of n.childIds) hasParent.add(cid);
          }
        }
        const roots = axNodes.filter(
          (n) => !hasParent.has(n.nodeId) && (!n.parentId || !axById.has(n.parentId)),
        );

        const markSubtreeBackendIds = (node: CdpAxNode, visited = new Set<string>()): void => {
          if (visited.has(node.nodeId)) return;
          visited.add(node.nodeId);
          if (typeof node.backendDOMNodeId === "number") {
            attemptSuppressedBackendIds.add(node.backendDOMNodeId);
          }
          if (node.childIds) {
            for (const cid of node.childIds) {
              const child = axById.get(cid);
              if (child) markSubtreeBackendIds(child, visited);
            }
          }
        };

        const resolveIsSensitive = (node: AxPruneNodeLike, nodeLowerRole: string): boolean => {
          const bId = typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : null;
          const dMatch = bId !== null ? domByBackendId.get(bId) : undefined;
          return (
            (dMatch !== undefined && isSensitiveInputAttrs(dMatch.nodeName, dMatch.attributes)) ||
            isPropertyTruthy(node as CdpAxNode, "protected") ||
            (dMatch === undefined && INPUT_LIKE_ROLES.has(nodeLowerRole))
          );
        };

        const resolveIsOverlay = (node: AxPruneNodeLike): boolean => {
          const bId = typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : null;
          const dMatch = bId !== null ? domByBackendId.get(bId) : undefined;
          return Boolean(
            dMatch && (dMatch.inOverlay || isOverlayElement(dMatch.nodeName, dMatch.attributes)),
          );
        };

        const visitAxNode = async (
          axNode: CdpAxNode,
          depth: number,
          inheritedFrameId: string,
          suppressCoveredStaticText = false,
          inModalSubtree = false,
        ): Promise<void> => {
          throwIfAborted(signal);
          if (nodeBudgetExhausted || byteBudgetExhausted) return;
          const axKey = `${sessionId ?? "root"}:${axNode.nodeId}`;
          if (seenAxNodeIds.has(axKey)) return;
          seenAxNodeIds.add(axKey);

          const frameId =
            typeof axNode.frameId === "string" && axNode.frameId !== ""
              ? axNode.frameId
              : inheritedFrameId;
          const frameEntry = state.framesById.get(frameId);
          if (!frameEntry || !frameEntry.allowed) {
            emitRedactedFrame(frameId, frameEntry?.blockedCode, depth);
            return;
          }
          recordFrameCaptureStart(frameId);

          const inRequestedFrame = requestedFrameId === null || frameId === requestedFrameId;
          const role = axString(axNode.role);
          const lowerRole = role.toLowerCase();
          const rawName = sanitizeOutgoingString(axString(axNode.name)).trim();
          const rawValueText = sanitizeOutgoingString(axString(axNode.value)).trim();
          const isHidden = isPropertyTruthy(axNode, "hidden");
          const shouldSkipSelf = axNode.ignored === true || (isHidden && !includeHidden);
          const backendNodeId =
            typeof axNode.backendDOMNodeId === "number" ? axNode.backendDOMNodeId : null;
          if (role === "InlineTextBox") {
            if (backendNodeId !== null) attemptSuppressedBackendIds.add(backendNodeId);
            return;
          }
          const domMatch = backendNodeId !== null ? domByBackendId.get(backendNodeId) : undefined;
          if (domMatch && (domMatch.inOverlay || isOverlayElement(domMatch.nodeName, domMatch.attributes))) {
            markSubtreeBackendIds(axNode);
            return;
          }
          const isSensitiveNode =
            (domMatch !== undefined && isSensitiveInputAttrs(domMatch.nodeName, domMatch.attributes)) ||
            isPropertyTruthy(axNode, "protected") ||
            (domMatch === undefined && INPUT_LIKE_ROLES.has(lowerRole));
          const inheritedHostName =
            !isSensitiveNode && lowerRole === "button" && domMatch?.hostLabel
              ? resolveInheritedHostButtonLabel(domMatch.hostLabel, rawName)
              : null;
          const effectiveRawName = inheritedHostName ?? rawName;
          const isSkippedCustomButtonHost =
            !isSensitiveNode &&
            domMatch !== undefined &&
            shouldSuppressCustomButtonHost(domMatch.node, shadowCache);
          const hasExcludedLabelRef =
            domMatch !== undefined &&
            referencesExcludedLabelId(domMatch.attributes, domMatch.excludedLabelIds);
          const shouldRedactName =
            hasExcludedLabelRef ||
            (isSensitiveNode &&
              effectiveRawName !== "" &&
              ((rawValueText !== "" && effectiveRawName.includes(rawValueText)) ||
                (domMatch === undefined && (lowerRole === "listbox" || lowerRole === "combobox"))));
          const redactedNameBase = shouldRedactName ? REDACTED_VALUE : effectiveRawName;
          const name = this.redactor && !shouldRedactName ? this.redactor.redactText(redactedNameBase) : redactedNameBase;

          // Never descend into children of sensitive inputs, even if parent is ignored/hidden.
          if (isSensitiveNode && shouldSkipSelf) {
            markSubtreeBackendIds(axNode);
            return;
          }

          const isDomHidden = domMatch?.inHiddenSubtree === true;
          const nextInModalSubtree =
            !isDomHidden &&
            (inModalSubtree ||
              (!shouldSkipSelf &&
                (MODAL_ROLES.has(lowerRole) || domMatch?.inModalSubtree === true)));
          let nextDepth = depth;
          let childSuppress = suppressCoveredStaticText;
          if (!shouldSkipSelf && inRequestedFrame && !isSkippedCustomButtonHost) {
            const interactive = isInteractiveRole(lowerRole);
            const semantic = isSemanticRefRole(lowerRole, name);
            const assignRef = interactive || (!interactiveOnly && semantic);
            const isModalHeader = !interactive && !isDomHidden && MODAL_ROLES.has(lowerRole) && name !== "";
            const isModalContextLine =
              interactiveOnly &&
              !interactive &&
              !isSensitiveNode &&
              !isDomHidden &&
              (isModalHeader ||
                (nextInModalSubtree &&
                  (lowerRole === "heading" || role === "StaticText") &&
                  name !== ""));
            if (suppressCoveredStaticText && role === "StaticText" && !isSensitiveNode && !assignRef) {
              markSubtreeBackendIds(axNode);
              return;
            }

            if (depth > maxDepth) {
              depthLimited = true;
              return;
            }

            if (isDecorativeBulletSubtree(axNode, axById)) {
              markSubtreeBackendIds(axNode);
              return;
            }

            const pruneCtx = {
              axById,
              rootFrameId: frameId,
              includeHidden,
              structuralContainerRoles: STRUCTURAL_CONTAINER_ROLES,
              isSensitiveNode: resolveIsSensitive,
              isOverlayNode: resolveIsOverlay,
              getsRef: (childLower: string, childName: string) =>
                isInteractiveRole(childLower) ||
                (!interactiveOnly && isSemanticRefRole(childLower, childName)),
              resolveText: (raw: string) => {
                const sanitized = sanitizeOutgoingString(raw).trim();
                return this.redactor ? this.redactor.redactText(sanitized) : sanitized;
              },
            };
            const isNamedLayoutTableNode =
              LAYOUT_TABLE_ROLES.has(role) &&
              name !== "" &&
              !shouldFlattenLayoutTableNode(axNode, role, name, pruneCtx);
            const emitLine = interactiveOnly
              ? interactive || isModalContextLine
              : assignRef ||
                isNamedLayoutTableNode ||
                (!STRUCTURAL_CONTAINER_ROLES.has(role) && name !== "") ||
                role === "RootWebArea" ||
                role === "WebArea";

            if (emitLine) {
              if (nodeCount >= maxNodes) {
                nodeBudgetExhausted = true;
                return;
              }
              let displayName = name;
              let labelTruncated = false;
              if (role === "StaticText" && maxStaticTextChars !== null && displayName !== "") {
                const capLimit = isModalContextLine
                  ? modalContextBudget.maxCharsPerLine
                  : maxStaticTextChars;
                const capped = capTextPreservingMasks(displayName, capLimit, REDACTED_VALUE);
                displayName = capped.text;
                if (capped.truncated) {
                  textCapped = true;
                  labelTruncated = true;
                }
              } else if (isModalContextLine && displayName !== "") {
                const capLimit =
                  maxLabelChars !== null
                    ? Math.min(maxLabelChars, modalContextBudget.maxCharsPerLine)
                    : modalContextBudget.maxCharsPerLine;
                const capped = capTextPreservingMasks(displayName, capLimit, REDACTED_VALUE);
                displayName = capped.text;
                if (capped.truncated) {
                  textCapped = true;
                  labelTruncated = true;
                }
              } else if (
                maxLabelChars !== null &&
                displayName !== "" &&
                displayName !== REDACTED_VALUE
              ) {
                const capped = capTextPreservingMasks(displayName, maxLabelChars, REDACTED_VALUE);
                displayName = capped.text;
                if (capped.truncated) {
                  textCapped = true;
                  labelTruncated = true;
                }
              }
              let valueText = isSensitiveNode
                ? REDACTED_VALUE
                : this.redactor
                  ? this.redactor.redactText(rawValueText)
                  : rawValueText;
              if (!isSensitiveNode && maxValueChars !== null && valueText !== "") {
                const cappedVal = capTextPreservingMasks(valueText, maxValueChars, REDACTED_VALUE);
                valueText = cappedVal.text;
                if (cappedVal.truncated) textCapped = true;
              }
              const disabledTag = isPropertyTruthy(axNode, "disabled") ? " [disabled]" : "";
              const namePart = displayName !== "" ? ` ${JSON.stringify(displayName)}` : "";
              const valuePart = valueText !== "" ? ` value=${JSON.stringify(valueText)}` : "";
              const predictedPrefix = assignRef ? `[@e${state.nextRefNum}] ` : "";
              const lineText = `${"  ".repeat(depth)}${predictedPrefix}${role || "node"}${namePart}${valuePart}${disabledTag}`;

              let skipModalContext = false;
              if (isModalContextLine) {
                const extraModalBytes = lineExtraBytes(lineText);
                if (
                  modalCtxLinesUsed >= modalContextBudget.maxLines ||
                  modalCtxBytesUsed + extraModalBytes > modalContextBudget.maxBytes
                ) {
                  skipModalContext = true;
                  textCapped = true;
                }
              }

              if (!skipModalContext) {
                // Check line byte budget BEFORE allocating or recording any ref.
                if (!canPushLine(lineText)) {
                  byteBudgetExhausted = true;
                  return;
                }

                let allocatedRef: string | null = null;
                if (assignRef) {
                  allocatedRef = await addRefEntry(
                    {
                      role: lowerRole || role,
                      name,
                      frameId,
                      sessionId,
                      sessionIncarnation: frameEntry.sessionIncarnation,
                      origin: frameEntry.origin,
                      backendNodeId,
                      nodeId: domMatch?.nodeId ?? null,
                    },
                    isDispatchValid,
                  );
                  if (allocatedRef === null) {
                    return;
                  }
                }
                const priorityTier: 1 | 2 | 3 | 4 | undefined =
                  nextInModalSubtree && interactive
                    ? isPropertyTruthy(axNode, "focused")
                      ? 1
                      : 2
                    : isModalContextLine || (nextInModalSubtree && !interactive)
                      ? 3
                      : 4;
                pushLine(frameId, lineText, true, allocatedRef ?? undefined, priorityTier);
                if (backendNodeId !== null) attemptEmittedBackendIds.add(backendNodeId);
                if (assignRef && interactive && !isSensitiveNode && domMatch !== undefined) {
                  const hostInnerBtn = findIconButtonHostTarget(domMatch.node);
                  if (typeof hostInnerBtn?.backendNodeId === "number") {
                    attemptSuppressedBackendIds.add(hostInnerBtn.backendNodeId);
                  }
                }
                if (isModalContextLine) {
                  modalCtxLinesUsed += 1;
                  modalCtxBytesUsed += lineExtraBytes(lineText);
                }
                nodeCount += 1;
                if (isSensitiveNode) {
                  markSubtreeBackendIds(axNode);
                  return;
                }
                if (
                  !labelTruncated &&
                  shouldPruneRedundantTextSubtree(axNode, role, name, isSensitiveNode, rawValueText, pruneCtx)
                ) {
                  markSubtreeBackendIds(axNode);
                  return;
                }
                childSuppress =
                  !labelTruncated &&
                  (!interactiveOnly || nextInModalSubtree) &&
                  shouldSuppressCoveredStaticText(
                    axNode,
                    role,
                    name,
                    isSensitiveNode,
                    rawValueText,
                    pruneCtx,
                  );
                nextDepth = depth + 1;
              }
            } else if (isSensitiveNode) {
              markSubtreeBackendIds(axNode);
              return;
            }
          }

          if (axNode.childIds) {
            for (const childId of axNode.childIds) {
              const child = axById.get(childId);
              if (!child) continue;
              await visitAxNode(child, nextDepth, frameId, childSuppress, nextInModalSubtree);
              if (nodeBudgetExhausted || byteBudgetExhausted) return;
            }
          }
        };

        for (const rootAx of roots) {
          await visitAxNode(rootAx, baseDepth, defaultFrameId);
          if (nodeBudgetExhausted || byteBudgetExhausted) break;
        }
      };

      const captureSession = async (
        sessionId: string | null,
        defaultFrameId: string,
        baseDepth: number,
      ): Promise<void> => {
        throwIfAborted(signal);
        if (nodeBudgetExhausted || byteBudgetExhausted) return;
        const defaultFrame = state.framesById.get(defaultFrameId);
        if (!defaultFrame || !defaultFrame.allowed) {
          emitRedactedFrame(defaultFrameId, defaultFrame?.blockedCode, baseDepth);
          return;
        }
        recordFrameCaptureStart(defaultFrameId);
        // Snapshot every existing child frame's revision BEFORE calling DOM.getDocument
        // so navigations occurring between DOM indexing and child AX reads are detected.
        for (const frame of state.framesById.values()) {
          if (frame.sessionId === sessionId && frame.allowed) {
            recordFrameCaptureStart(frame.frameId);
          }
        }

        let sessionRecord: SessionRecord | undefined;
        let sessionEventRev = 0;
        let sessionPubRev = 0;
        const isSessionCaptureValid = (): boolean => {
          if (sessionId === null) {
            return this.isFrameAndAncestorsAllowed(state, defaultFrameId);
          }
          return (
            sessionRecord !== undefined &&
            state.sessionsById.get(sessionId) === sessionRecord &&
            sessionRecord.allowed &&
            sessionRecord.eventRevision === sessionEventRev &&
            sessionRecord.publicationRevision === sessionPubRev &&
            this.isFrameAndAncestorsAllowed(state, defaultFrameId)
          );
        };
        const handleInvalidSessionCapture = (): void => {
          if (requestedFrameId !== null) {
            throw new PolicyError(
              makeProtocolError(
                "STALE_ELEMENT_REF",
                `Session or ancestry for frame "${defaultFrameId}" changed during snapshot capture.`,
                "not_started",
                true,
              ),
            );
          }
          const liveFrame = state.framesById.get(defaultFrameId);
          if (liveFrame) {
            if (liveFrame.allowed && liveFrame.provisional === true) {
              pushLine(
                defaultFrameId,
                `${"  ".repeat(baseDepth)}[frame ${JSON.stringify(defaultFrameId)} pending]`,
                false,
              );
            } else if (this.isFrameAndAncestorsAllowed(state, defaultFrameId)) {
              pushLine(
                defaultFrameId,
                `${"  ".repeat(baseDepth)}[frame ${JSON.stringify(defaultFrameId)} changed during capture]`,
                false,
              );
            } else if (this.hasProvisionalAllowedAncestor(state, defaultFrameId)) {
              pushLine(
                defaultFrameId,
                `${"  ".repeat(baseDepth)}[frame ${JSON.stringify(defaultFrameId)} pending]`,
                false,
              );
            } else {
              emitRedactedFrame(
                defaultFrameId,
                liveFrame.blockedCode ?? sessionRecord?.blockedCode,
                baseDepth,
              );
            }
          }
        };

        const isFrameDispatchValid = (targetFrameId: string): boolean => {
          assertSnapshotDispatchValid();
          return isSessionCaptureValid() && this.isFrameAndAncestorsAllowed(state, targetFrameId);
        };

        if (sessionId !== null) {
          sessionRecord = state.sessionsById.get(sessionId);
          if (!sessionRecord) return;
          if (!sessionRecord.allowed || !this.isFrameAndAncestorsAllowed(state, defaultFrameId)) {
            handleInvalidSessionCapture();
            return;
          }
          sessionEventRev = sessionRecord.eventRevision;
          sessionPubRev = sessionRecord.publicationRevision;
          const enableResult = await this.ensureSessionDomainsEnabled(
            tabId,
            sessionRecord,
            attachmentGeneration,
            signal,
            {
              assertOperationValid: assertSnapshotDispatchValid,
              isSessionValid: isSessionCaptureValid,
              cdp: port,
            },
          );
          if (enableResult === "session_changed") {
            handleInvalidSessionCapture();
            return;
          }
          const geomOk = await resolveSessionGeometry(sessionRecord, isSessionCaptureValid);
          if (!geomOk) {
            handleInvalidSessionCapture();
            return;
          }
        }

        const useRootPrefetch = sessionId === null && rootPrefetched;
        const domByBackendId = useRootPrefetch ? rootDomByBackendId : new Map<number, IndexedDomNode>();
        const openShadowNodes = useRootPrefetch ? rootOpenShadowNodes : [];
        if (!useRootPrefetch) {
          assertSnapshotDispatchValid();
          await this.indexSessionDom(
            tabId,
            sessionId,
            defaultFrameId,
            attachmentGeneration,
            state,
            iframeBackendByFrameId,
            openShadowNodes,
            domByBackendId,
            signal,
            cdp,
            { collectShadowMetadata: true },
          );
          assertSnapshotDispatchValid();
        }
        if (!isSessionCaptureValid()) {
          handleInvalidSessionCapture();
          return;
        }

        const shadowCache = getSessionShadowCache(
          sessionId,
          sessionRecord ? sessionRecord.incarnation : null,
        );
        appendOpenShadowNodes(shadowCache, openShadowNodes);
        if (inlineFallbackInteractive) {
          const shadowSessionKey = `${sessionId ?? "__root__"}:${sessionRecord ? sessionRecord.incarnation : "null"}`;
          if (!seenCachedShadowSessions.has(shadowSessionKey)) {
            seenCachedShadowSessions.add(shadowSessionKey);
            cachedShadowSessions.push({
              sessionId,
              sessionIncarnation: sessionRecord ? sessionRecord.incarnation : null,
              defaultFrameId,
              baseDepth,
              shadowCache,
              isSessionValid: isSessionCaptureValid,
            });
          }
        }

        const resolveSensitiveForCoverage = (
          node: AxPruneNodeLike,
          nodeLowerRole: string,
        ): boolean => {
          const bId = typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : null;
          const dMatch = bId !== null ? domByBackendId.get(bId) : undefined;
          return (
            (dMatch !== undefined && isSensitiveInputAttrs(dMatch.nodeName, dMatch.attributes)) ||
            isPropertyTruthy(node as CdpAxNode, "protected") ||
            (dMatch === undefined && INPUT_LIKE_ROLES.has(nodeLowerRole))
          );
        };

        // Trusted per-frame origin header line.
        if (requestedFrameId === null || requestedFrameId === defaultFrameId) {
          if (
            !pushLine(
              defaultFrameId,
              `${"  ".repeat(baseDepth)}# frame ${JSON.stringify(defaultFrameId)} origin=${defaultFrame.origin}`,
              false,
            )
          ) {
            return;
          }
        }

        const attemptEmittedBackendIds = new Set<number>();
        const attemptSuppressedBackendIds = new Set<number>();
        const axRes = useRootPrefetch
          ? rootAxRes
          : await port.sendCommand<CdpGetFullAxTreeResult>(
              makeTarget(tabId, sessionId),
              "Accessibility.getFullAXTree",
              undefined,
              attachmentGeneration,
              signal,
            );
        const axNodesComplete = Array.isArray(axRes?.nodes);
        const axNodes = axNodesComplete ? axRes!.nodes! : [];
        if (axNodesComplete) {
          axCompleteFrameIds.add(defaultFrameId);
          axCompleteFrameMeta.set(defaultFrameId, {
            sessionIncarnation: sessionRecord ? sessionRecord.incarnation : null,
            childDocRev: state.childDocRevisionByFrame.get(defaultFrameId) ?? 0,
          });
        } else {
          shadowIncomplete = true;
        }
        buildShadowCoverageSets(shadowCache, {
          axNodes,
          includeHidden,
          domByBackendId,
          isSensitiveAxNode: resolveSensitiveForCoverage,
          isInteractiveAxRole: isInteractiveRole,
        });
        if (inlineFallbackInteractive) {
          cachedAxBlocks.push({
            sessionId,
            defaultFrameId,
            baseDepth,
            axNodes,
            domByBackendId,
            shadowCache,
          });
        }
        await processAxTree(
          axNodes,
          defaultFrameId,
          sessionId,
          baseDepth,
          domByBackendId,
          shadowCache,
          attemptEmittedBackendIds,
          attemptSuppressedBackendIds,
          isFrameDispatchValid,
        );
        if (!isSessionCaptureValid()) {
          handleInvalidSessionCapture();
          return;
        }

        // Fetch AX trees explicitly for allowed same-process child frames owned by this session.
        const snapshotSessionFrames = Array.from(state.framesById.values());
        for (const frame of snapshotSessionFrames) {
          if (nodeBudgetExhausted || byteBudgetExhausted) {
            shadowIncomplete = true;
            break;
          }
          if (frame.frameId === defaultFrameId) continue;
          if (frame.sessionId !== sessionId) continue;
          assertSnapshotDispatchValid();
          if (!isSessionCaptureValid()) {
            handleInvalidSessionCapture();
            return;
          }
          if (!frame.allowed || !this.isFrameAndAncestorsAllowed(state, frame.frameId)) {
            if (requestedFrameId === null) {
              emitRedactedFrame(frame.frameId, frame.blockedCode, baseDepth + 1);
            }
            continue;
          }
          if (requestedFrameId !== null && frame.frameId !== requestedFrameId) continue;
          recordFrameCaptureStart(frame.frameId);
          try {
            const childAx = await port.sendCommand<CdpGetFullAxTreeResult>(
              makeTarget(tabId, sessionId),
              "Accessibility.getFullAXTree",
              { frameId: frame.frameId },
              attachmentGeneration,
              signal,
            );
            const childNodesComplete = Array.isArray(childAx?.nodes);
            const childNodes = childNodesComplete ? childAx!.nodes! : [];
            if (childNodesComplete) {
              axCompleteFrameIds.add(frame.frameId);
              axCompleteFrameMeta.set(frame.frameId, {
                sessionIncarnation: sessionRecord ? sessionRecord.incarnation : null,
                childDocRev: state.childDocRevisionByFrame.get(frame.frameId) ?? 0,
              });
            } else {
              shadowIncomplete = true;
            }
            if (childNodes.length > 0) {
              buildShadowCoverageSets(shadowCache, {
                axNodes: childNodes,
                includeHidden,
                domByBackendId,
                isSensitiveAxNode: resolveSensitiveForCoverage,
                isInteractiveAxRole: isInteractiveRole,
              });
            }
            if (inlineFallbackInteractive && childNodes.length > 0) {
              cachedAxBlocks.push({
                sessionId,
                defaultFrameId: frame.frameId,
                baseDepth: baseDepth + 1,
                axNodes: childNodes,
                domByBackendId,
                shadowCache,
              });
            }
            if (childNodes.length > 0) {
              if (
                !pushLine(
                  frame.frameId,
                  `${"  ".repeat(baseDepth + 1)}# frame ${JSON.stringify(frame.frameId)} origin=${frame.origin}`,
                  false,
                )
              ) {
                break;
              }
              await processAxTree(
                childNodes,
                frame.frameId,
                sessionId,
                baseDepth + 1,
                domByBackendId,
                shadowCache,
                attemptEmittedBackendIds,
                attemptSuppressedBackendIds,
                isFrameDispatchValid,
              );
              if (!isSessionCaptureValid()) {
                handleInvalidSessionCapture();
                return;
              }
            }
          } catch (err) {
            if (isAbortError(err) || signal?.aborted) throw err;
            shadowIncomplete = true;
            pushLine(
              frame.frameId,
              `${"  ".repeat(baseDepth + 1)}[frame ${JSON.stringify(frame.frameId)} unavailable]`,
              false,
            );
          }
        }

        // Include pierced open Shadow DOM interactive/semantic/readable nodes not covered by AX tree.
        const shadowDepth = baseDepth + 1;
        const orderedShadowNodes = orderShadowCandidates(openShadowNodes);
        for (const shadowNode of orderedShadowNodes) {
          throwIfAborted(signal);
          if (nodeBudgetExhausted || byteBudgetExhausted) {
            shadowIncomplete = true;
            break;
          }
          // Apply requestedFrameId filter BEFORE marking shadowIncomplete for incomplete frames.
          if (requestedFrameId !== null && shadowNode.frameId !== requestedFrameId) continue;
          // Zero-cost filters BEFORE any CDP probe.
          if (!isFrameAxComplete(shadowNode.frameId)) {
            shadowIncomplete = true;
            continue;
          }
          if (
            !canRecoverShadowBackendId(
              shadowNode.backendNodeId,
              shadowCache,
              attemptEmittedBackendIds,
              attemptSuppressedBackendIds,
            )
          ) {
            continue;
          }
          assertSnapshotDispatchValid();
          if (!isSessionCaptureValid()) {
            handleInvalidSessionCapture();
            return;
          }
          const frameEntry = state.framesById.get(shadowNode.frameId);
          if (!frameEntry || !frameEntry.allowed || !this.isFrameAndAncestorsAllowed(state, shadowNode.frameId)) {
            continue;
          }
          if (!includeHidden && shadowNode.inHiddenSubtree) continue;

          if (shadowDepth > maxDepth) {
            depthLimited = true;
            continue;
          }
          const prepared = prepareShadowCandidate(shadowNode, interactiveOnly);
          if (!prepared) continue;
          const isPrimaryShadowModalContext = interactiveOnly && prepared.shadowTier === 3;
          if (isPrimaryShadowModalContext && modalCtxLinesUsed >= modalContextBudget.maxLines) {
            textCapped = true;
            continue;
          }

          assertSnapshotDispatchValid();
          if (!isSessionCaptureValid()) {
            handleInvalidSessionCapture();
            return;
          }
          if (!this.isFrameAndAncestorsAllowed(state, shadowNode.frameId)) {
            continue;
          }

          let boxRes: { box: BoundingBox; contentQuad: number[] } | null = null;
          let premeasuredAncestorFrameDeps: AncestorFrameDependency[] | undefined;
          if (!includeHidden) {
            // Capture ancestor deps BEFORE awaiting DOM.getBoxModel so post-await
            // validation checks the pre-measurement ancestry.
            premeasuredAncestorFrameDeps =
              shadowNode.frameId !== state.rootFrameId
                ? this.collectAncestorFrameDeps(
                    state,
                    state.framesById.get(shadowNode.frameId)?.parentFrameId ?? null,
                  )
                : undefined;
            const cachedBox =
              shadowNode.backendNodeId !== null &&
              shadowCache.boxCache.has(shadowNode.backendNodeId);
            const cachedVisibility =
              shadowNode.backendNodeId !== null &&
              shadowCache.visibilityCache.has(shadowNode.backendNodeId);
            if (cachedBox) {
              boxRes = shadowCache.boxCache.get(shadowNode.backendNodeId!) ?? null;
            } else {
              if (
                shadowProbeCount >= MAX_SHADOW_BOX_PROBES ||
                shadowProbeElapsedMs >= MAX_SHADOW_PROBE_MS
              ) {
                shadowIncomplete = true;
                break;
              }
              shadowProbeCount += 1;
              const boxProbeStart = Date.now();
              try {
                boxRes = await this.getNodeBox(
                  tabId,
                  sessionId,
                  shadowNode.backendNodeId,
                  shadowNode.nodeId,
                  attachmentGeneration,
                  signal,
                  cdp,
                );
              } finally {
                shadowProbeElapsedMs += Math.max(0, Date.now() - boxProbeStart);
              }
              if (shadowNode.backendNodeId !== null) {
                shadowCache.boxCache.set(shadowNode.backendNodeId, boxRes);
              }
            }
            assertSnapshotDispatchValid();
            if (!isSessionCaptureValid()) {
              handleInvalidSessionCapture();
              return;
            }
            if (!this.isFrameAndAncestorsAllowed(state, shadowNode.frameId)) {
              continue;
            }
            if (!boxRes || boxRes.box.width <= 0 || boxRes.box.height <= 0) {
              continue;
            }
            let probeResult: ShadowProbeResult;
            if (cachedVisibility) {
              probeResult = shadowCache.visibilityCache.get(shadowNode.backendNodeId!)!;
            } else {
              if (shadowProbeElapsedMs >= MAX_SHADOW_PROBE_MS) {
                shadowIncomplete = true;
                break;
              }
              probeResult = await probeShadowVisibility(
                sessionId,
                shadowCache,
                shadowNode.backendNodeId,
                shadowNode.nodeId,
              );
            }
            if (probeResult.modalSearchIncomplete) {
              shadowIncomplete = true;
            }
            assertSnapshotDispatchValid();
            if (!isSessionCaptureValid()) {
              handleInvalidSessionCapture();
              return;
            }
            if (!this.isFrameAndAncestorsAllowed(state, shadowNode.frameId)) {
              continue;
            }
            if (!probeResult.visible) {
              continue;
            }
          }

          if (nodeCount >= maxNodes) {
            nodeBudgetExhausted = true;
            shadowIncomplete = true;
            break;
          }

          const lineText = formatShadowCandidateLine(shadowDepth, prepared, state.nextRefNum);
          if (isPrimaryShadowModalContext) {
            const extraModalBytes = lineExtraBytes(lineText);
            if (
              modalCtxLinesUsed >= modalContextBudget.maxLines ||
              modalCtxBytesUsed + extraModalBytes > modalContextBudget.maxBytes
            ) {
              textCapped = true;
              continue;
            }
          }

          const needsFrameHeader = lastEmittedFrameId !== shadowNode.frameId;
          const headerDepth = shadowNode.frameId === defaultFrameId ? baseDepth : baseDepth + 1;
          const frameHeaderLine = needsFrameHeader
            ? `${"  ".repeat(headerDepth)}# frame ${JSON.stringify(shadowNode.frameId)} origin=${frameEntry.origin}`
            : null;
          const headerExtra = frameHeaderLine !== null ? lineExtraBytes(frameHeaderLine) : 0;
          const nodeExtra =
            frameHeaderLine !== null
              ? computeLineExtraBytes(
                  true,
                  lineText,
                  maxSerializedContentBytes !== null,
                  doubleEscapeBudget,
                )
              : lineExtraBytes(lineText);
          if (contentBytes + headerExtra + nodeExtra > effectiveContentByteLimit) {
            byteBudgetExhausted = true;
            shadowIncomplete = true;
            break;
          }

          let allocatedRef: string | null = null;
          if (prepared.assignShadowRef) {
            allocatedRef = await addRefEntry(
              {
                role: prepared.role,
                name: prepared.name,
                frameId: shadowNode.frameId,
                sessionId,
                sessionIncarnation: frameEntry.sessionIncarnation,
                origin: frameEntry.origin,
                backendNodeId: shadowNode.backendNodeId,
                nodeId: shadowNode.nodeId,
                premeasuredBox: boxRes,
                premeasuredAncestorFrameDeps,
              },
              isFrameDispatchValid,
            );
            if (allocatedRef === null) {
              continue;
            }
          }
          if (prepared.labelTruncated) textCapped = true;
          if (frameHeaderLine !== null) {
            if (!pushLine(shadowNode.frameId, frameHeaderLine, false)) {
              shadowIncomplete = true;
              break;
            }
          }
          pushLine(shadowNode.frameId, lineText, true, allocatedRef ?? undefined, prepared.shadowTier);
          if (isPrimaryShadowModalContext) {
            modalCtxLinesUsed += 1;
            modalCtxBytesUsed += nodeExtra;
          }
          if (shadowNode.backendNodeId !== null) {
            attemptEmittedBackendIds.add(shadowNode.backendNodeId);
          }
          nodeCount += 1;
        }
      };

      if (!targetingOopif) {
        await captureSession(null, rootFrame.frameId, 0);
      } else {
        // Index root DOM strictly to collect OOPIF iframe quads for coordinate projection.
        await this.indexSessionDom(
          tabId,
          null,
          rootFrame.frameId,
          attachmentGeneration,
          state,
          iframeBackendByFrameId,
          [],
          new Map(),
          signal,
          cdp,
        );
      }

      // Report any disallowed same-process frames discovered under root in Page.getFrameTree.
      if (requestedFrameId === null) {
        for (const frame of state.framesById.values()) {
          if (frame.sessionId === null && !frame.allowed) {
            emitRedactedFrame(frame.frameId, frame.blockedCode, 1);
          }
        }
      }

      // Traverse flattened OOPIF child sessions with per-child error isolation.
      const snapshotSessions = Array.from(state.sessionsById.values());
      for (const session of snapshotSessions) {
        throwIfAborted(signal);
        if (nodeBudgetExhausted || byteBudgetExhausted) break;
        const frameId = session.sessionRootFrameId;
        const matchesRequested =
          requestedFrameId === null || session.sessionId === snapshotTargetFrame.sessionId;
        if (!matchesRequested) {
          continue;
        }
        const frameEntry = state.framesById.get(frameId);
        if (!session.allowed || (frameEntry && !frameEntry.allowed)) {
          emitRedactedFrame(frameId, session.blockedCode ?? frameEntry?.blockedCode, 1);
          continue;
        }
        if (
          frameEntry?.provisional === true ||
          this.hasProvisionalAllowedAncestor(state, frameId)
        ) {
          if (requestedFrameId !== null) {
            throw new PolicyError(
              makeProtocolError(
                "STALE_ELEMENT_REF",
                `Requested frame "${frameId}" is still provisional.`,
                "not_started",
                true,
              ),
            );
          }
          pushLine(frameId, `  [frame ${JSON.stringify(frameId)} pending]`, false);
          continue;
        }
        if (!this.isFrameAndAncestorsAllowed(state, frameId)) {
          emitRedactedFrame(frameId, frameEntry?.blockedCode ?? session.blockedCode, 1);
          continue;
        }
        recordFrameCaptureStart(frameId);
        try {
          await captureSession(session.sessionId, frameId, targetingOopif ? 0 : 1);
        } catch (err) {
          if (
            isAbortError(err) ||
            signal?.aborted ||
            (requestedFrameId !== null && err instanceof PolicyError)
          ) {
            throw err;
          }
          pushLine(
            frameId,
            `${"  ".repeat(targetingOopif ? 0 : 1)}[frame ${JSON.stringify(frameId)} unavailable]`,
            false,
          );
        }
      }

      const rebuildInteractiveFallback = async (): Promise<boolean> => {
        const fbLines: Array<{
          frameId: string;
          text: string;
          isNode: boolean;
          ref?: string;
          priorityTier?: 1 | 2 | 3 | 4;
          statusPriority?: boolean;
        }> = [];
        const fbRefMap = new Map<string, ElementRefEntry>();
        const fbVisibleRefs: ElementRefEntry[] = [];
        const fbRefsMeta: SnapshotRefMeta[] = [];
        const fbBundle = { refMap: fbRefMap, visibleRefs: fbVisibleRefs, refsMeta: fbRefsMeta };
        const getFbSessionSet = (
          map: Map<string | null, Set<number>>,
          sid: string | null,
        ): Set<number> => {
          let set = map.get(sid);
          if (!set) {
            set = new Set<number>();
            map.set(sid, set);
          }
          return set;
        };
        const fbAttemptEmittedBySession = new Map<string | null, Set<number>>();
        const fbAttemptSuppressedBySession = new Map<string | null, Set<number>>();
        const fbAttemptActionableBySession = new Map<string | null, Set<number>>();
        let fbNodeCount = 0;
        let fbContentBytes = 0;
        let fbNodeBudgetExhausted = false;
        let fbByteBudgetExhausted = false;
        let fbDepthLimited = false;
        let fbTextCapped = false;
        let fbLastEmittedFrameId: string | null = null;
        const useJsonEscaping = maxSerializedContentBytes !== null;

        interface FallbackCandidate {
          preorder: number;
          subOrder: number;
          tier: 1 | 2 | 3 | 4;
          group: 1 | 2;
          isShadow: boolean;
          sessionId: string | null;
          headerDepth: number;
          frameId: string;
          frameOrigin: string;
          sessionIncarnation: number | null;
          backendNodeId: number | null;
          nodeId: number | null;
          role: string;
          lowerRole: string;
          name: string;
          displayName: string;
          valueText: string;
          disabledTag: string;
          depth: number;
          assignRef: boolean;
          interactive: boolean;
          isModalContext: boolean;
          isStatusPriority: boolean;
          isFocusedPriority: boolean;
          isSensitiveNode: boolean;
          labelTruncated?: boolean;
          suppressedInnerButtonBackendId?: number;
          premeasuredBox?: { box: BoundingBox; contentQuad: number[] } | null;
          premeasuredAncestorFrameDeps?: ReadonlyArray<AncestorFrameDependency>;
        }

        const seenFallbackAxKeys = new Set<string>();
        const group1Candidates: FallbackCandidate[] = [];
        const group2Candidates: FallbackCandidate[] = [];
        const frameLastPreorder = new Map<string, number>();
        let preorderSeq = 0;

        for (const block of cachedAxBlocks) {
          const axById = new Map<string, CdpAxNode>();
          const hasParent = new Set<string>();
          for (const n of block.axNodes) {
            axById.set(n.nodeId, n);
            if (n.childIds) {
              for (const cid of n.childIds) hasParent.add(cid);
            }
          }
          const roots = block.axNodes.filter(
            (n) => !hasParent.has(n.nodeId) && (!n.parentId || !axById.has(n.parentId)),
          );
          const visited = new Set<string>();
          const resolveIsSensitiveFb = (node: AxPruneNodeLike, nodeLowerRole: string): boolean => {
            const bId = typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : null;
            const dMatch = bId !== null ? block.domByBackendId.get(bId) : undefined;
            return (
              (dMatch !== undefined && isSensitiveInputAttrs(dMatch.nodeName, dMatch.attributes)) ||
              isPropertyTruthy(node as CdpAxNode, "protected") ||
              (dMatch === undefined && INPUT_LIKE_ROLES.has(nodeLowerRole))
            );
          };
          const resolveIsOverlayFb = (node: AxPruneNodeLike): boolean => {
            const bId = typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : null;
            const dMatch = bId !== null ? block.domByBackendId.get(bId) : undefined;
            return Boolean(
              dMatch && (dMatch.inOverlay || isOverlayElement(dMatch.nodeName, dMatch.attributes)),
            );
          };
          const markFbSuppressed = (node: CdpAxNode, mVisited = new Set<string>()): void => {
            if (mVisited.has(node.nodeId)) return;
            mVisited.add(node.nodeId);
            if (typeof node.backendDOMNodeId === "number") {
              getFbSessionSet(fbAttemptSuppressedBySession, block.sessionId).add(
                node.backendDOMNodeId,
              );
            }
            if (node.childIds) {
              for (const cid of node.childIds) {
                const child = axById.get(cid);
                if (child) markFbSuppressed(child, mVisited);
              }
            }
          };

          const collectNode = (
            axNode: CdpAxNode,
            depth: number,
            inheritedFrameId: string,
            inModalSubtree: boolean,
            inStatusSubtree: boolean,
            suppressCoveredStaticText: boolean,
          ): void => {
            const axKey = `${block.sessionId ?? "root"}:${axNode.nodeId}`;
            if (visited.has(axKey)) return;
            visited.add(axKey);

            const frameId =
              typeof axNode.frameId === "string" && axNode.frameId !== ""
                ? axNode.frameId
                : inheritedFrameId;
            const frameEntry = state.framesById.get(frameId);
            if (!frameEntry || !frameEntry.allowed || !this.isFrameAndAncestorsAllowed(state, frameId)) {
              return;
            }
            recordFrameCaptureStart(frameId);

            const role = axString(axNode.role);
            const lowerRole = role.toLowerCase();
            const backendNodeId =
              typeof axNode.backendDOMNodeId === "number" ? axNode.backendDOMNodeId : null;
            if (role === "InlineTextBox") {
              if (backendNodeId !== null) {
                getFbSessionSet(fbAttemptSuppressedBySession, block.sessionId).add(backendNodeId);
              }
              return;
            }
            const domMatch =
              backendNodeId !== null ? block.domByBackendId.get(backendNodeId) : undefined;
            if (domMatch && (domMatch.inOverlay || isOverlayElement(domMatch.nodeName, domMatch.attributes))) {
              markFbSuppressed(axNode);
              return;
            }
            const isSensitiveNode =
              (domMatch !== undefined && isSensitiveInputAttrs(domMatch.nodeName, domMatch.attributes)) ||
              isPropertyTruthy(axNode, "protected") ||
              (domMatch === undefined && INPUT_LIKE_ROLES.has(lowerRole));
            const isHidden = isPropertyTruthy(axNode, "hidden");
            const shouldSkipSelf = axNode.ignored === true || (isHidden && !includeHidden);
            if (isSensitiveNode && shouldSkipSelf) {
              markFbSuppressed(axNode);
              return;
            }

            const inRequestedFrame = requestedFrameId === null || frameId === requestedFrameId;
            if (!shouldSkipSelf && inRequestedFrame && depth > maxDepth) {
              fbDepthLimited = true;
              return;
            }

            const isDomHidden = domMatch?.inHiddenSubtree === true;
            const isModalSelf =
              !shouldSkipSelf &&
              inRequestedFrame &&
              !isDomHidden &&
              (MODAL_ROLES.has(lowerRole) || domMatch?.inModalSubtree === true);
            const statusName = firstNonEmptyTrimmed(
              axString(axNode.name),
              domMatch?.attributes["aria-label"],
              domMatch?.attributes.title,
            );
            const isStatusSelf =
              !shouldSkipSelf &&
              inRequestedFrame &&
              !isDomHidden &&
              (isStatusLandmark(lowerRole, statusName) || domMatch?.inStatusSubtree === true);
            const nextInModal = !isDomHidden && (inModalSubtree || isModalSelf);
            const nextInStatus = !isDomHidden && !nextInModal && (inStatusSubtree || isStatusSelf);
            const priority = classifyFallbackPriority(
              axNode,
              lowerRole,
              !shouldSkipSelf && inRequestedFrame && !isDomHidden,
              !isDomHidden && (inModalSubtree || inStatusSubtree),
            );
            let nextDepth = depth;
            let childSuppress = suppressCoveredStaticText;

            const isSkippedCustomButtonHostFb =
              !isSensitiveNode &&
              domMatch !== undefined &&
              shouldSuppressCustomButtonHost(domMatch.node, block.shadowCache);

            if (
              !shouldSkipSelf &&
              inRequestedFrame &&
              !isSkippedCustomButtonHostFb &&
              !seenFallbackAxKeys.has(axKey)
            ) {
              const rawName = sanitizeOutgoingString(axString(axNode.name)).trim();
              const inheritedHostName =
                !isSensitiveNode && lowerRole === "button" && domMatch?.hostLabel
                  ? resolveInheritedHostButtonLabel(domMatch.hostLabel, rawName)
                  : null;
              const effectiveRawName = inheritedHostName ?? rawName;
              const rawValueText = sanitizeOutgoingString(axString(axNode.value)).trim();
              const hasExcludedLabelRef =
                domMatch !== undefined &&
                referencesExcludedLabelId(domMatch.attributes, domMatch.excludedLabelIds);
              const shouldRedactName =
                hasExcludedLabelRef ||
                (isSensitiveNode &&
                  effectiveRawName !== "" &&
                  ((rawValueText !== "" && effectiveRawName.includes(rawValueText)) ||
                    (domMatch === undefined && (lowerRole === "listbox" || lowerRole === "combobox"))));
              const redactedNameBase = shouldRedactName ? REDACTED_VALUE : effectiveRawName;
              const name =
                this.redactor && !shouldRedactName
                  ? this.redactor.redactText(redactedNameBase)
                  : redactedNameBase;
              const interactive = isInteractiveRole(lowerRole);
              const isModalHeader = !interactive && !isDomHidden && MODAL_ROLES.has(lowerRole) && name !== "";
              const isStatusHeader =
                !interactive &&
                !isDomHidden &&
                !nextInModal &&
                isStatusLandmark(lowerRole, name) &&
                name !== "";
              const isModalText =
                !interactive &&
                !isSensitiveNode &&
                !isDomHidden &&
                nextInModal &&
                (lowerRole === "heading" || role === "StaticText") &&
                name !== "";
              const isStatusText =
                !interactive &&
                !isSensitiveNode &&
                !isDomHidden &&
                !nextInModal &&
                nextInStatus &&
                (lowerRole === "heading" || role === "StaticText") &&
                name !== "";
              const isSuppressedStatic =
                suppressCoveredStaticText && role === "StaticText" && !isSensitiveNode && !interactive;

              if (isSuppressedStatic) {
                markFbSuppressed(axNode);
                return;
              }

              const isModalContext = isModalHeader || isModalText;
              const includeCandidate = interactive || isModalContext || isStatusHeader || isStatusText;
              if (includeCandidate) {
                let displayName = name;
                let labelTruncated = false;
                if ((isModalContext || isStatusHeader || isStatusText) && displayName !== "") {
                  const ctxCap =
                    maxLabelChars !== null
                      ? Math.min(maxLabelChars, modalContextBudget.maxCharsPerLine)
                      : modalContextBudget.maxCharsPerLine;
                  const capped = capTextPreservingMasks(displayName, ctxCap, REDACTED_VALUE);
                  displayName = capped.text;
                  if (capped.truncated) {
                    fbTextCapped = true;
                    labelTruncated = true;
                  }
                } else if (
                  maxLabelChars !== null &&
                  displayName !== "" &&
                  displayName !== REDACTED_VALUE
                ) {
                  const capped = capTextPreservingMasks(displayName, maxLabelChars, REDACTED_VALUE);
                  displayName = capped.text;
                  if (capped.truncated) {
                    fbTextCapped = true;
                    labelTruncated = true;
                  }
                }
                let valueText = isSensitiveNode
                  ? REDACTED_VALUE
                  : this.redactor
                    ? this.redactor.redactText(rawValueText)
                    : rawValueText;
                if (!isSensitiveNode && maxValueChars !== null && valueText !== "") {
                  const cappedVal = capTextPreservingMasks(valueText, maxValueChars, REDACTED_VALUE);
                  valueText = cappedVal.text;
                  if (cappedVal.truncated) fbTextCapped = true;
                }
                const disabledTag = isPropertyTruthy(axNode, "disabled") ? " [disabled]" : "";
                const isFocusedSelf = priority.shouldConsider && !nextInModal && !nextInStatus;
                const tier: 1 | 2 | 3 | 4 =
                  nextInModal && interactive
                    ? isPropertyTruthy(axNode, "focused")
                      ? 1
                      : 2
                    : isModalContext
                      ? 3
                      : 4;
                const group: 1 | 2 = tier <= 3 ? 1 : 2;
                const curPreorder = preorderSeq++;
                frameLastPreorder.set(frameId, curPreorder);
                const suppressedInnerBtn =
                  interactive && !isSensitiveNode && domMatch !== undefined
                    ? findIconButtonHostTarget(domMatch.node)
                    : null;
                const suppressedInnerButtonBackendId =
                  typeof suppressedInnerBtn?.backendNodeId === "number"
                    ? suppressedInnerBtn.backendNodeId
                    : undefined;
                const candidate: FallbackCandidate = {
                  preorder: curPreorder,
                  subOrder: 0,
                  tier,
                  group,
                  isShadow: false,
                  sessionId: block.sessionId,
                  headerDepth: block.baseDepth,
                  frameId,
                  frameOrigin: frameEntry.origin,
                  sessionIncarnation: frameEntry.sessionIncarnation,
                  backendNodeId,
                  nodeId: domMatch?.nodeId ?? null,
                  role,
                  lowerRole,
                  name,
                  displayName,
                  valueText,
                  disabledTag,
                  depth,
                  assignRef: interactive,
                  interactive,
                  isModalContext,
                  isStatusPriority: isStatusHeader || (nextInStatus && !nextInModal),
                  isFocusedPriority: isFocusedSelf,
                  isSensitiveNode,
                  ...(suppressedInnerButtonBackendId !== undefined
                    ? { suppressedInnerButtonBackendId }
                    : {}),
                };
                if (group === 1) {
                  group1Candidates.push(candidate);
                } else {
                  group2Candidates.push(candidate);
                }
                seenFallbackAxKeys.add(axKey);
                nextDepth = depth + 1;

                const pruneCtxFb = {
                  axById,
                  rootFrameId: frameId,
                  includeHidden,
                  structuralContainerRoles: STRUCTURAL_CONTAINER_ROLES,
                  isSensitiveNode: resolveIsSensitiveFb,
                  isOverlayNode: resolveIsOverlayFb,
                  getsRef: (childLower: string, childName: string) =>
                    isInteractiveRole(childLower) ||
                    (!interactiveOnly && isSemanticRefRole(childLower, childName)),
                  resolveText: (raw: string) => {
                    const sanitized = sanitizeOutgoingString(raw).trim();
                    return this.redactor ? this.redactor.redactText(sanitized) : sanitized;
                  },
                };
                if (isSensitiveNode) {
                  markFbSuppressed(axNode);
                  return;
                }
                if (
                  !labelTruncated &&
                  shouldPruneRedundantTextSubtree(axNode, role, name, isSensitiveNode, rawValueText, pruneCtxFb)
                ) {
                  markFbSuppressed(axNode);
                  return;
                }
                childSuppress =
                  !labelTruncated &&
                  shouldSuppressCoveredStaticText(
                    axNode,
                    role,
                    name,
                    isSensitiveNode,
                    rawValueText,
                    pruneCtxFb,
                  );
              } else if (isSensitiveNode) {
                markFbSuppressed(axNode);
                return;
              }
            }

            if (isSensitiveNode) return;
            if (axNode.childIds) {
              for (const cid of axNode.childIds) {
                const child = axById.get(cid);
                if (!child) continue;
                collectNode(child, nextDepth, frameId, nextInModal, nextInStatus, childSuppress);
              }
            }
          };

          for (const rootAx of roots) {
            collectNode(rootAx, block.baseDepth, block.defaultFrameId, false, false, false);
          }
        }

        const compareCandidates = (a: FallbackCandidate, b: FallbackCandidate): number =>
          a.preorder !== b.preorder ? a.preorder - b.preorder : a.subOrder - b.subOrder;

        const formatCandidateLine = (c: FallbackCandidate, predictedRefNum: number): string => {
          const namePart = c.displayName !== "" ? ` ${JSON.stringify(c.displayName)}` : "";
          const valuePart = c.valueText !== "" ? ` value=${JSON.stringify(c.valueText)}` : "";
          const predictedPrefix = c.assignRef ? `[@e${predictedRefNum}] ` : "";
          const shadowSuffix = c.isShadow ? " [shadow]" : "";
          return `${"  ".repeat(c.depth)}${predictedPrefix}${c.role || "node"}${namePart}${valuePart}${c.disabledTag}${shadowSuffix}`;
        };

        const computeGroup1EmissionBytes = (
          items: ReadonlyArray<FallbackCandidate>,
        ): { fits: boolean; totalBytes: number; lineCount: number } => {
          const ordered = [...items].sort(compareCandidates);
          let bytes = 0;
          let count = 0;
          let lastFrame: string | null = null;
          let refOffset = 0;
          for (const item of ordered) {
            const lineText = formatCandidateLine(item, state.nextRefNum + refOffset);
            const plan = planFallbackEmission({
              currentBytes: bytes,
              lineCount: count,
              byteLimit: effectiveContentByteLimit,
              useJsonEscaping,
              doubleEscape: doubleEscapeBudget,
              lastEmittedFrameId: lastFrame,
              frameId: item.frameId,
              frameOrigin: item.frameOrigin,
              headerDepth: item.headerDepth,
              nodeLine: lineText,
            });
            if (!plan.fits) {
              return { fits: false, totalBytes: bytes + plan.totalExtraBytes, lineCount: count };
            }
            bytes += plan.totalExtraBytes;
            count += plan.headerLine !== null ? 2 : 1;
            lastFrame = item.frameId;
            if (item.assignRef) refOffset += 1;
          }
          return { fits: true, totalBytes: bytes, lineCount: count };
        };

        const emitCandidate = async (c: FallbackCandidate): Promise<boolean> => {
          if (
            c.suppressedInnerButtonBackendId !== undefined &&
            getFbSessionSet(fbAttemptActionableBySession, c.sessionId).has(
              c.suppressedInnerButtonBackendId,
            )
          ) {
            return false;
          }
          if (fbNodeCount >= maxNodes) {
            fbNodeBudgetExhausted = true;
            return false;
          }
          const lineText = formatCandidateLine(c, state.nextRefNum);
          const plan = planFallbackEmission({
            currentBytes: fbContentBytes,
            lineCount: fbLines.length,
            byteLimit: effectiveContentByteLimit,
            useJsonEscaping,
            doubleEscape: doubleEscapeBudget,
            lastEmittedFrameId: fbLastEmittedFrameId,
            frameId: c.frameId,
            frameOrigin: c.frameOrigin,
            headerDepth: c.headerDepth,
            nodeLine: lineText,
          });
          if (!plan.fits) {
            fbByteBudgetExhausted = true;
            return false;
          }
          let allocatedRef: string | null = null;
          if (c.assignRef) {
            allocatedRef = await addRefEntry(
              {
                role: c.lowerRole || c.role,
                name: c.name,
                frameId: c.frameId,
                sessionId: c.sessionId,
                sessionIncarnation: c.sessionIncarnation,
                origin: c.frameOrigin,
                backendNodeId: c.backendNodeId,
                nodeId: c.nodeId,
                premeasuredBox: c.premeasuredBox !== undefined ? c.premeasuredBox : null,
                ...(c.premeasuredAncestorFrameDeps !== undefined
                  ? { premeasuredAncestorFrameDeps: c.premeasuredAncestorFrameDeps }
                  : {}),
              },
              undefined,
              fbBundle,
            );
            if (allocatedRef === null) return false;
          }
          if (c.labelTruncated) fbTextCapped = true;
          if (plan.headerLine !== null) {
            fbLines.push({ frameId: c.frameId, text: plan.headerLine, isNode: false });
          }
          fbLines.push({
            frameId: c.frameId,
            text: lineText,
            isNode: true,
            ...(allocatedRef !== null ? { ref: allocatedRef } : {}),
            priorityTier: c.tier,
            ...(c.isStatusPriority ? { statusPriority: true } : {}),
          });
          fbContentBytes += plan.totalExtraBytes;
          fbLastEmittedFrameId = c.frameId;
          if (c.backendNodeId !== null) {
            getFbSessionSet(fbAttemptEmittedBySession, c.sessionId).add(c.backendNodeId);
            if (allocatedRef !== null && c.interactive) {
              getFbSessionSet(fbAttemptActionableBySession, c.sessionId).add(c.backendNodeId);
            }
          }
          if (c.suppressedInnerButtonBackendId !== undefined) {
            getFbSessionSet(fbAttemptSuppressedBySession, c.sessionId).add(
              c.suppressedInnerButtonBackendId,
            );
          }
          fbNodeCount += 1;
          return true;
        };

        // Recover open-shadow candidates from cached session DOM (modal-first),
        // respecting session-scoped emitted/suppressed backend IDs (e.g. 8003)
        // and reusing shadowCache boxes/visibility/probe budget.
        interface PendingShadowFb {
          shadowSession: CachedShadowSession;
          shadowNode: IndexedDomNode;
          prepared: PreparedShadowCandidate;
          shadowDepth: number;
          frameEntry: FrameEntry;
          preorder: number;
          subOrder: number;
          ordinaryOrder: number;
        }
        const pendingModalShadow: PendingShadowFb[] = [];
        const pendingStatusShadow: PendingShadowFb[] = [];
        const pendingRestShadow: PendingShadowFb[] = [];
        const shadowSubOrderByFrame = new Map<string, number>();
        let nextOrdinaryShadowOrder = 0;
        for (const shadowSession of cachedShadowSessions) {
          if (!shadowSession.isSessionValid()) continue;
          const allSessionNodes: IndexedDomNode[] = [];
          const ordinaryOrderByNode = new Map<IndexedDomNode, number>();
          for (const frameNodes of shadowSession.shadowCache.openShadowNodesByFrame.values()) {
            for (const sNode of frameNodes) {
              ordinaryOrderByNode.set(sNode, nextOrdinaryShadowOrder++);
              allSessionNodes.push(sNode);
            }
          }
          const orderedNodes = orderShadowCandidates(allSessionNodes);
          const shadowDepth = shadowSession.baseDepth + 1;
          for (const shadowNode of orderedNodes) {
            if (requestedFrameId !== null && shadowNode.frameId !== requestedFrameId) continue;
            if (!isFrameAxComplete(shadowNode.frameId)) {
              shadowIncomplete = true;
              continue;
            }
            if (
              !canRecoverShadowBackendId(
                shadowNode.backendNodeId,
                shadowSession.shadowCache,
                getFbSessionSet(fbAttemptEmittedBySession, shadowSession.sessionId),
                getFbSessionSet(fbAttemptSuppressedBySession, shadowSession.sessionId),
              )
            ) {
              continue;
            }
            const frameEntry = state.framesById.get(shadowNode.frameId);
            if (!frameEntry || !frameEntry.allowed || !this.isFrameAndAncestorsAllowed(state, shadowNode.frameId)) {
              continue;
            }
            if (!includeHidden && shadowNode.inHiddenSubtree) continue;
            if (shadowDepth > maxDepth) {
              fbDepthLimited = true;
              continue;
            }
            const prepared = prepareShadowCandidate(shadowNode, true);
            if (!prepared) continue;
            const nextSub = (shadowSubOrderByFrame.get(shadowNode.frameId) ?? 0) + 1;
            shadowSubOrderByFrame.set(shadowNode.frameId, nextSub);
            const anchorPreorder = frameLastPreorder.get(shadowNode.frameId) ?? preorderSeq;
            const pending: PendingShadowFb = {
              shadowSession,
              shadowNode,
              prepared,
              shadowDepth,
              frameEntry,
              preorder: anchorPreorder,
              subOrder: nextSub,
              ordinaryOrder: ordinaryOrderByNode.get(shadowNode) ?? nextOrdinaryShadowOrder++,
            };
            if (prepared.shadowTier <= 3) {
              pendingModalShadow.push(pending);
            } else if (prepared.statusPriority) {
              pendingStatusShadow.push(pending);
            } else {
              pendingRestShadow.push(pending);
            }
          }
        }

        const resolvePendingShadowCandidate = async (
          pending: PendingShadowFb,
        ): Promise<FallbackCandidate | null | "budget_stop"> => {
          const { shadowSession, shadowNode, prepared, shadowDepth, frameEntry } = pending;
          if (!shadowSession.isSessionValid()) return null;
          if (
            !canRecoverShadowBackendId(
              shadowNode.backendNodeId,
              shadowSession.shadowCache,
              getFbSessionSet(fbAttemptEmittedBySession, shadowSession.sessionId),
              getFbSessionSet(fbAttemptSuppressedBySession, shadowSession.sessionId),
            )
          ) {
            return null;
          }
          if (!this.isFrameAndAncestorsAllowed(state, shadowNode.frameId)) return null;

          let boxRes: { box: BoundingBox; contentQuad: number[] } | null = null;
          let premeasuredAncestorFrameDeps: AncestorFrameDependency[] | undefined;
          if (!includeHidden) {
            premeasuredAncestorFrameDeps =
              shadowNode.frameId !== state.rootFrameId
                ? this.collectAncestorFrameDeps(
                    state,
                    state.framesById.get(shadowNode.frameId)?.parentFrameId ?? null,
                  )
                : undefined;
            const cachedBox =
              shadowNode.backendNodeId !== null &&
              shadowSession.shadowCache.boxCache.has(shadowNode.backendNodeId);
            const cachedVisibility =
              shadowNode.backendNodeId !== null &&
              shadowSession.shadowCache.visibilityCache.has(shadowNode.backendNodeId);
            if (cachedBox) {
              boxRes = shadowSession.shadowCache.boxCache.get(shadowNode.backendNodeId!) ?? null;
            } else {
              if (
                shadowProbeCount >= MAX_SHADOW_BOX_PROBES ||
                shadowProbeElapsedMs >= MAX_SHADOW_PROBE_MS
              ) {
                shadowIncomplete = true;
                return "budget_stop";
              }
              shadowProbeCount += 1;
              const boxProbeStart = Date.now();
              try {
                boxRes = await this.getNodeBox(
                  tabId,
                  shadowSession.sessionId,
                  shadowNode.backendNodeId,
                  shadowNode.nodeId,
                  attachmentGeneration,
                  signal,
                  cdp,
                );
              } finally {
                shadowProbeElapsedMs += Math.max(0, Date.now() - boxProbeStart);
              }
              if (shadowNode.backendNodeId !== null) {
                shadowSession.shadowCache.boxCache.set(shadowNode.backendNodeId, boxRes);
              }
            }
            assertSnapshotDispatchValid();
            if (!shadowSession.isSessionValid() || !this.isFrameAndAncestorsAllowed(state, shadowNode.frameId)) {
              return null;
            }
            if (!boxRes || boxRes.box.width <= 0 || boxRes.box.height <= 0) {
              return null;
            }
            let probeResult: ShadowProbeResult;
            if (cachedVisibility) {
              probeResult = shadowSession.shadowCache.visibilityCache.get(shadowNode.backendNodeId!)!;
            } else {
              if (shadowProbeElapsedMs >= MAX_SHADOW_PROBE_MS) {
                shadowIncomplete = true;
                return "budget_stop";
              }
              probeResult = await probeShadowVisibility(
                shadowSession.sessionId,
                shadowSession.shadowCache,
                shadowNode.backendNodeId,
                shadowNode.nodeId,
              );
            }
            if (probeResult.modalSearchIncomplete) {
              shadowIncomplete = true;
            }
            assertSnapshotDispatchValid();
            if (!shadowSession.isSessionValid() || !this.isFrameAndAncestorsAllowed(state, shadowNode.frameId)) {
              return null;
            }
            if (!probeResult.visible) {
              return null;
            }
          }

          return {
            preorder: pending.preorder,
            subOrder: pending.subOrder,
            tier: prepared.shadowTier,
            group: prepared.shadowTier <= 3 ? 1 : 2,
            isShadow: true,
            sessionId: shadowSession.sessionId,
            headerDepth: shadowSession.baseDepth,
            frameId: shadowNode.frameId,
            frameOrigin: frameEntry.origin,
            sessionIncarnation: frameEntry.sessionIncarnation,
            backendNodeId: shadowNode.backendNodeId,
            nodeId: shadowNode.nodeId,
            role: prepared.role,
            lowerRole: prepared.role,
            name: prepared.name,
            displayName: prepared.displayName,
            valueText: prepared.sensitive ? REDACTED_VALUE : "",
            disabledTag: "",
            depth: shadowDepth,
            assignRef: prepared.assignShadowRef,
            interactive: prepared.interactive,
            isModalContext: prepared.shadowTier === 3,
            isStatusPriority: prepared.statusPriority,
            isFocusedPriority: false,
            isSensitiveNode: prepared.sensitive,
            labelTruncated: prepared.labelTruncated,
            premeasuredBox: boxRes,
            premeasuredAncestorFrameDeps,
          };
        };

        // Group 1 admission: Tier 1 -> Tier 2 (AX + modal shadow) -> Tier 3 (AX + modal shadow context).
        const tier1 = group1Candidates.filter((c) => c.tier === 1);
        const tier2 = group1Candidates.filter((c) => c.tier === 2);
        const tier3 = group1Candidates.filter((c) => c.tier === 3);
        const admittedGroup1: FallbackCandidate[] = [];
        let simBytes = 0;
        let simLines = 0;
        let simNodes = 0;
        let admissionNodeExhausted = false;
        let admissionByteExhausted = false;
        const MAX_CONSECUTIVE_GROUP1_REJECTS = 16;
        let consecutiveGroup1Rejects = 0;
        const tryAdmit = (c: FallbackCandidate): number | null => {
          if (simNodes >= maxNodes) {
            admissionNodeExhausted = true;
            return null;
          }
          // Compute exact byte cost in final emission order so interleaved multi-frame
          // Group 1 candidates never trigger an unexpected extra `# frame` header.
          const check = computeGroup1EmissionBytes([...admittedGroup1, c]);
          if (!check.fits) {
            admissionByteExhausted = true;
            consecutiveGroup1Rejects += 1;
            return null;
          }
          consecutiveGroup1Rejects = 0;
          const delta = check.totalBytes - simBytes;
          simBytes = check.totalBytes;
          simLines = check.lineCount;
          simNodes += 1;
          admittedGroup1.push(c);
          if (c.suppressedInnerButtonBackendId !== undefined) {
            getFbSessionSet(fbAttemptSuppressedBySession, c.sessionId).add(
              c.suppressedInnerButtonBackendId,
            );
          }
          return delta;
        };
        for (const c of tier1) {
          if (consecutiveGroup1Rejects >= MAX_CONSECUTIVE_GROUP1_REJECTS) break;
          tryAdmit(c);
          if (admissionNodeExhausted) break;
        }
        if (!admissionNodeExhausted && consecutiveGroup1Rejects < MAX_CONSECUTIVE_GROUP1_REJECTS) {
          for (const c of tier2) {
            if (consecutiveGroup1Rejects >= MAX_CONSECUTIVE_GROUP1_REJECTS) break;
            tryAdmit(c);
            if (admissionNodeExhausted) break;
          }
        }
        const pendingModalShadowTier3: PendingShadowFb[] = [];
        for (const pending of pendingModalShadow) {
          if (pending.prepared.shadowTier === 2) {
            if (simNodes >= maxNodes) {
              admissionNodeExhausted = true;
              shadowIncomplete = true;
              break;
            }
            if (consecutiveGroup1Rejects >= MAX_CONSECUTIVE_GROUP1_REJECTS) {
              shadowIncomplete = true;
              break;
            }
            const resolved = await resolvePendingShadowCandidate(pending);
            if (resolved === "budget_stop") break;
            if (resolved) tryAdmit(resolved);
          } else {
            pendingModalShadowTier3.push(pending);
          }
        }
        let modalCtxLines = 0;
        let modalCtxBytes = 0;
        for (const c of tier3) {
          if (simNodes >= maxNodes) {
            admissionNodeExhausted = true;
            break;
          }
          if (modalCtxLines >= modalContextBudget.maxLines) {
            fbTextCapped = true;
            break;
          }
          if (consecutiveGroup1Rejects >= MAX_CONSECUTIVE_GROUP1_REJECTS) {
            fbTextCapped = true;
            break;
          }
          const nodeOnlyBytes = computeLineExtraBytes(
            simLines > 0,
            formatCandidateLine(c, state.nextRefNum),
            useJsonEscaping,
            doubleEscapeBudget,
          );
          if (modalCtxBytes + nodeOnlyBytes > modalContextBudget.maxBytes) {
            fbTextCapped = true;
            continue;
          }
          const used = tryAdmit(c);
          if (used !== null) {
            modalCtxLines += 1;
            modalCtxBytes += nodeOnlyBytes;
          }
        }
        for (const pending of pendingModalShadowTier3) {
          if (simNodes >= maxNodes) {
            admissionNodeExhausted = true;
            shadowIncomplete = true;
            break;
          }
          if (modalCtxLines >= modalContextBudget.maxLines) {
            fbTextCapped = true;
            break;
          }
          if (consecutiveGroup1Rejects >= MAX_CONSECUTIVE_GROUP1_REJECTS) {
            fbTextCapped = true;
            break;
          }
          const resolved = await resolvePendingShadowCandidate(pending);
          if (resolved === "budget_stop") break;
          if (!resolved) continue;
          const nodeOnlyBytes = computeLineExtraBytes(
            simLines > 0,
            formatCandidateLine(resolved, state.nextRefNum),
            useJsonEscaping,
            doubleEscapeBudget,
          );
          if (modalCtxBytes + nodeOnlyBytes > modalContextBudget.maxBytes) {
            fbTextCapped = true;
            continue;
          }
          const used = tryAdmit(resolved);
          if (used !== null) {
            modalCtxLines += 1;
            modalCtxBytes += nodeOnlyBytes;
          }
        }
        // Emit admitted Group 1 items in preorder so modal reads dialog -> heading -> StaticText -> buttons.
        admittedGroup1.sort(compareCandidates);
        for (const c of admittedGroup1) {
          await emitCandidate(c);
          if (fbNodeCount >= maxNodes) {
            fbNodeBudgetExhausted = true;
            break;
          }
        }
        if (admissionNodeExhausted) fbNodeBudgetExhausted = true;
        if (admissionByteExhausted) fbByteBudgetExhausted = true;

        // Group 2 (Tier 4): bounded status (AX + shadow, shared caps) & focused non-modal first,
        // then remaining AX interactive, then non-modal shadow.
        const statusBudget = { nodesUsed: 0, textLinesUsed: 0, bytesUsed: 0 };
        const statusLineBytes = (c: FallbackCandidate): number =>
          computeLineExtraBytes(
            fbLines.length > 0,
            formatCandidateLine(c, state.nextRefNum),
            useJsonEscaping,
            doubleEscapeBudget,
          );
        const fitsStatusBudget = (c: FallbackCandidate, extraBytes: number): boolean => {
          if (statusBudget.nodesUsed >= STATUS_PRIORITY_MAX_NODES) return false;
          if (!c.interactive && statusBudget.textLinesUsed >= STATUS_PRIORITY_MAX_TEXT_LINES) {
            return false;
          }
          return statusBudget.bytesUsed + extraBytes <= STATUS_PRIORITY_MAX_BYTES;
        };
        interface RestShadowItem {
          ordinaryOrder: number;
          pending?: PendingShadowFb;
          resolved?: FallbackCandidate;
        }
        const demotePendingStatus = (pending: PendingShadowFb): PendingShadowFb => ({
          ...pending,
          prepared: { ...pending.prepared, statusPriority: false },
        });
        const emitBoundedStatus = async (
          c: FallbackCandidate,
          onDemote: (demoted: FallbackCandidate) => void,
        ): Promise<boolean> => {
          const extra = statusLineBytes(c);
          if (!fitsStatusBudget(c, extra)) {
            if (c.interactive) onDemote({ ...c, isStatusPriority: false });
            return false;
          }
          const emitted = await emitCandidate(c);
          if (emitted) {
            statusBudget.nodesUsed += 1;
            if (!c.interactive) statusBudget.textLinesUsed += 1;
            statusBudget.bytesUsed += extra;
          }
          return emitted;
        };
        if (!fbNodeBudgetExhausted) {
          const g2Priority = group2Candidates.filter((c) => c.isStatusPriority || c.isFocusedPriority);
          const g2Rest = group2Candidates.filter((c) => !c.isStatusPriority && !c.isFocusedPriority);
          const overflowStatusAx: FallbackCandidate[] = [];
          const overflowStatusShadow: RestShadowItem[] = [];
          for (const c of g2Priority) {
            if (c.isStatusPriority) {
              await emitBoundedStatus(c, (demoted) => overflowStatusAx.push(demoted));
            } else {
              await emitCandidate(c);
            }
            if (fbNodeBudgetExhausted) break;
          }
          if (!fbNodeBudgetExhausted && !fbByteBudgetExhausted) {
            for (const pending of pendingStatusShadow) {
              if (fbNodeCount >= maxNodes) {
                fbNodeBudgetExhausted = true;
                shadowIncomplete = true;
                break;
              }
              const predictedShadowDepth = pending.shadowSession.baseDepth + 1;
              const predictedLine = formatShadowCandidateLine(
                predictedShadowDepth,
                pending.prepared,
                state.nextRefNum,
              );
              const predictedExtra = computeLineExtraBytes(
                fbLines.length > 0,
                predictedLine,
                useJsonEscaping,
                doubleEscapeBudget,
              );
              const statusNodesOrBytesFull =
                statusBudget.nodesUsed >= STATUS_PRIORITY_MAX_NODES ||
                statusBudget.bytesUsed + predictedExtra > STATUS_PRIORITY_MAX_BYTES;
              if (statusNodesOrBytesFull) {
                if (pending.prepared.interactive) {
                  overflowStatusShadow.push({
                    ordinaryOrder: pending.ordinaryOrder,
                    pending: demotePendingStatus(pending),
                  });
                }
                continue;
              }
              if (
                !pending.prepared.interactive &&
                statusBudget.textLinesUsed >= STATUS_PRIORITY_MAX_TEXT_LINES
              ) {
                continue;
              }
              const resolved = await resolvePendingShadowCandidate(pending);
              if (resolved === "budget_stop") break;
              if (!resolved) continue;
              let wasDemoted = false;
              const emitted = await emitBoundedStatus(resolved, (demoted) => {
                wasDemoted = true;
                overflowStatusShadow.push({
                  ordinaryOrder: pending.ordinaryOrder,
                  resolved: demoted,
                });
              });
              if (!wasDemoted && !emitted && (fbNodeBudgetExhausted || fbByteBudgetExhausted)) {
                shadowIncomplete = true;
                break;
              }
            }
          } else if (pendingStatusShadow.length > 0) {
            shadowIncomplete = true;
          }
          if (!fbNodeBudgetExhausted) {
            const mergedRestAx =
              overflowStatusAx.length > 0
                ? [...g2Rest, ...overflowStatusAx].sort(compareCandidates)
                : g2Rest;
            for (const c of mergedRestAx) {
              await emitCandidate(c);
              if (fbNodeBudgetExhausted) break;
            }
          }
          if (!fbNodeBudgetExhausted && !fbByteBudgetExhausted) {
            const mergedRestShadow: RestShadowItem[] = [
              ...pendingRestShadow.map((pending) => ({
                ordinaryOrder: pending.ordinaryOrder,
                pending,
              })),
              ...overflowStatusShadow,
            ];
            if (overflowStatusShadow.length > 0) {
              mergedRestShadow.sort((a, b) => a.ordinaryOrder - b.ordinaryOrder);
            }
            for (const item of mergedRestShadow) {
              if (item.resolved) {
                const emitted = await emitCandidate(item.resolved);
                if (!emitted && (fbNodeBudgetExhausted || fbByteBudgetExhausted)) {
                  shadowIncomplete = true;
                  break;
                }
                continue;
              }
              if (fbNodeCount >= maxNodes) {
                fbNodeBudgetExhausted = true;
                shadowIncomplete = true;
                break;
              }
              const resolved = await resolvePendingShadowCandidate(item.pending!);
              if (resolved === "budget_stop") break;
              if (!resolved) continue;
              const emitted = await emitCandidate(resolved);
              if (!emitted && (fbNodeBudgetExhausted || fbByteBudgetExhausted)) {
                shadowIncomplete = true;
                break;
              }
            }
          } else if (pendingRestShadow.length > 0 || overflowStatusShadow.length > 0) {
            shadowIncomplete = true;
          }
        } else if (pendingStatusShadow.length > 0 || pendingRestShadow.length > 0) {
          shadowIncomplete = true;
        }

        if (fbNodeCount === 0) {
          // Retain the original bounded snapshot when zero actionable/context nodes fit.
          return false;
        }

        fallbackTriggered = true;
        lines.length = 0;
        lines.push(...fbLines);
        refMap.clear();
        for (const [ref, entry] of fbRefMap.entries()) {
          refMap.set(ref, entry);
        }
        visibleRefs = fbVisibleRefs;
        refsMeta = fbRefsMeta;
        nodeCount = fbNodeCount;
        contentBytes = fbContentBytes;
        nodeBudgetExhausted = fbNodeBudgetExhausted;
        byteBudgetExhausted = fbByteBudgetExhausted;
        depthLimited = depthLimited || fbDepthLimited;
        textCapped = fbTextCapped;
        return true;
      };

      let finalLines = lines;

      const applyChangedFramesFilter = (): void => {
        if (requestedFrameId !== null) return;
        const changedFrames = new Set<string>();
        for (const fId of capturedFrameIds) {
          if (fId === rootFrame.frameId) continue;
          const currentRev = state.childDocRevisionByFrame.get(fId) ?? 0;
          const startRev = frameStartChildRev.get(fId) ?? 0;
          if (
            currentRev !== startRev ||
            !state.framesById.has(fId) ||
            !this.isFrameAndAncestorsAllowed(state, fId)
          ) {
            changedFrames.add(fId);
          }
        }
        // Expand transitively to descendants of changed child frames.
        let added = true;
        while (added) {
          added = false;
          for (const [fId, parentId] of parentByFrameId.entries()) {
            if (!changedFrames.has(fId) && parentId !== null && changedFrames.has(parentId)) {
              changedFrames.add(fId);
              added = true;
            }
          }
        }

        if (changedFrames.size > 0) {
          const topLevelChanged = Array.from(changedFrames).filter((fId) => {
            const pId = parentByFrameId.get(fId) ?? null;
            return pId === null || !changedFrames.has(pId);
          });
          finalLines = lines.filter((entry) => !changedFrames.has(entry.frameId));
          refsMeta = refsMeta.filter((entry) => !entry.frameId || !changedFrames.has(entry.frameId));
          visibleRefs = visibleRefs.filter((entry) => !changedFrames.has(entry.frameId));
          for (const [ref, entry] of refMap.entries()) {
            if (changedFrames.has(entry.frameId)) {
              refMap.delete(ref);
            }
          }
          nodeCount = finalLines.filter((entry) => entry.isNode).length;
          for (const fId of topLevelChanged) {
            finalLines.push({
              frameId: fId,
              text: `  [frame ${JSON.stringify(fId)} changed during capture]`,
              isNode: false,
            });
          }
        }
      };

      const validateCachedGeometry = (): void => {
        for (const entry of visibleRefs) {
          if (
            (entry.sessionId !== null &&
              entry.boundingBox !== undefined &&
              !this.isGeometryChainValid(state, entry.sessionId, geometryBySessionId)) ||
            (entry.ancestorFrameDeps !== undefined &&
              !this.areAncestorFramesValid(state, entry.ancestorFrameDeps))
          ) {
            delete entry.boundingBox;
            delete entry.geometryDeps;
            delete entry.ancestorFrameDeps;
          }
        }
      };

      const buildFinalContent = (
        lineItems: ReadonlyArray<{ text: string }>,
      ): { content: SnapshotOutput["content"]; truncated: boolean } => {
        const rawText = lineItems.map((entry) => entry.text).join("\n");
        const redactedText = this.redactor ? this.redactor.redactText(rawText) : rawText;
        const wrapped = wrapUntrustedContent(effectiveOrigin, redactedText, {
          boundary,
          maxBytes: MAX_SNAPSHOT_CONTENT_BYTES,
        });
        const content = this.redactor
          ? this.redactor.redactUntrusted(wrapped.content)
          : wrapped.content;
        return { content, truncated: wrapped.truncated };
      };

      const escapedInnerBytes = (text: string): number =>
        doubleEscapeBudget
          ? doubleEscapedInnerBytes(text)
          : Math.max(0, utf8ByteLength(JSON.stringify(text)) - 2);

      const reconcileRefsWithFinalLines = (): void => {
        const keptRefs = new Set<string>();
        for (const line of finalLines) {
          if (line.ref !== undefined) keptRefs.add(line.ref);
        }
        refsMeta = refsMeta.filter((entry) => keptRefs.has(entry.ref));
        visibleRefs = visibleRefs.filter((entry) => keptRefs.has(entry.ref));
        for (const ref of Array.from(refMap.keys())) {
          if (!keptRefs.has(ref)) {
            refMap.delete(ref);
          }
        }
        nodeCount = finalLines.filter((entry) => entry.isNode).length;
      };

      const isFrameHeaderLine = (item: { isNode: boolean; text: string }): boolean =>
        !item.isNode && item.text.trimStart().startsWith("# frame ");

      const stripOrphanFrameHeaders = (
        items: ReadonlyArray<{
          frameId: string;
          text: string;
          isNode: boolean;
          ref?: string;
          priorityTier?: 1 | 2 | 3 | 4;
          statusPriority?: boolean;
        }>,
      ): Array<{
        frameId: string;
        text: string;
        isNode: boolean;
        ref?: string;
        priorityTier?: 1 | 2 | 3 | 4;
        statusPriority?: boolean;
      }> => {
        const result: Array<(typeof items)[number]> = [];
        for (let idx = items.length - 1; idx >= 0; idx -= 1) {
          const cur = items[idx]!;
          if (isFrameHeaderLine(cur)) {
            const nextKept = result.length > 0 ? result[result.length - 1]! : undefined;
            if (!nextKept || isFrameHeaderLine(nextKept)) {
              continue;
            }
          }
          result.push(cur);
        }
        result.reverse();
        return result;
      };

      const persistRefHighWaterIfNeeded = async (): Promise<void> => {
        if (state.nextRefNum !== lastPersistedRefNum) {
          assertSnapshotDispatchValid();
          await raceWithSignal(
            this.recordRefCounterHighWater(tabId, attachmentGeneration, state.nextRefNum),
            signal,
          );
          lastPersistedRefNum = state.nextRefNum;
        }
        assertSnapshotDispatchValid();
      };

      const preparePostFallbackContent = async (): Promise<{
        content: SnapshotOutput["content"];
        truncated: boolean;
      }> => {
        await persistRefHighWaterIfNeeded();
        finalLines = lines;
        applyChangedFramesFilter();
        validateCachedGeometry();
        return buildFinalContent(finalLines);
      };

      const trimFinalLinesToBudget = (
        initialOut: { content: SnapshotOutput["content"]; truncated: boolean },
      ): { content: SnapshotOutput["content"]; truncated: boolean } => {
        let out = initialOut;
        if (
          maxSerializedContentBytes !== null &&
          finalLines.length > 0 &&
          escapedInnerBytes(out.content.content) > maxSerializedContentBytes
        ) {
          byteBudgetExhausted = true;
          const baseLines = [...finalLines];
          const deleted = new Set<number>();
          let kept = baseLines;
          const dropOrder = [
            (item: (typeof baseLines)[number]) =>
              item.isNode &&
              (item.priorityTier === undefined ||
                (item.priorityTier === 4 && item.statusPriority !== true)),
            (item: (typeof baseLines)[number]) =>
              item.isNode && item.priorityTier === 4 && item.statusPriority === true,
            (item: (typeof baseLines)[number]) => item.isNode && item.priorityTier === 3,
            (item: (typeof baseLines)[number]) => item.isNode && item.priorityTier === 2,
            (item: (typeof baseLines)[number]) => item.isNode && item.priorityTier === 1,
            () => true,
          ];
          for (const predicate of dropOrder) {
            for (let idx = baseLines.length - 1; idx >= 0; idx -= 1) {
              if (escapedInnerBytes(out.content.content) <= maxSerializedContentBytes) break;
              if (deleted.has(idx)) continue;
              const item = baseLines[idx];
              if (!item || !predicate(item)) continue;
              deleted.add(idx);
              kept = stripOrphanFrameHeaders(baseLines.filter((_line, lineIdx) => !deleted.has(lineIdx)));
              out = buildFinalContent(kept);
            }
            if (escapedInnerBytes(out.content.content) <= maxSerializedContentBytes) break;
          }
          finalLines = kept;
          reconcileRefsWithFinalLines();
          out = buildFinalContent(finalLines);
        }
        return out;
      };

      if (
        inlineFallbackInteractive &&
        (byteBudgetExhausted || nodeBudgetExhausted) &&
        cachedAxBlocks.length > 0
      ) {
        await rebuildInteractiveFallback();
      }

      let finalized = await preparePostFallbackContent();
      if (
        inlineFallbackInteractive &&
        !fallbackTriggered &&
        maxSerializedContentBytes !== null &&
        finalLines.length > 0 &&
        escapedInnerBytes(finalized.content.content) > maxSerializedContentBytes &&
        cachedAxBlocks.length > 0
      ) {
        const committedFallback = await rebuildInteractiveFallback();
        if (committedFallback || state.nextRefNum !== lastPersistedRefNum) {
          finalized = await preparePostFallbackContent();
        }
      }
      finalized = trimFinalLinesToBudget(finalized);

      const preparedSnapshotPublishSeq = state.snapshotPublishSeq;
      const preparedFrameIdentityRev = state.frameIdentityRevision;
      let publish: (() => boolean) | undefined;
      if (deferPublish) {
        let published = false;
        publish = (): boolean => {
          if (published) return false;
          if (this.tabs.get(tabId) !== state) return false;
          if (this.debuggerTransport.getAttachmentGeneration(tabId) !== attachmentGeneration) {
            return false;
          }
          if (this.policy.getDocumentGeneration(tabId) !== documentGeneration) {
            return false;
          }
          if (this.getTabNavRevision(tabId) !== startNavRev) return false;
          if (state.frameIdentityRevision !== preparedFrameIdentityRev) return false;
          if (state.snapshotPublishSeq !== preparedSnapshotPublishSeq) return false;
          published = true;
          state.refsByDocKey.set(key, refMap);
          state.visibleRefListByDocKey.set(key, visibleRefs);
          state.snapshotPublishSeq += 1;
          return true;
        };
      } else {
        state.refsByDocKey.set(key, refMap);
        state.visibleRefListByDocKey.set(key, visibleRefs);
        state.snapshotPublishSeq += 1;
      }

      const rawUrlOut = this.redactor ? this.redactor.redactUrl(effectiveUrl) : effectiveUrl;
      const rawTitleOut = this.redactor ? this.redactor.redactText(rootMeta.title) : rootMeta.title;
      const urlMeta = truncateMetadata(sanitizeOutgoingString(rawUrlOut));
      const titleMeta = truncateMetadata(sanitizeOutgoingString(rawTitleOut));
      const finalContent = finalized.content;
      const truncated =
        depthLimited ||
        nodeBudgetExhausted ||
        byteBudgetExhausted ||
        textCapped ||
        fallbackTriggered ||
        shadowIncomplete ||
        finalized.truncated;

      return {
        snapshot: {
          tabId,
          attachmentGeneration,
          documentGeneration,
          url: urlMeta.value,
          urlTruncated: urlMeta.truncated,
          title: titleMeta.value,
          titleTruncated: titleMeta.truncated,
          nodeCount,
          truncated,
          content: finalContent,
          refs: refsMeta,
        },
        visibleRefs: [...visibleRefs],
        ...(publish ? { publish } : {}),
      };
    });
  }

  /**
   * Resolves a snapshot `@eN` target reference with strict `(attachmentGeneration,
   * documentGeneration)` fencing. Throws `STALE_ELEMENT_REF` on mismatch or missing ref.
   */
  public resolveRefTarget(
    tabId: number,
    target: Extract<RefTarget, { type: "ref" }>,
    currentAttachmentGen: AttachmentGeneration,
    currentDocGen: DocumentGeneration,
  ): ElementRefEntry {
    if (target.expectedAttachmentGeneration !== currentAttachmentGen) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Element ref "${target.ref}" attachmentGeneration mismatch (expected ${target.expectedAttachmentGeneration}, current ${currentAttachmentGen}).`,
          "not_started",
          false,
        ),
      );
    }
    if (
      target.expectedDocumentGeneration !== undefined &&
      target.expectedDocumentGeneration !== null &&
      target.expectedDocumentGeneration !== currentDocGen
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Element ref "${target.ref}" documentGeneration mismatch (expected ${target.expectedDocumentGeneration}, current ${currentDocGen}).`,
          "not_started",
          false,
        ),
      );
    }

    const state = this.tabs.get(tabId);
    const refMap = state?.refsByDocKey.get(docKey(currentAttachmentGen, currentDocGen));
    const entry = refMap?.get(target.ref);
    if (!entry) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Element ref "${target.ref}" was not found for current snapshot generation.`,
          "not_started",
          false,
        ),
      );
    }
    if (
      target.frameId !== undefined &&
      target.frameId !== null &&
      target.frameId !== entry.frameId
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
    const frame = state!.framesById.get(entry.frameId);
    if (
      frame &&
      frame.allowed &&
      frame.sessionId === entry.sessionId &&
      frame.sessionIncarnation === entry.sessionIncarnation &&
      (entry.sessionId === null ||
        state!.sessionsById.get(entry.sessionId)?.incarnation === entry.sessionIncarnation) &&
      (frame.identityDegraded === true ||
        frame.provisional === true ||
        this.hasProvisionalAllowedAncestor(state!, entry.frameId))
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          frame.identityDegraded === true
            ? `Element ref "${target.ref}" owning frame identity is degraded after concurrent update.`
            : `Element ref "${target.ref}" owning frame or ancestor is still provisional.`,
          "not_started",
          true,
        ),
      );
    }
    if (
      !frame ||
      !frame.allowed ||
      frame.provisional === true ||
      frame.identityDegraded === true ||
      !this.isFrameAndAncestorsAllowed(state!, entry.frameId) ||
      frame.sessionId !== entry.sessionId ||
      frame.sessionIncarnation !== entry.sessionIncarnation ||
      (entry.sessionId !== null &&
        state!.sessionsById.get(entry.sessionId)?.incarnation !== entry.sessionIncarnation)
    ) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Element ref "${target.ref}" owning frame or session changed or became unavailable.`,
          "not_started",
          false,
        ),
      );
    }
    return entry;
  }

  private isRefEntryLive(
    state: TabTargetState,
    liveRefMap: ReadonlyMap<string, ElementRefEntry> | undefined,
    refEntry: ElementRefEntry,
    attachmentGeneration: AttachmentGeneration,
    documentGeneration: DocumentGeneration,
  ): boolean {
    if (
      refEntry.attachmentGeneration !== attachmentGeneration ||
      refEntry.documentGeneration !== documentGeneration
    ) {
      return false;
    }
    const liveRef = liveRefMap?.get(refEntry.ref);
    if (
      !liveRef ||
      liveRef.attachmentGeneration !== attachmentGeneration ||
      liveRef.documentGeneration !== documentGeneration ||
      liveRef.frameId !== refEntry.frameId ||
      liveRef.sessionId !== refEntry.sessionId ||
      liveRef.sessionIncarnation !== refEntry.sessionIncarnation ||
      liveRef.backendNodeId !== refEntry.backendNodeId ||
      liveRef.nodeId !== refEntry.nodeId
    ) {
      return false;
    }
    const frame = state.framesById.get(refEntry.frameId);
    if (
      !frame ||
      !frame.allowed ||
      frame.provisional === true ||
      frame.identityDegraded === true ||
      frame.sessionId !== refEntry.sessionId ||
      frame.sessionIncarnation !== refEntry.sessionIncarnation ||
      !this.isFrameAndAncestorsAllowed(state, refEntry.frameId)
    ) {
      return false;
    }
    if (refEntry.sessionId !== null) {
      const session = state.sessionsById.get(refEntry.sessionId);
      if (!session || !session.allowed || session.incarnation !== refEntry.sessionIncarnation) {
        return false;
      }
    }
    return true;
  }

  /**
   * Filters `refs` to only those still live and matching their owning frame,
   * ancestry policy, and `(sessionId, sessionIncarnation)` identity.
   */
  public filterLiveRefs(
    tabId: number,
    documentGeneration: DocumentGeneration,
    refs: ReadonlyArray<ElementRefEntry>,
  ): ElementRefEntry[] {
    const attachmentGen = this.debuggerTransport.getAttachmentGeneration(tabId);
    if (!attachmentGen) return [];
    const state = this.tabs.get(tabId);
    if (!state) return [];
    const liveRefMap = state.refsByDocKey.get(docKey(attachmentGen, documentGeneration));
    return refs.filter(
      (entry) =>
        this.isRefEntryLive(state, liveRefMap, entry, attachmentGen, documentGeneration) &&
        (entry.geometryDeps === undefined || this.isGeometryDepsValid(state, entry.geometryDeps)) &&
        (entry.ancestorFrameDeps === undefined ||
          this.areAncestorFramesValid(state, entry.ancestorFrameDeps)),
    );
  }

  /**
   * Returns `true` only when a non-empty ref map is published for the tab's
   * current attachment generation and the given `documentGeneration`.
   */
  public hasPublishedRefsForDoc(tabId: number, docGen: DocumentGeneration): boolean {
    const attachmentGen = this.debuggerTransport.getAttachmentGeneration(tabId);
    if (!attachmentGen) return false;
    const state = this.tabs.get(tabId);
    if (!state) return false;
    const refMap = state.refsByDocKey.get(docKey(attachmentGen, docGen));
    return refMap !== undefined && refMap.size > 0;
  }

  /**
   * Returns cached visible element refs for the tab's current attachment and
   * specified `documentGeneration`.
   */
  public getVisibleRefs(tabId: number, documentGeneration: DocumentGeneration): ElementRefEntry[] {
    const attachmentGen = this.debuggerTransport.getAttachmentGeneration(tabId);
    if (!attachmentGen) return [];
    const state = this.tabs.get(tabId);
    const list = state?.visibleRefListByDocKey.get(docKey(attachmentGen, documentGeneration));
    return list ? [...list] : [];
  }

  /**
   * Rotates the logical attachment generation on a physically attached tab
   * while preserving physical preparation, live OOPIF sessions, and protected
   * observation watermarks. Old refs and in-flight logical fences are invalidated.
   */
  public rotateLogicalGeneration(tabId: number, newGeneration: AttachmentGeneration): void {
    this.bumpTabNavRevision(tabId);
    const state = this.tabs.get(tabId);
    if (!state) return;
    state.frameIdentityRevision += 1;
    state.refsByDocKey.clear();
    state.visibleRefListByDocKey.clear();
    state.snapshotPublishSeq += 1;
    state.refCounterAttachmentGen = newGeneration;
    state.nextRefNum = 1;
    state.preparedGeneration =
      state.preparedPhysicalAttachId !== null ? newGeneration : null;
  }

  /**
   * Runs a serialized frame-tree refresh using an optional scoped `CdpPort`
   * for trusted action preparation and inspection.
   */
  public refreshFrameTreeForAction(
    tabId: number,
    attachmentGeneration: AttachmentGeneration,
    cdp?: CdpPort,
    signal?: AbortSignal,
  ): Promise<FrameEntry> {
    throwIfAborted(signal);
    const state = this.getOrCreateState(tabId);
    return this.refreshFrameTree(tabId, state, attachmentGeneration, signal, cdp);
  }

  public isFrameAndAncestorsAllowedById(tabId: number, frameId: string): boolean {
    const state = this.tabs.get(tabId);
    if (!state) return false;
    return this.isFrameAndAncestorsAllowed(state, frameId);
  }

  public hasFrameTree(tabId: number): boolean {
    const state = this.tabs.get(tabId);
    return (
      state !== undefined &&
      state.rootFrameId !== null &&
      state.framesById.has(state.rootFrameId)
    );
  }

  public markUnprepared(tabId: number): void {
    const state = this.tabs.get(tabId);
    if (!state) return;
    state.preparedPhysicalAttachId = null;
    state.preparedGeneration = null;
  }

  public getRootFrameId(tabId: number): string | undefined {
    return this.tabs.get(tabId)?.rootFrameId ?? undefined;
  }

  public getFrameEntry(tabId: number, frameId: string): FrameEntry | undefined {
    const state = this.tabs.get(tabId);
    const entry = state?.framesById.get(frameId);
    return entry ? { ...entry } : undefined;
  }

  public getSessionIncarnation(tabId: number, sessionId: string | null): number | null {
    if (sessionId === null) return null;
    const state = this.tabs.get(tabId);
    return state?.sessionsById.get(sessionId)?.incarnation ?? null;
  }

  public getChildDocRevision(tabId: number, frameId: string): number {
    const state = this.tabs.get(tabId);
    return state?.childDocRevisionByFrame.get(frameId) ?? 0;
  }

  public captureAncestorFrameDeps(
    tabId: number,
    frameId: string,
  ): ReadonlyArray<RecipientAncestorDep> {
    const state = this.tabs.get(tabId);
    if (!state) return [];
    const entry = state.framesById.get(frameId);
    const deps: RecipientAncestorDep[] = [];
    const visited = new Set<string>();
    let cur: string | null = entry?.parentFrameId ?? null;
    while (cur !== null && !visited.has(cur)) {
      visited.add(cur);
      const anc = state.framesById.get(cur);
      if (!anc) break;
      deps.push({
        frameId: anc.frameId,
        sessionId: anc.sessionId,
        sessionIncarnation: anc.sessionIncarnation,
        childDocRevision: state.childDocRevisionByFrame.get(cur) ?? 0,
      });
      cur = anc.parentFrameId;
    }
    return deps;
  }

  public findActiveRefByBackendNode(
    tabId: number,
    documentGeneration: DocumentGeneration,
    frameId: string,
    backendNodeId: number,
  ): ElementRefEntry | undefined {
    const attachmentGen = this.debuggerTransport.getAttachmentGeneration(tabId);
    if (!attachmentGen) return undefined;
    const state = this.tabs.get(tabId);
    if (!state) return undefined;
    const liveRefMap = state.refsByDocKey.get(docKey(attachmentGen, documentGeneration));
    if (!liveRefMap) return undefined;
    for (const entry of liveRefMap.values()) {
      if (
        entry.frameId === frameId &&
        entry.backendNodeId === backendNodeId &&
        this.isRefEntryLive(state, liveRefMap, entry, attachmentGen, documentGeneration)
      ) {
        return entry;
      }
    }
    return undefined;
  }

  public pinRefIdentity(
    tabId: number,
    documentGeneration: DocumentGeneration,
    ref: ElementRef,
    expectedAttachmentGeneration: AttachmentGeneration,
  ): PinnedRefIdentity {
    const entry = this.resolveRefTarget(
      tabId,
      {
        type: "ref",
        ref,
        expectedAttachmentGeneration,
        expectedDocumentGeneration: documentGeneration,
      },
      expectedAttachmentGeneration,
      documentGeneration,
    );
    if (entry.backendNodeId === null) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          `Element ref "${ref}" has no valid DOM backendNodeId.`,
          "not_started",
          false,
        ),
      );
    }
    return {
      ref: entry.ref,
      tabId,
      attachmentGeneration: entry.attachmentGeneration,
      documentGeneration: entry.documentGeneration,
      frameId: entry.frameId,
      sessionId: entry.sessionId,
      sessionIncarnation: entry.sessionIncarnation,
      origin: entry.origin,
      backendNodeId: entry.backendNodeId,
      childDocRevision: this.getChildDocRevision(tabId, entry.frameId),
      ancestorFrameDeps: this.captureAncestorFrameDeps(tabId, entry.frameId),
    };
  }

  public async projectBoxToRoot(
    tabId: number,
    frameId: string,
    box: BoundingBox,
    cdp?: CdpPort,
    signal?: AbortSignal,
  ): Promise<BoundingBox | null> {
    throwIfAborted(signal);
    const attachmentGen = this.debuggerTransport.getAttachmentGeneration(tabId);
    if (!attachmentGen) return null;
    const state = this.tabs.get(tabId);
    if (!state) return null;
    const frame = state.framesById.get(frameId);
    if (!frame || !this.isFrameAndAncestorsAllowed(state, frameId)) return null;
    if (frame.sessionId === null) {
      return { ...box };
    }
    const iframeBackendByFrameId = new Map<string, IframeLocator>();
    await this.indexSessionDom(
      tabId,
      null,
      state.rootFrameId ?? frameId,
      attachmentGen,
      state,
      iframeBackendByFrameId,
      [],
      new Map(),
      signal,
      cdp,
    );
    for (const session of state.sessionsById.values()) {
      if (!session.allowed || !this.isFrameAndAncestorsAllowed(state, session.sessionRootFrameId)) {
        continue;
      }
      try {
        await this.indexSessionDom(
          tabId,
          session.sessionId,
          session.sessionRootFrameId,
          attachmentGen,
          state,
          iframeBackendByFrameId,
          [],
          new Map(),
          signal,
          cdp,
        );
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) throw err;
      }
    }
    const geometryBySessionId = await this.buildGeometryForSessions(
      tabId,
      state,
      attachmentGen,
      iframeBackendByFrameId,
      signal,
      cdp,
    );
    const projected = projectBoxToRoot(box, frame.sessionId, geometryBySessionId, (geom) =>
      this.isSessionGeometryValid(state, geom),
    );
    return projected ?? null;
  }

  /**
   * Reads viewport dimensions and device pixel ratio via `Page.getLayoutMetrics`,
   * falling back to `Runtime.evaluate` for DPR when needed.
   */
  public async getLayoutMetrics(
    tabId: number,
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<LayoutMetrics> {
    throwIfAborted(signal);
    const port = cdp ?? this.debuggerTransport;
    const attachmentGeneration = await this.ensureTabPrepared(tabId, signal, cdp ? { cdp } : undefined);
    const metrics = await port.sendCommand<CdpLayoutMetricsResult>(
      makeTarget(tabId, null),
      "Page.getLayoutMetrics",
      undefined,
      attachmentGeneration,
      signal,
    );

    const viewportWidth =
      metrics?.cssVisualViewport?.clientWidth ??
      metrics?.visualViewport?.clientWidth ??
      metrics?.cssLayoutViewport?.clientWidth ??
      metrics?.layoutViewport?.clientWidth ??
      0;
    const viewportHeight =
      metrics?.cssVisualViewport?.clientHeight ??
      metrics?.visualViewport?.clientHeight ??
      metrics?.cssLayoutViewport?.clientHeight ??
      metrics?.layoutViewport?.clientHeight ??
      0;

    let devicePixelRatio = 1;
    try {
      throwIfAborted(signal);
      const evalRes = await port.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, null),
        "Runtime.evaluate",
        {
          expression: "window.devicePixelRatio || 1",
          returnByValue: true,
        },
        attachmentGeneration,
        signal,
      );
      const val = evalRes?.result?.value;
      if (typeof val === "number" && Number.isFinite(val) && val > 0) {
        devicePixelRatio = val;
      }
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      const scale = metrics?.cssVisualViewport?.scale ?? metrics?.visualViewport?.scale;
      if (typeof scale === "number" && Number.isFinite(scale) && scale > 0) {
        devicePixelRatio = scale;
      }
    }

    return {
      devicePixelRatio,
      viewportWidth: Number.isFinite(viewportWidth) && viewportWidth >= 0 ? viewportWidth : 0,
      viewportHeight: Number.isFinite(viewportHeight) && viewportHeight >= 0 ? viewportHeight : 0,
    };
  }

  /**
   * Reads strict visual-viewport metrics for mutation targeting. Rejects any
   * missing, non-finite, or non-positive required field (never substitutes zero
   * scroll or fallback dimensions).
   */
  public async getStrictViewport(
    tabId: number,
    cdp?: CdpPort,
    signal?: AbortSignal,
  ): Promise<StrictViewportMetrics> {
    throwIfAborted(signal);
    const port = cdp ?? this.debuggerTransport;
    const attachmentGeneration = await this.ensureTabPrepared(tabId, signal, cdp ? { cdp } : undefined);
    const metrics = await port.sendCommand<CdpLayoutMetricsResult>(
      makeTarget(tabId, null),
      "Page.getLayoutMetrics",
      undefined,
      attachmentGeneration,
      signal,
    );

    const visual = metrics?.cssVisualViewport ?? metrics?.visualViewport;
    const layout = metrics?.cssLayoutViewport ?? metrics?.layoutViewport;
    const viewportWidth = visual?.clientWidth ?? layout?.clientWidth;
    const viewportHeight = visual?.clientHeight ?? layout?.clientHeight;
    const pageX = visual?.pageX;
    const pageY = visual?.pageY;
    const scale = visual?.scale;

    if (
      typeof viewportWidth !== "number" ||
      !Number.isFinite(viewportWidth) ||
      viewportWidth <= 0 ||
      typeof viewportHeight !== "number" ||
      !Number.isFinite(viewportHeight) ||
      viewportHeight <= 0 ||
      typeof pageX !== "number" ||
      !Number.isFinite(pageX) ||
      typeof pageY !== "number" ||
      !Number.isFinite(pageY)
    ) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          "Viewport layout metrics are incomplete or invalid for strict targeting.",
          "not_started",
          true,
        ),
      );
    }

    const zoom = typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? scale : 1;

    return {
      viewportWidth,
      viewportHeight,
      pageX,
      pageY,
      zoom,
    };
  }

  /**
   * Evaluates a substring text predicate across all allowed, non-provisional,
   * non-degraded frames. Never reports `matched: false` when evaluation was
   * incomplete or any allowed frame failed.
   */
  public async evaluateTextPredicate(
    tabId: number,
    documentGeneration: DocumentGeneration,
    text: string,
    cdp?: CdpPort,
    signal?: AbortSignal,
    ownershipToken?: OwnershipToken,
  ): Promise<TextPredicateResult> {
    throwIfAborted(signal);
    const assertOwnershipCurrent = (): void => {
      if (ownershipToken !== undefined && !this.policy.isLeaseCurrent(ownershipToken)) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${tabId} is no longer active.`,
            "not_started",
            false,
          ),
        );
      }
    };
    assertOwnershipCurrent();
    const port = cdp ?? this.debuggerTransport;
    const startNavRev = this.getTabNavRevision(tabId);
    const attachmentGeneration = await this.ensureTabPrepared(
      tabId,
      signal,
      cdp || ownershipToken ? { ...(cdp ? { cdp } : {}), ...(ownershipToken ? { ownershipToken } : {}) } : undefined,
    );
    const state = this.getOrCreateState(tabId);
    const rootFrame = await this.refreshFrameTree(tabId, state, attachmentGeneration, signal, cdp);
    assertOwnershipCurrent();

    if (!rootFrame.allowed) {
      return { evaluationComplete: false, matched: false, truncated: false };
    }

    const startFrameIdentityRev = state.frameIdentityRevision;

    const expression = buildTextWaitExpression(text);

    const isFrameCandidateStillValid = (
      frameId: string,
      expectedSessionId: string | null,
      expectedSessionIncarnation: number | null,
      expectedChildDocRev: number,
    ): boolean => {
      const live = state.framesById.get(frameId);
      if (
        !live ||
        !live.allowed ||
        live.provisional === true ||
        live.identityDegraded === true ||
        live.sessionId !== expectedSessionId ||
        live.sessionIncarnation !== expectedSessionIncarnation ||
        (state.childDocRevisionByFrame.get(frameId) ?? 0) !== expectedChildDocRev ||
        !this.isFrameAndAncestorsAllowed(state, frameId)
      ) {
        return false;
      }
      if (expectedSessionId !== null) {
        const sess = state.sessionsById.get(expectedSessionId);
        if (!sess || !sess.allowed || sess.incarnation !== expectedSessionIncarnation) {
          return false;
        }
      }
      return true;
    };

    let incomplete = false;
    const candidateFrames = Array.from(state.framesById.values());
    for (const frame of candidateFrames) {
      throwIfAborted(signal);
      assertOwnershipCurrent();
      if (!frame.allowed) {
        if (frame.blockedCode === "CDP_COMMAND_FAILED" || frame.identityDegraded === true) {
          incomplete = true;
        }
        continue;
      }
      if (frame.provisional === true || frame.identityDegraded === true) {
        incomplete = true;
        continue;
      }
      if (!this.isFrameAndAncestorsAllowed(state, frame.frameId)) {
        continue;
      }
      const expectedSessionId = frame.sessionId;
      const expectedSessionIncarnation = frame.sessionIncarnation;
      const expectedChildDocRev = state.childDocRevisionByFrame.get(frame.frameId) ?? 0;
      try {
        // Always evaluate inside an isolated world (including root & OOPIF-root frames).
        const isolated = await port.sendCommand<{ executionContextId?: number }>(
          makeTarget(tabId, expectedSessionId),
          "Page.createIsolatedWorld",
          { frameId: frame.frameId, worldName: "agy-wait-text" },
          attachmentGeneration,
          signal,
        );
        assertOwnershipCurrent();
        if (
          !isFrameCandidateStillValid(
            frame.frameId,
            expectedSessionId,
            expectedSessionIncarnation,
            expectedChildDocRev,
          )
        ) {
          incomplete = true;
          continue;
        }
        if (typeof isolated?.executionContextId !== "number") {
          incomplete = true;
          continue;
        }
        const evalRes = await port.sendCommand<CdpRuntimeEvalResult>(
          makeTarget(tabId, expectedSessionId),
          "Runtime.evaluate",
          {
            contextId: isolated.executionContextId,
            expression,
            returnByValue: true,
          },
          attachmentGeneration,
          signal,
        );
        assertOwnershipCurrent();
        if (
          !isFrameCandidateStillValid(
            frame.frameId,
            expectedSessionId,
            expectedSessionIncarnation,
            expectedChildDocRev,
          )
        ) {
          incomplete = true;
          continue;
        }
        if (evalRes?.exceptionDetails) {
          incomplete = true;
          continue;
        }
        const value = evalRes?.result?.value as
          | {
              matched?: unknown;
              snippet?: unknown;
              matchOffset?: unknown;
              matchLength?: unknown;
              contextComplete?: unknown;
              overflow?: unknown;
            }
          | undefined;
        if (
          typeof value !== "object" ||
          value === null ||
          typeof value.matched !== "boolean" ||
          typeof value.snippet !== "string"
        ) {
          incomplete = true;
          continue;
        }
        if (value.overflow === true && !value.matched) {
          incomplete = true;
          continue;
        }
        if (value.matched) {
          this.assertOperationFence(
            tabId,
            attachmentGeneration,
            documentGeneration,
            startNavRev,
            signal,
            undefined,
            false,
            ownershipToken,
          );
          if (value.contextComplete !== true) {
            return {
              evaluationComplete: true,
              matched: true,
              truncated: false,
            };
          }
          const cropAroundSpan = (
            input: string,
            spanStart: number,
            spanEnd: number,
            pad: number,
          ): string => {
            let cropStart = Math.max(0, spanStart - pad);
            let cropEnd = Math.min(input.length, spanEnd + pad);
            // Avoid slicing through a [REDACTED] token at either boundary.
            const mask = "[REDACTED]";
            let maskIdx = input.indexOf(mask);
            while (maskIdx !== -1) {
              const maskEnd = maskIdx + mask.length;
              if (cropStart > maskIdx && cropStart < maskEnd) cropStart = maskIdx;
              if (cropEnd > maskIdx && cropEnd < maskEnd) cropEnd = maskEnd;
              maskIdx = input.indexOf(mask, maskEnd);
            }
            // Snap UTF-16 surrogate pairs so we never split a pair.
            if (cropStart > 0 && cropStart < input.length) {
              const code = input.charCodeAt(cropStart);
              const prev = input.charCodeAt(cropStart - 1);
              if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
                cropStart -= 1;
              }
            }
            if (cropEnd > 0 && cropEnd < input.length) {
              const code = input.charCodeAt(cropEnd);
              const prev = input.charCodeAt(cropEnd - 1);
              if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
                cropEnd += 1;
              }
            }
            return input.slice(cropStart, cropEnd);
          };
          const hasMatchMeta =
            typeof value.matchOffset === "number" &&
            Number.isInteger(value.matchOffset) &&
            value.matchOffset >= 0 &&
            value.matchOffset <= value.snippet.length;
          const rawOffset = hasMatchMeta ? (value.matchOffset as number) : 0;
          const rawLen =
            hasMatchMeta &&
            typeof value.matchLength === "number" &&
            Number.isInteger(value.matchLength) &&
            value.matchLength >= 0
              ? Math.min(value.matchLength, value.snippet.length - rawOffset)
              : text.length;
          const snippetPad = 32;
          let displaySnippet: string;
          if (this.redactor) {
            if (hasMatchMeta && typeof this.redactor.redactTextWithSpan === "function") {
              const spanRes = this.redactor.redactTextWithSpan(
                value.snippet,
                rawOffset,
                rawOffset + rawLen,
              );
              const spanLen = Math.max(0, spanRes.spanEnd - spanRes.spanStart);
              const maxDirectLen = snippetPad * 2 + spanLen;
              displaySnippet =
                spanRes.text.length <= maxDirectLen
                  ? spanRes.text
                  : cropAroundSpan(spanRes.text, spanRes.spanStart, spanRes.spanEnd, snippetPad);
            } else {
              const redactedContext = this.redactor.redactText(value.snippet);
              const maxDirectLen = snippetPad * 2 + (hasMatchMeta ? rawLen : text.length);
              if (redactedContext.length > maxDirectLen) {
                return {
                  evaluationComplete: true,
                  matched: true,
                  truncated: false,
                };
              }
              displaySnippet = redactedContext;
            }
          } else {
            const maxDirectLen = snippetPad * 2 + rawLen;
            displaySnippet =
              !hasMatchMeta || value.snippet.length <= maxDirectLen
                ? value.snippet
                : cropAroundSpan(value.snippet, rawOffset, rawOffset + rawLen, snippetPad);
          }
          const truncRes = truncateUtf8PreservingMasks(displaySnippet, MAX_WAIT_SNIPPET_BYTES);
          let finalDisplay = truncRes.text;
          let snippetTruncated = truncRes.truncated;
          if (this.redactor) {
            let passes = 0;
            while (passes < 2) {
              const reredacted = this.redactor.redactText(finalDisplay);
              if (reredacted === finalDisplay) {
                break;
              }
              passes += 1;
              if (utf8ByteLength(reredacted) > MAX_WAIT_SNIPPET_BYTES) {
                const reTrunc = truncateUtf8PreservingMasks(reredacted, MAX_WAIT_SNIPPET_BYTES);
                finalDisplay = reTrunc.text;
                snippetTruncated = true;
              } else {
                finalDisplay = reredacted;
              }
            }
            if (
              utf8ByteLength(finalDisplay) > MAX_WAIT_SNIPPET_BYTES ||
              this.redactor.redactText(finalDisplay) !== finalDisplay
            ) {
              return {
                evaluationComplete: true,
                matched: true,
                truncated: false,
              };
            }
          }
          const wrapped = wrapUntrustedContent(frame.origin, finalDisplay, {
            maxBytes: MAX_WAIT_SNIPPET_BYTES,
            randomHex: this.randomHex,
          });
          const matchedSnippet = this.redactor
            ? this.redactor.redactUntrusted(wrapped.content)
            : wrapped.content;
          return {
            evaluationComplete: true,
            matched: true,
            truncated: snippetTruncated || wrapped.truncated,
            matchedSnippet,
          };
        }
      } catch (err) {
        if (isAbortError(err) || signal?.aborted || err instanceof PolicyError) throw err;
        incomplete = true;
      }
    }

    this.assertOperationFence(
      tabId,
      attachmentGeneration,
      documentGeneration,
      startNavRev,
      signal,
      undefined,
      false,
      ownershipToken,
    );
    if (state.frameIdentityRevision !== startFrameIdentityRev) {
      return {
        evaluationComplete: false,
        matched: false,
        truncated: false,
      };
    }
    return {
      evaluationComplete: !incomplete,
      matched: false,
      truncated: false,
    };
  }

  private parseTextEvalValue(value: unknown): { text: string; overflow: boolean } | null {
    if (typeof value === "string") {
      return { text: value, overflow: false };
    }
    if (
      typeof value === "object" &&
      value !== null &&
      typeof (value as { text?: unknown }).text === "string"
    ) {
      return {
        text: (value as { text: string }).text,
        overflow: (value as { overflow?: unknown }).overflow === true,
      };
    }
    return null;
  }

  private async readTextForBackendNode(
    tabId: number,
    sessionId: string | null,
    backendNodeId: number | null,
    nodeId: number | null,
    attachmentGeneration: AttachmentGeneration,
    signal?: AbortSignal,
    onAfterResolve?: () => void,
    cdp?: CdpPort,
  ): Promise<{ text: string; overflow: boolean }> {
    throwIfAborted(signal);
    const port = cdp ?? this.debuggerTransport;
    const resolveParams: Record<string, unknown> = {};
    if (backendNodeId !== null) {
      resolveParams.backendNodeId = backendNodeId;
    } else if (nodeId !== null && nodeId > 0) {
      resolveParams.nodeId = nodeId;
    } else {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Element reference has no valid DOM node identifier.",
          "not_started",
          false,
        ),
      );
    }

    const target = makeTarget(tabId, sessionId);
    let resolved: { object?: { objectId?: string } };
    try {
      resolved = await port.sendCommand<{ object?: { objectId?: string } }>(
        target,
        "DOM.resolveNode",
        resolveParams,
        attachmentGeneration,
        signal,
      );
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw err;
      if (isMissingNodeError(err)) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            "Element reference is no longer present in the DOM.",
            "not_started",
            false,
          ),
        );
      }
      throw err;
    }

    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      throw new PolicyError(
        makeProtocolError(
          "STALE_ELEMENT_REF",
          "Element reference could not be resolved in DOM.",
          "not_started",
          false,
        ),
      );
    }

    if (onAfterResolve) {
      try {
        onAfterResolve();
      } catch (err) {
        const releaseSignal = signal?.aborted ? AbortSignal.timeout(500) : signal;
        await port
          .sendCommand(target, "Runtime.releaseObject", { objectId }, attachmentGeneration, releaseSignal)
          .catch(() => undefined);
        throw err;
      }
    }

    try {
      throwIfAborted(signal);
      const callRes = await port.sendCommand<CdpRuntimeEvalResult>(
        target,
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: READ_NODE_TEXT_FUNCTION,
          returnByValue: true,
        },
        attachmentGeneration,
        signal,
      );
      const parsed = !callRes?.exceptionDetails
        ? this.parseTextEvalValue(callRes?.result?.value)
        : null;
      if (!parsed) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Element text evaluation failed or returned a non-string value.",
            "not_started",
            true,
          ),
        );
      }
      return parsed;
    } finally {
      const releaseSignal = signal?.aborted ? AbortSignal.timeout(500) : signal;
      await port
        .sendCommand(target, "Runtime.releaseObject", { objectId }, attachmentGeneration, releaseSignal)
        .catch(() => undefined);
    }
  }

  /**
   * Reads text page-wide, for a specific allowed `frameId`, for a generation-fenced
   * `@eN` ref target, or for viewport coordinates (`coords`), enforcing UTF-8
   * scalar-safe truncation at `maxBytes` (default `65_536`, max `1_048_576`),
   * redacting sensitive password/OTP/card inputs, and wrapping the result in
   * `UntrustedPageContent`.
   */
  public async readText(
    tabId: number,
    documentGeneration: DocumentGeneration,
    options: ReadTextOptions = {},
    signal?: AbortSignal,
    cdp?: CdpPort,
  ): Promise<ReadTextOutput> {
    throwIfAborted(signal);
    const port = cdp ?? this.debuggerTransport;
    const maxBytes = normalizeMaxBytes(options.maxBytes);
    const requestedFrameId =
      typeof options.frameId === "string" && options.frameId.trim() !== ""
        ? options.frameId.trim()
        : null;

    const startNavRev = this.getTabNavRevision(tabId);
    const attachmentGeneration = await this.ensureTabPrepared(tabId, signal, cdp ? { cdp } : undefined);
    const state = this.getOrCreateState(tabId);
    const preRefreshRefFrameId =
      options.target?.type === "ref"
        ? state.refsByDocKey.get(docKey(attachmentGeneration, documentGeneration))?.get(options.target.ref)
            ?.frameId
        : undefined;
    const prevTargetSnapshot =
      requestedFrameId !== null ? this.captureTargetedPreRefresh(state, requestedFrameId) : undefined;
    const rootFrame = await this.refreshFrameTree(tabId, state, attachmentGeneration, signal, cdp);

    if (!rootFrame.allowed) {
      throw new PolicyError(
        makeProtocolError(
          rootFrame.blockedCode ?? "PROTECTED_ORIGIN",
          `Tab ${tabId} origin is blocked by policy.`,
          "not_started",
          false,
        ),
      );
    }

    let origin: string;
    let rawText: string;
    let textOverflow: boolean;
    let ancestryFence: AncestryFence | undefined;
    let verifiedTarget:
      | { targetFrame: FrameEntry; baselineChildRev: number; ancestryFence: AncestryFence }
      | undefined;
    let startChildDocRevs: Map<string, number> | undefined;
    if (requestedFrameId !== null && prevTargetSnapshot) {
      verifiedTarget = this.verifyTargetedPostRefresh(state, requestedFrameId, prevTargetSnapshot);
      startChildDocRevs = new Map<string, number>([
        [requestedFrameId, verifiedTarget.baselineChildRev],
      ]);
    }

    if (options.target?.type === "ref") {
      if (
        requestedFrameId !== null &&
        options.target.frameId !== undefined &&
        options.target.frameId !== null &&
        options.target.frameId !== requestedFrameId
      ) {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `Requested frameId "${requestedFrameId}" conflicts with target.frameId "${options.target.frameId}".`,
            "not_started",
            false,
          ),
        );
      }

      if (
        preRefreshRefFrameId !== undefined &&
        state.framesById.get(preRefreshRefFrameId)?.identityDegraded === true
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Element ref "${options.target.ref}" owning frame "${preRefreshRefFrameId}" identity degraded during refresh.`,
            "not_started",
            true,
          ),
        );
      }
      const resolved = this.resolveRefTarget(
        tabId,
        options.target,
        attachmentGeneration,
        documentGeneration,
      );
      if (requestedFrameId !== null && resolved.frameId !== requestedFrameId) {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `Requested frameId "${requestedFrameId}" does not match ref frame "${resolved.frameId}".`,
            "not_started",
            false,
          ),
        );
      }
      const frame = state.framesById.get(resolved.frameId);
      if (
        !frame ||
        !frame.allowed ||
        frame.provisional === true ||
        !this.isFrameAndAncestorsAllowed(state, resolved.frameId) ||
        frame.sessionId !== resolved.sessionId ||
        frame.sessionIncarnation !== resolved.sessionIncarnation ||
        (resolved.sessionId !== null &&
          state.sessionsById.get(resolved.sessionId)?.incarnation !== resolved.sessionIncarnation)
      ) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Frame "${resolved.frameId}" does not exist or is blocked by origin policy.`,
            "not_started",
            false,
          ),
        );
      }
      startChildDocRevs = this.snapshotChildDocRevs(state, [resolved.frameId]);
      ancestryFence = this.captureAncestryFence(state, resolved.frameId);
      const refFence = ancestryFence;
      origin = frame.origin;
      const nodeTextRes = await this.readTextForBackendNode(
        tabId,
        resolved.sessionId,
        resolved.backendNodeId,
        resolved.nodeId,
        attachmentGeneration,
        signal,
        () => this.assertAncestryFence(state, refFence),
        cdp,
      );
      rawText = nodeTextRes.text;
      textOverflow = nodeTextRes.overflow;
    } else if (options.target?.type === "coords") {
      if (options.target.expectedDocumentGeneration !== documentGeneration) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Coordinate target documentGeneration mismatch (expected ${options.target.expectedDocumentGeneration}, current ${documentGeneration}).`,
            "not_started",
            false,
          ),
        );
      }
      const { x, y } = options.target;
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new PolicyError(
          makeProtocolError("INVALID_PARAMS", "Coordinates x and y must be finite numbers.", "not_started", false),
        );
      }

      // Convert visual-viewport CSS coords into document coords for CDP getNodeForLocation.
      const viewport = await this.getSessionViewport(tabId, null, attachmentGeneration, undefined, signal, cdp);
      const releaseOverlay = this.overlaySuppressor
        ? await this.overlaySuppressor.acquire(tabId, { hidePixels: false })
        : undefined;
      let loc: {
        backendNodeId?: number;
        frameId?: string;
        nodeId?: number;
      };
      try {
        loc = await port.sendCommand<{
          backendNodeId?: number;
          frameId?: string;
          nodeId?: number;
        }>(
          makeTarget(tabId, null),
          "DOM.getNodeForLocation",
          {
            x: Math.round(x + viewport.pageX),
            y: Math.round(y + viewport.pageY),
            includeUserAgentShadowDOM: false,
          },
          attachmentGeneration,
          signal,
        );
      } finally {
        releaseOverlay?.();
      }

      const hitFrameId =
        typeof loc?.frameId === "string" && loc.frameId !== "" ? loc.frameId : rootFrame.frameId;
      if (requestedFrameId !== null && hitFrameId !== requestedFrameId) {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `Coordinates hit frame "${hitFrameId}", which does not match requested frameId "${requestedFrameId}".`,
            "not_started",
            false,
          ),
        );
      }
      const hitFrame = state.framesById.get(hitFrameId);
      if (!hitFrame || !hitFrame.allowed || !this.isFrameAndAncestorsAllowed(state, hitFrameId)) {
        throw new PolicyError(
          makeProtocolError(
            hitFrame?.blockedCode ?? "PROTECTED_ORIGIN",
            `Target coordinates hit blocked or unverified frame "${hitFrameId}".`,
            "not_started",
            false,
          ),
        );
      }
      if (hitFrame.sessionId !== null) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Cross-origin coordinate text reads require a snapshot @eN ref target.",
            "not_started",
            false,
          ),
        );
      }
      if (verifiedTarget !== undefined) {
        this.assertAncestryFence(state, verifiedTarget.ancestryFence);
        ancestryFence = verifiedTarget.ancestryFence;
      } else {
        ancestryFence = this.captureAncestryFence(state, hitFrameId);
      }
      if (!startChildDocRevs) {
        startChildDocRevs = this.snapshotChildDocRevs(state, [hitFrameId]);
      }
      const coordsFence = ancestryFence;
      origin = hitFrame.origin;
      const nodeTextRes = await this.readTextForBackendNode(
        tabId,
        null,
        typeof loc?.backendNodeId === "number" ? loc.backendNodeId : null,
        typeof loc?.nodeId === "number" ? loc.nodeId : null,
        attachmentGeneration,
        signal,
        () => this.assertAncestryFence(state, coordsFence),
        cdp,
      );
      rawText = nodeTextRes.text;
      textOverflow = nodeTextRes.overflow;
    } else if (requestedFrameId !== null && verifiedTarget) {
      const targetFrame = verifiedTarget.targetFrame;
      ancestryFence = verifiedTarget.ancestryFence;
      origin = targetFrame.origin;
      const ownerSessionRootFrameId =
        targetFrame.sessionId === null
          ? rootFrame.frameId
          : state.sessionsById.get(targetFrame.sessionId)?.sessionRootFrameId ?? targetFrame.frameId;
      let contextId: number | undefined;
      if (targetFrame.frameId !== ownerSessionRootFrameId) {
        const isolated = await port.sendCommand<{ executionContextId?: number }>(
          makeTarget(tabId, targetFrame.sessionId),
          "Page.createIsolatedWorld",
          { frameId: targetFrame.frameId, worldName: "agy-read-text" },
          attachmentGeneration,
          signal,
        );
        if (typeof isolated?.executionContextId !== "number") {
          throw new PolicyError(
            makeProtocolError(
              "CDP_COMMAND_FAILED",
              `Failed to create isolated world for frame "${targetFrame.frameId}".`,
              "not_started",
              false,
            ),
          );
        }
        contextId = isolated.executionContextId;
        // Re-verify full ancestry & owning session before dispatching Runtime.evaluate.
        this.assertAncestryFence(state, ancestryFence);
      }
      const evalParams: Record<string, unknown> = {
        expression: buildPageReadTextExpression(),
        returnByValue: true,
      };
      if (contextId !== undefined) {
        evalParams.contextId = contextId;
      }
      const evalRes = await port.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, targetFrame.sessionId),
        "Runtime.evaluate",
        evalParams,
        attachmentGeneration,
        signal,
      );
      const parsed = !evalRes?.exceptionDetails
        ? this.parseTextEvalValue(evalRes?.result?.value)
        : null;
      if (!parsed) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            `Text evaluation in frame "${targetFrame.frameId}" failed or returned a non-string value.`,
            "not_started",
            true,
          ),
        );
      }
      rawText = parsed.text;
      textOverflow = parsed.overflow;
    } else {
      origin = rootFrame.origin;
      const evalRes = await port.sendCommand<CdpRuntimeEvalResult>(
        makeTarget(tabId, null),
        "Runtime.evaluate",
        {
          expression: buildPageReadTextExpression(),
          returnByValue: true,
        },
        attachmentGeneration,
        signal,
      );
      const parsed = !evalRes?.exceptionDetails
        ? this.parseTextEvalValue(evalRes?.result?.value)
        : null;
      if (!parsed) {
        throw new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Root frame text evaluation failed or returned a non-string value.",
            "not_started",
            true,
          ),
        );
      }
      rawText = parsed.text;
      textOverflow = parsed.overflow;
    }

    // Fence before returning content so mid-read navigations never leak stale data.
    this.assertOperationFence(
      tabId,
      attachmentGeneration,
      documentGeneration,
      startNavRev,
      signal,
      startChildDocRevs,
      false,
    );
    if (ancestryFence) {
      this.assertAncestryFence(state, ancestryFence);
    }

    const wrapped = wrapUntrustedContent(origin, rawText, {
      maxBytes,
      randomHex: this.randomHex,
    });

    return {
      tabId,
      documentGeneration,
      content: wrapped.content,
      truncated: wrapped.truncated || textOverflow,
      byteLength: wrapped.byteLength,
    };
  }
}
