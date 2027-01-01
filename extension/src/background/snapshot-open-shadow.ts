/**
 * Pure helpers for open Shadow DOM coverage accounting, strict fail-closed
 * ignored-node recovery, CDP slot reconstruction, visibility probe scripts,
 * and modal-first candidate ordering.
 *
 * Leaf module: imports ONLY `./sensitive-input.js` and `./snapshot-ax-prune.js`.
 */

import { isSensitiveInputAttrs } from "./sensitive-input.js";
import {
  type AxPruneNodeLike,
  MAX_PRUNE_SUBTREE_NODES,
  MODAL_ROLES,
} from "./snapshot-ax-prune.js";

export const MAX_SHADOW_BOX_PROBES = 64;
export const MAX_SHADOW_PROBE_MS = 400;

export const NON_REF_READABLE_ROLES = new Set<string>(["row", "cell", "columnheader", "heading"]);

const NON_RENDERED_TEXT_TAGS = new Set<string>([
  "STYLE",
  "SCRIPT",
  "NOSCRIPT",
  "TEMPLATE",
  "HEAD",
  "TITLE",
  "META",
  "LINK",
  "DEFS",
]);

export function firstNonEmptyTrimmed(...values: ReadonlyArray<string | undefined | null>): string {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed !== "") return trimmed;
    }
  }
  return "";
}

export interface ShadowProbeResult {
  visible: boolean;
  modalSearchIncomplete?: boolean;
}

export const VISIBILITY_PROBE_FUNCTION = `function() {
  if (typeof this.checkVisibility === "function") {
    try {
      if (!this.checkVisibility({ visibilityProperty: true })) {
        return { visible: false };
      }
    } catch (_err) {
      return { visible: false };
    }
  }
  var composedParent = function(node) {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentNode) return node.parentNode;
    if (node.nodeType === 11 && node.host) return node.host;
    return null;
  };
  var cur = this;
  var steps = 0;
  while (cur && steps < 256) {
    steps++;
    if (cur.nodeType === 1) {
      if (cur.inert === true || (typeof cur.hasAttribute === "function" && cur.hasAttribute("inert"))) {
        return { visible: false };
      }
      var ah = typeof cur.getAttribute === "function" ? cur.getAttribute("aria-hidden") : null;
      if (typeof ah === "string" && ah.trim().toLowerCase() === "true") {
        return { visible: false };
      }
    }
    cur = composedParent(cur);
  }
  if (cur && steps >= 256) {
    return { visible: false };
  }
  // Fast path: if the candidate itself is inside an open top-layer modal dialog,
  // accept it immediately even when a global modal scan would hit a cap.
  var selfModalCur = this;
  var selfModalSteps = 0;
  while (selfModalCur && selfModalSteps < 256) {
    selfModalSteps++;
    try {
      if (
        typeof selfModalCur.matches === "function" &&
        selfModalCur.matches("dialog:modal")
      ) {
        return { visible: true };
      }
    } catch (_e) {
      // Ignore nodes without selector matching support.
    }
    selfModalCur = composedParent(selfModalCur);
  }
  var modalSearchIncomplete = false;
  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    var MAX_MODAL_ELEMENTS = 50000;
    var MAX_MODAL_ROOTS = 512;
    var MAX_MODAL_MS = 20;
    var hasDateNow = typeof Date !== "undefined" && typeof Date.now === "function";
    var startMs = hasDateNow ? Date.now() : 0;
    var timedOut = function() {
      return hasDateNow && (Date.now() - startMs) >= MAX_MODAL_MS;
    };
    var modals = [];
    var seenRoots = [];
    var rootStack = [document];
    var scannedShadowRoots = 0;
    var scannedElements = 0;
    while (rootStack.length > 0) {
      if (timedOut()) {
        modalSearchIncomplete = true;
        break;
      }
      var root = rootStack.pop();
      if (!root || seenRoots.indexOf(root) !== -1) continue;
      if (root !== document && scannedShadowRoots >= MAX_MODAL_ROOTS) {
        modalSearchIncomplete = true;
        break;
      }
      seenRoots.push(root);
      if (root !== document) {
        scannedShadowRoots++;
      }
      if (typeof root.querySelectorAll === "function") {
        var found = root.querySelectorAll("dialog:modal");
        if (found) {
          for (var fi = 0; fi < found.length; fi++) {
            modals.push(found[fi]);
          }
        }
        var els = root.querySelectorAll("*");
        if (els) {
          var remaining = MAX_MODAL_ELEMENTS - scannedElements;
          if (remaining <= 0) {
            modalSearchIncomplete = true;
            break;
          }
          var minIndex = 0;
          if (els.length > remaining) {
            minIndex = els.length - remaining;
            modalSearchIncomplete = true;
          }
          var discovered = [];
          var hitTimeLimit = false;
          for (var ei = els.length - 1; ei >= minIndex; ei--) {
            scannedElements++;
            if ((scannedElements & 1023) === 0 && timedOut()) {
              modalSearchIncomplete = true;
              hitTimeLimit = true;
              break;
            }
            var sr = els[ei] && els[ei].shadowRoot;
            if (sr && seenRoots.indexOf(sr) === -1) {
              discovered.push(sr);
            }
          }
          if (hitTimeLimit) {
            break;
          }
          for (var di = discovered.length - 1; di >= 0; di--) {
            rootStack.push(discovered[di]);
          }
        }
      }
    }
    if (rootStack.length > 0) {
      modalSearchIncomplete = true;
    }
    if (modals.length > 0) {
      var insideModal = false;
      var mCur = this;
      var mSteps = 0;
      while (mCur && mSteps < 256) {
        mSteps++;
        if (modals.indexOf(mCur) !== -1) {
          insideModal = true;
          break;
        }
        mCur = composedParent(mCur);
      }
      if (!insideModal) {
        return modalSearchIncomplete
          ? { visible: false, modalSearchIncomplete: true }
          : { visible: false };
      }
      return modalSearchIncomplete
        ? { visible: true, modalSearchIncomplete: true }
        : { visible: true };
    }
    if (modalSearchIncomplete) {
      return { visible: true, modalSearchIncomplete: true };
    }
  }
  return { visible: true };
}`;

export interface ShadowDomNodeLike {
  nodeId: number;
  backendNodeId?: number;
  nodeType?: number;
  nodeName?: string;
  nodeValue?: string;
  frameId?: string;
  attributes?: string[];
  children?: ShadowDomNodeLike[];
  shadowRoots?: ShadowDomNodeLike[];
  shadowRootType?: string;
  contentDocument?: ShadowDomNodeLike;
}

export interface ShadowBoxResult {
  box: { x: number; y: number; width: number; height: number };
  contentQuad: number[];
}

export type SlotOwnershipMap = ReadonlyMap<ShadowDomNodeLike, ReadonlyArray<ShadowDomNodeLike>>;

export interface IndexedShadowNode {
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
  node: ShadowDomNodeLike;
  scopeNodesById?: ReadonlyMap<string, ShadowDomNodeLike>;
  excludedLabelIds?: ReadonlySet<string>;
  hostLightChildren?: ReadonlyArray<ShadowDomNodeLike>;
  slotOwnershipMap?: SlotOwnershipMap;
}

export interface SessionShadowCache {
  readonly sessionId: string | null;
  readonly sessionIncarnation: number | null;
  readonly openShadowNodesByFrame: Map<string, IndexedShadowNode[]>;
  readonly boxCache: Map<number, ShadowBoxResult | null>;
  readonly visibilityCache: Map<number, ShadowProbeResult>;
  readonly forbiddenBackendIds: Set<number>;
  readonly axCoveredBackendIds: Set<number>;
  readonly axInteractiveBackendIds: Set<number>;
  readonly recoverableIgnoredBackendIds: Set<number>;
}

export function createSessionShadowCache(
  sessionId: string | null,
  sessionIncarnation: number | null,
): SessionShadowCache {
  return {
    sessionId,
    sessionIncarnation,
    openShadowNodesByFrame: new Map(),
    boxCache: new Map(),
    visibilityCache: new Map(),
    forbiddenBackendIds: new Set(),
    axCoveredBackendIds: new Set(),
    axInteractiveBackendIds: new Set(),
    recoverableIgnoredBackendIds: new Set(),
  };
}

function parseRawAttrs(rawAttrs: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawAttrs) return out;
  for (let i = 0; i + 1 < rawAttrs.length; i += 2) {
    const key = rawAttrs.at(i);
    const value = rawAttrs.at(i + 1);
    if (typeof key === "string" && typeof value === "string") {
      const lowerKey = key.toLowerCase();
      if (lowerKey === "__proto__") continue;
      Object.defineProperty(out, lowerKey, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return out;
}

function isOverlayAttrs(nodeName: string, attrs: Record<string, string>): boolean {
  return nodeName.toUpperCase() === "AGY-CHROME-OVERLAY" || attrs["data-agy-overlay"] === "1";
}

function isHiddenByAttrs(attrs: Record<string, string>): boolean {
  if ("hidden" in attrs) return true;
  if ((attrs["aria-hidden"] ?? "").trim().toLowerCase() === "true") return true;
  const style = attrs.style ?? "";
  if (style !== "") {
    if (/(?:^|;)\s*display\s*:\s*none\b/i.test(style)) return true;
    if (/(?:^|;)\s*visibility\s*:\s*hidden\b/i.test(style)) return true;
  }
  return false;
}

function isAxPropTruthy(node: AxPruneNodeLike, propName: string): boolean {
  return Boolean(
    node.properties?.some(
      (p) => p.name === propName && (p.value?.value === true || p.value?.value === "true"),
    ),
  );
}

function readAxRole(node: AxPruneNodeLike): string {
  const raw = node.role?.value;
  const text =
    typeof raw === "string"
      ? raw
      : typeof raw === "number" || typeof raw === "boolean"
        ? String(raw)
        : "";
  return text.toLowerCase();
}

export interface SkippedAxCheckContext {
  readonly axById: ReadonlyMap<string, AxPruneNodeLike>;
  readonly includeHidden: boolean;
  readonly inHiddenDomSubtree: boolean;
  readonly isSensitiveNode: boolean;
  readonly domRole?: string;
}

/**
 * Strict fail-closed allow-list for skipped AX nodes.
 *
 * Returns `true` when the backend ID MUST be blocked/forbidden from open-shadow
 * recovery. Returns `false` ONLY when ALL recovery criteria hold:
 * 1. `axNode.ignored === true`
 * 2. `!isHidden` (or `includeHidden`), `!inHiddenDomSubtree`, `!isSensitiveNode`
 * 3. Neither AX nor DOM role is `none` or `presentation`
 * 4. `ignoredReasons` is a non-empty array whose every entry has `name === "uninteresting"`
 * 5. Descendant scan finds zero non-ignored / non-hidden AX descendants (blocks on 64-node cap, cycle, or missing child)
 */
export function shouldMarkSkippedAxBackendId(
  axNode: AxPruneNodeLike,
  ctx: SkippedAxCheckContext,
): boolean {
  if (axNode.ignored !== true) return true;
  const isHidden = isAxPropTruthy(axNode, "hidden");
  if ((isHidden && !ctx.includeHidden) || ctx.inHiddenDomSubtree || ctx.isSensitiveNode) {
    return true;
  }
  const axRole = readAxRole(axNode);
  const domRole = (ctx.domRole ?? "").trim().toLowerCase();
  if (
    axRole === "none" ||
    axRole === "presentation" ||
    domRole === "none" ||
    domRole === "presentation"
  ) {
    return true;
  }
  const reasons = axNode.ignoredReasons;
  if (
    !Array.isArray(reasons) ||
    reasons.length === 0 ||
    !reasons.every((r) => r.name === "uninteresting")
  ) {
    return true;
  }

  const visited = new Set<string>([axNode.nodeId]);
  const stack: string[] = [...(axNode.childIds ?? [])];
  while (stack.length > 0) {
    const cid = stack.pop()!;
    const child = ctx.axById.get(cid);
    if (!child || visited.has(cid) || visited.size > MAX_PRUNE_SUBTREE_NODES) {
      return true;
    }
    visited.add(cid);
    const childHidden = isAxPropTruthy(child, "hidden");
    if (child.ignored !== true && !(childHidden && !ctx.includeHidden)) {
      return true;
    }
    if (child.childIds) {
      for (const grand of child.childIds) {
        stack.push(grand);
      }
    }
  }
  return false;
}

export function isClosedDialogElement(
  tag: string,
  attrs: Readonly<Record<string, string>>,
): boolean {
  return tag === "DIALOG" && !("open" in attrs) && !("popover" in attrs);
}

export function isActiveModalDomElement(
  tag: string,
  attrRole: string,
  attrs: Readonly<Record<string, string>>,
  inHiddenSubtree: boolean,
): boolean {
  if (inHiddenSubtree) return false;
  if (tag === "DIALOG") return "open" in attrs;
  return MODAL_ROLES.has(attrRole);
}

export interface BuildCoverageSetsInput {
  readonly axNodes: ReadonlyArray<AxPruneNodeLike>;
  readonly includeHidden: boolean;
  readonly domByBackendId: ReadonlyMap<
    number,
    { inHiddenSubtree: boolean; inOverlay?: boolean; nodeName: string; attributes: Record<string, string> }
  >;
  readonly isSensitiveAxNode: (node: AxPruneNodeLike, lowerRole: string) => boolean;
  readonly isInteractiveAxRole?: (lowerRole: string) => boolean;
}

/**
 * Budget-independent full session pre-pass over ALL cached `axNodes`.
 * Precedence:
 * (1) `forbiddenBackendIds` always wins
 * (2) `axCoveredBackendIds` (normally represented unignored AX nodes)
 * (3) `recoverableIgnoredBackendIds` (strictly allow-listed `uninteresting` ignored nodes)
 */
export function buildShadowCoverageSets(
  cache: SessionShadowCache,
  input: BuildCoverageSetsInput,
): void {
  const axById = new Map<string, AxPruneNodeLike>();
  for (const node of input.axNodes) {
    axById.set(node.nodeId, node);
  }

  const markSubtreeForbidden = (start: AxPruneNodeLike): void => {
    const visited = new Set<string>();
    const stack: AxPruneNodeLike[] = [start];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur.nodeId)) continue;
      visited.add(cur.nodeId);
      if (typeof cur.backendDOMNodeId === "number") {
        cache.forbiddenBackendIds.add(cur.backendDOMNodeId);
      }
      if (cur.childIds) {
        for (const cid of cur.childIds) {
          const child = axById.get(cid);
          if (child) stack.push(child);
        }
      }
    }
  };

  for (const node of input.axNodes) {
    const backendId = typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : null;
    const lowerRole = readAxRole(node);
    const domMatch = backendId !== null ? input.domByBackendId.get(backendId) : undefined;
    const isOverlay = Boolean(
      domMatch && (domMatch.inOverlay || isOverlayAttrs(domMatch.nodeName, domMatch.attributes)),
    );
    const isSensitive =
      input.isSensitiveAxNode(node, lowerRole) ||
      (domMatch !== undefined && isSensitiveInputAttrs(domMatch.nodeName, domMatch.attributes));

    if (isOverlay || isSensitive) {
      markSubtreeForbidden(node);
      continue;
    }

    if (backendId === null) continue;

    if (lowerRole === "inlinetextbox") {
      cache.forbiddenBackendIds.add(backendId);
      continue;
    }

    const isHidden = isAxPropTruthy(node, "hidden");
    if (node.ignored === true || (isHidden && !input.includeHidden)) {
      const blocked = shouldMarkSkippedAxBackendId(node, {
        axById,
        includeHidden: input.includeHidden,
        inHiddenDomSubtree: domMatch?.inHiddenSubtree === true,
        isSensitiveNode: isSensitive,
        domRole: domMatch?.attributes.role,
      });
      if (blocked) {
        cache.forbiddenBackendIds.add(backendId);
      } else {
        cache.recoverableIgnoredBackendIds.add(backendId);
      }
      continue;
    }

    cache.axCoveredBackendIds.add(backendId);
    if (input.isInteractiveAxRole?.(lowerRole)) {
      cache.axInteractiveBackendIds.add(backendId);
    }
  }
}

/**
 * Applies the 4-step shadow recovery precedence:
 * 1. `sessionForbiddenBackendIds` always wins
 * 2. `sessionAxCoveredBackendIds` prevents DOM duplication
 * 3. `attemptEmittedBackendIds` / `attemptSuppressedBackendIds`
 * 4. `recoverableIgnoredBackendIds` (or absent from AX entirely)
 */
export function canRecoverShadowBackendId(
  backendNodeId: number | null,
  cache: SessionShadowCache,
  attemptEmittedBackendIds: ReadonlySet<number>,
  attemptSuppressedBackendIds: ReadonlySet<number>,
): boolean {
  if (backendNodeId === null) return true;
  if (cache.forbiddenBackendIds.has(backendNodeId)) return false;
  if (cache.axCoveredBackendIds.has(backendNodeId)) return false;
  if (attemptEmittedBackendIds.has(backendNodeId)) return false;
  if (attemptSuppressedBackendIds.has(backendNodeId)) return false;
  return true;
}

export function parseShadowProbeResult(callRes: {
  result?: { type?: string; value?: unknown };
  exceptionDetails?: unknown;
} | undefined): ShadowProbeResult {
  if (!callRes || callRes.exceptionDetails) return { visible: false };
  if (callRes.result?.type === "undefined") return { visible: false };
  const val = callRes.result?.value;
  if (typeof val === "boolean") {
    return { visible: val };
  }
  if (val && typeof val === "object" && "visible" in val) {
    const rec = val as { visible?: unknown; modalSearchIncomplete?: unknown };
    if (typeof rec.visible !== "boolean") return { visible: false };
    if (rec.modalSearchIncomplete === true) {
      return { visible: rec.visible, modalSearchIncomplete: true };
    }
    return { visible: rec.visible };
  }
  return { visible: false };
}

export function isShadowProbeResultVisible(callRes: {
  result?: { type?: string; value?: unknown };
  exceptionDetails?: unknown;
} | undefined): boolean {
  return parseShadowProbeResult(callRes).visible;
}

export function orderShadowCandidates<
  T extends { inModalSubtree?: boolean; inStatusSubtree?: boolean },
>(
  candidates: ReadonlyArray<T>,
): T[] {
  const modal: T[] = [];
  const status: T[] = [];
  const rest: T[] = [];
  for (const item of candidates) {
    if (item.inModalSubtree) modal.push(item);
    else if (item.inStatusSubtree) status.push(item);
    else rest.push(item);
  }
  return [...modal, ...status, ...rest];
}

export function isCustomButtonHostWithInnerButton(node: ShadowDomNodeLike): boolean {
  const tag = (node.nodeName ?? "").toUpperCase();
  if (!tag.includes("-") || !tag.endsWith("-BUTTON")) return false;
  return findUnambiguousInnerButton(node) !== null;
}

export function shouldEmitNonRefShadowRole(
  role: string,
  inModalSubtree: boolean,
  interactiveOnly = false,
): boolean {
  const lower = role.toLowerCase();
  if (lower === "row" || lower === "cell" || lower === "columnheader") {
    return interactiveOnly ? inModalSubtree : true;
  }
  if (lower === "heading") {
    return interactiveOnly ? inModalSubtree : false;
  }
  if (lower === "dialog" || lower === "alertdialog" || lower === "alert") {
    return interactiveOnly;
  }
  return false;
}

const KNOWN_ICON_LIGATURES = new Set<string>([
  "delete",
  "delete_outline",
  "delete_forever",
  "close",
  "clear",
  "cancel",
  "more_vert",
  "more_horiz",
  "add",
  "remove",
  "edit",
  "menu",
  "check",
  "refresh",
  "search",
  "settings",
  "arrow_back",
  "arrow_forward",
  "expand_more",
  "expand_less",
  "chevron_left",
  "chevron_right",
  "open_in_new",
  "content_copy",
  "download",
  "upload",
  "visibility",
  "visibility_off",
  "help",
  "info",
  "warning",
  "error",
  "trash",
  "stop",
  "play_arrow",
  "pause",
  "delete_sweep",
  "power_settings_new",
  "restart_alt",
  "stop_circle",
  "highlight_off",
  "cancel_presentation",
  "link_off",
  "cloud_off",
  "eject",
]);

export function isGenericIconLigatureText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === "") return true;
  return KNOWN_ICON_LIGATURES.has(trimmed);
}

/**
 * Resolves whether a custom `*-BUTTON` host label may replace an inner button's
 * own text/AX name. Returns `hostLabel` ONLY when the inner button's own text
 * is empty or a generic Material icon ligature.
 */
export function resolveInheritedHostButtonLabel(
  hostLabel: string | undefined,
  ownText: string,
): string | null {
  if (!hostLabel) return null;
  const trimmedHost = hostLabel.trim();
  if (trimmedHost === "") return null;
  return isGenericIconLigatureText(ownText) ? trimmedHost : null;
}

function hasMeaningfulTextOutsideNode(
  host: ShadowDomNodeLike,
  excludedNode: ShadowDomNodeLike,
): boolean {
  const openShadow = host.shadowRoots?.find((sr) => sr.shadowRootType === "open");
  const lightPool = host.children ?? [];
  const visited = new Set<ShadowDomNodeLike>();

  const check = (cur: ShadowDomNodeLike): boolean => {
    if (cur === excludedNode || visited.has(cur)) return false;
    visited.add(cur);
    if (cur.nodeType === 8) return false;
    if (cur.nodeType === 3) {
      return typeof cur.nodeValue === "string" && cur.nodeValue.trim() !== "";
    }
    const attrs = parseRawAttrs(cur.attributes);
    const tag = (cur.nodeName ?? "").toUpperCase();
    if (
      tag !== "" &&
      (NON_RENDERED_TEXT_TAGS.has(tag) ||
        tag === "SVG" ||
        isOverlayAttrs(tag, attrs) ||
        isSensitiveInputAttrs(tag, attrs))
    ) {
      return false;
    }
    if (isHiddenByAttrs(attrs)) return false;
    if (tag === "SLOT") {
      const slotName = (attrs.name ?? "").trim();
      let hasAssigned = false;
      for (const lightChild of lightPool) {
        if (lightChild.nodeType === 8) continue;
        const lAttrs = parseRawAttrs(lightChild.attributes);
        if ((lAttrs.slot ?? "").trim() === slotName) {
          hasAssigned = true;
          if (check(lightChild)) return true;
        }
      }
      if (hasAssigned) return false;
    }
    if (cur.children) {
      for (const child of cur.children) {
        if (check(child)) return true;
      }
    }
    return false;
  };

  const roots = openShadow ? (openShadow.children ?? []) : lightPool;
  for (const child of roots) {
    if (check(child)) return true;
  }
  return false;
}

/**
 * Strictly matches icon-button-like custom element hosts (`*-BUTTON`) whose
 * only meaningful content is a single unambiguous visible inner button.
 * Rejects container/dialog/panel hosts like `<confirm-dialog>` or `<account-panel>`.
 */
export function findIconButtonHostTarget(host: ShadowDomNodeLike): ShadowDomNodeLike | null {
  const hostTag = (host.nodeName ?? "").toUpperCase();
  if (!hostTag.includes("-") || !hostTag.endsWith("-BUTTON")) return null;
  const innerButton = findUnambiguousInnerButton(host);
  if (!innerButton) return null;
  if (hasMeaningfulTextOutsideNode(host, innerButton)) return null;
  return innerButton;
}

/**
 * Finds an unambiguous single actionable inner `<button>` / `[role="button"]`
 * inside a custom element host (both light-DOM and open-shadow variants).
 * Returns `null` when zero or more than one inner button is found.
 */
export function findUnambiguousInnerButton(host: ShadowDomNodeLike): ShadowDomNodeLike | null {
  const hostTag = (host.nodeName ?? "").toUpperCase();
  if (!hostTag.includes("-")) return null;

  const state: { match: ShadowDomNodeLike | null; ambiguous: boolean } = {
    match: null,
    ambiguous: false,
  };
  const visited = new Set<ShadowDomNodeLike>([host]);

  const visit = (node: ShadowDomNodeLike): boolean => {
    if (state.ambiguous || visited.has(node)) return state.ambiguous;
    visited.add(node);
    const attrs = parseRawAttrs(node.attributes);
    const tag = (node.nodeName ?? "").toUpperCase();
    if (tag !== "" && (NON_RENDERED_TEXT_TAGS.has(tag) || isOverlayAttrs(tag, attrs) || isSensitiveInputAttrs(tag, attrs))) {
      return false;
    }
    if (isHiddenByAttrs(attrs)) return false;

    const roleAttr = (attrs.role ?? "").trim().toLowerCase();
    const isButton = roleAttr === "button" || (tag === "BUTTON" && roleAttr === "");
    if (isButton) {
      if (state.match !== null) {
        state.ambiguous = true;
        return true;
      }
      state.match = node;
      return false;
    }

    // Do not cross into a nested custom element that has its own label.
    if (tag.includes("-") && firstNonEmptyTrimmed(attrs["aria-label"], attrs.title) !== "") {
      return false;
    }

    if (node.shadowRoots) {
      for (const sr of node.shadowRoots) {
        if (sr.shadowRootType !== "open" || !sr.children) continue;
        for (const child of sr.children) {
          if (visit(child)) return true;
        }
      }
    }
    if (node.children) {
      for (const child of node.children) {
        if (visit(child)) return true;
      }
    }
    return state.ambiguous;
  };

  if (host.shadowRoots) {
    for (const sr of host.shadowRoots) {
      if (sr.shadowRootType !== "open" || !sr.children) continue;
      for (const child of sr.children) {
        if (visit(child)) return null;
      }
    }
  }
  if (host.children) {
    for (const child of host.children) {
      if (visit(child)) return null;
    }
  }

  return state.ambiguous ? null : state.match;
}

export function hasOwnButtonLabel(
  node: ShadowDomNodeLike,
  attrs?: Record<string, string>,
  scopeNodesById?: ReadonlyMap<string, ShadowDomNodeLike>,
  hostLightChildren?: ReadonlyArray<ShadowDomNodeLike>,
  slotOwnershipMap?: SlotOwnershipMap,
): boolean {
  const resolvedAttrs = attrs ?? parseRawAttrs(node.attributes);
  if (firstNonEmptyTrimmed(resolvedAttrs["aria-label"], resolvedAttrs.title) !== "") {
    return true;
  }
  const labelledBy = (resolvedAttrs["aria-labelledby"] ?? "").trim();
  if (labelledBy !== "") {
    if (!scopeNodesById) return true;
    const text = extractAriaLabelledByText(node, {
      scopeNodesById,
      hostLightChildren,
      slotOwnershipMap,
    });
    if (text !== "") return true;
  }
  return false;
}

export interface ShadowScopeInfo {
  readonly byId: Map<string, ShadowDomNodeLike>;
  readonly excludedIds: Set<string>;
}

function collectScopeInfo(root: ShadowDomNodeLike): ShadowScopeInfo {
  const byId = new Map<string, ShadowDomNodeLike>();
  const excludedIds = new Set<string>();
  const walk = (node: ShadowDomNodeLike, inExcludedSubtree: boolean): void => {
    const attrs = parseRawAttrs(node.attributes);
    const tag = (node.nodeName ?? "").toUpperCase();
    const isNonRendered = tag !== "" && NON_RENDERED_TEXT_TAGS.has(tag);
    const isExcluded =
      inExcludedSubtree ||
      (tag !== "" && (isOverlayAttrs(tag, attrs) || isSensitiveInputAttrs(tag, attrs)));
    const id = attrs.id?.trim();
    if (isExcluded) {
      if (id) excludedIds.add(id);
      if (node.children) {
        for (const child of node.children) {
          walk(child, true);
        }
      }
      return;
    }
    if (isNonRendered) {
      return;
    }
    if (id && !byId.has(id)) {
      byId.set(id, node);
    }
    if (node.children) {
      for (const child of node.children) {
        walk(child, false);
      }
    }
  };
  walk(root, false);
  return { byId, excludedIds };
}

export function buildShadowScopeInfo(shadowRoot: ShadowDomNodeLike): ShadowScopeInfo {
  return collectScopeInfo(shadowRoot);
}

export function buildShadowScopeNodesMap(shadowRoot: ShadowDomNodeLike): Map<string, ShadowDomNodeLike> {
  return collectScopeInfo(shadowRoot).byId;
}

export function referencesExcludedLabelId(
  attrs: Record<string, string> | undefined,
  excludedIds: ReadonlySet<string> | undefined,
): boolean {
  if (!attrs || !excludedIds || excludedIds.size === 0) return false;
  const labelledBy = attrs["aria-labelledby"]?.trim();
  if (!labelledBy) return false;
  for (const id of labelledBy.split(/\s+/)) {
    if (id && excludedIds.has(id)) return true;
  }
  return false;
}

/**
 * Computes an immutable per-shadow-root slot-ownership map ONCE in DOM tree
 * order. The first matching `<slot>` owns each light-DOM child (ignoring
 * comment nodes and deduplicating cloned light nodes by `nodeId`).
 */
export function buildShadowSlotOwnershipMap(
  shadowRoot: ShadowDomNodeLike,
  hostLightChildren: ReadonlyArray<ShadowDomNodeLike>,
): SlotOwnershipMap {
  const ownership = new Map<ShadowDomNodeLike, ShadowDomNodeLike[]>();
  const lightBySlotName = new Map<string, ShadowDomNodeLike[]>();
  for (const lightChild of hostLightChildren) {
    if (lightChild.nodeType === 8) continue;
    const lAttrs = parseRawAttrs(lightChild.attributes);
    const targetSlot = (lAttrs.slot ?? "").trim();
    const bucket = lightBySlotName.get(targetSlot);
    if (bucket) {
      bucket.push(lightChild);
    } else {
      lightBySlotName.set(targetSlot, [lightChild]);
    }
  }
  const claimedNodes = new Set<ShadowDomNodeLike>();
  const claimedNodeIds = new Set<number>();
  const visited = new Set<ShadowDomNodeLike>();

  const walk = (node: ShadowDomNodeLike): void => {
    if (visited.has(node)) return;
    visited.add(node);
    const attrs = parseRawAttrs(node.attributes);
    const tag = (node.nodeName ?? "").toUpperCase();
    // Skip only TEMPLATE subtrees for structural slot ownership so slots beneath
    // excluded overlay/sensitive containers still claim light-DOM children and
    // cannot leak them to later duplicate slots.
    if (tag === "TEMPLATE") {
      return;
    }
    if (tag === "SLOT") {
      const slotName = (attrs.name ?? "").trim();
      const assigned: ShadowDomNodeLike[] = [];
      const bucket = lightBySlotName.get(slotName);
      if (bucket) {
        for (const lightChild of bucket) {
          if (claimedNodes.has(lightChild)) continue;
          if (
            typeof lightChild.nodeId === "number" &&
            lightChild.nodeId > 0 &&
            claimedNodeIds.has(lightChild.nodeId)
          ) {
            continue;
          }
          claimedNodes.add(lightChild);
          if (typeof lightChild.nodeId === "number" && lightChild.nodeId > 0) {
            claimedNodeIds.add(lightChild.nodeId);
          }
          assigned.push(lightChild);
        }
      }
      ownership.set(node, assigned);
      if (bucket) {
        lightBySlotName.delete(slotName);
      }
    }
    if (node.children) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };

  walk(shadowRoot);
  return ownership;
}

export interface ExtractCdpTextOptions {
  scopeNodesById?: ReadonlyMap<string, ShadowDomNodeLike>;
  hostLightChildren?: ReadonlyArray<ShadowDomNodeLike>;
  slotOwnershipMap?: SlotOwnershipMap;
  visitedLabelIds?: Set<string>;
  visitedNodes?: Set<ShadowDomNodeLike>;
}

/**
 * Cycle-safe, tree-scoped `aria-labelledby` resolution for a CDP DOM node.
 */
export function extractAriaLabelledByText(
  node: ShadowDomNodeLike,
  options?: ExtractCdpTextOptions,
): string {
  const scopeMap = options?.scopeNodesById;
  if (!scopeMap) return "";
  const attrs = parseRawAttrs(node.attributes);
  const labelledBy = attrs["aria-labelledby"]?.trim();
  if (!labelledBy) return "";

  const visitedNodes = options.visitedNodes ?? new Set<ShadowDomNodeLike>();
  const visitedLabelIds = options.visitedLabelIds ?? new Set<string>();
  visitedNodes.add(node);

  const parts: string[] = [];
  for (const id of labelledBy.split(/\s+/)) {
    if (!id || visitedLabelIds.has(id)) continue;
    visitedLabelIds.add(id);
    const target = scopeMap.get(id);
    if (target) {
      const label = extractCdpNodeText(target, {
        scopeNodesById: scopeMap,
        hostLightChildren: options.hostLightChildren,
        slotOwnershipMap: options.slotOwnershipMap,
        visitedLabelIds,
        visitedNodes,
      });
      if (label) parts.push(label);
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Reconstructs accessible text from a CDP `CdpDomNode` with immutable
 * per-shadow-root slot ownership (named/default slots, text nodes, ignoring
 * comment nodes, fallback only when zero assigned, nested/duplicate slot names
 * without duplication by object or nodeId, skipping unassigned light-DOM
 * children), skipping non-rendered tags, cycle-safe tree-scoped
 * `aria-labelledby`, and overlay/sensitive exclusion.
 */
export function extractCdpNodeText(
  node: ShadowDomNodeLike,
  options?: ExtractCdpTextOptions,
): string {
  const visitedNodes = options?.visitedNodes ?? new Set<ShadowDomNodeLike>();
  const visitedLabelIds = options?.visitedLabelIds ?? new Set<string>();
  const slotOwnershipMap =
    options?.slotOwnershipMap ??
    (options?.hostLightChildren
      ? buildShadowSlotOwnershipMap(node, options.hostLightChildren)
      : undefined);
  if (visitedNodes.has(node)) return "";
  visitedNodes.add(node);

  // Ignore comment nodes.
  if (node.nodeType === 8) {
    return "";
  }
  if (node.nodeType === 3 && typeof node.nodeValue === "string") {
    return node.nodeValue;
  }

  const attrs = parseRawAttrs(node.attributes);
  const tag = (node.nodeName ?? "").toUpperCase();
  if (tag !== "" && NON_RENDERED_TEXT_TAGS.has(tag)) {
    return "";
  }
  if (tag !== "" && (isOverlayAttrs(tag, attrs) || isSensitiveInputAttrs(tag, attrs))) {
    return "";
  }
  if (isHiddenByAttrs(attrs)) {
    return "";
  }

  // Cycle-safe tree-scoped aria-labelledby (when at top-level or explicit scope map exists).
  const scopeMap = options?.scopeNodesById;
  const labelledBy = attrs["aria-labelledby"]?.trim();
  if (labelledBy && scopeMap) {
    const parts: string[] = [];
    for (const id of labelledBy.split(/\s+/)) {
      if (!id || visitedLabelIds.has(id)) continue;
      visitedLabelIds.add(id);
      const target = scopeMap.get(id);
      if (target) {
        const label = extractCdpNodeText(target, {
          scopeNodesById: scopeMap,
          hostLightChildren: options.hostLightChildren,
          slotOwnershipMap,
          visitedLabelIds,
          visitedNodes,
        });
        if (label) parts.push(label);
      }
    }
    if (parts.length > 0) {
      return parts.join(" ").replace(/\s+/g, " ").trim();
    }
  }

  const extractList = (
    items: ReadonlyArray<ShadowDomNodeLike> | undefined,
    listScopeMap: ReadonlyMap<string, ShadowDomNodeLike> | undefined,
    listHostLight: ReadonlyArray<ShadowDomNodeLike> | undefined,
    listSlotMap: SlotOwnershipMap | undefined,
  ): string => {
    if (!items || items.length === 0) return "";
    let out = "";
    for (const child of items) {
      const piece = extractCdpNodeText(child, {
        scopeNodesById: listScopeMap,
        hostLightChildren: listHostLight,
        slotOwnershipMap: listSlotMap,
        visitedLabelIds,
        visitedNodes,
      });
      if (piece) {
        out += out.length > 0 && !/\s$/.test(out) && !/^\s/.test(piece) ? ` ${piece}` : piece;
      }
    }
    return out;
  };

  if (tag === "SLOT") {
    const assigned = slotOwnershipMap?.get(node);
    if (assigned && assigned.length > 0) {
      return extractList(assigned, scopeMap, options?.hostLightChildren, slotOwnershipMap)
        .replace(/\s+/g, " ")
        .trim();
    }
    return extractList(node.children, scopeMap, options?.hostLightChildren, slotOwnershipMap)
      .replace(/\s+/g, " ")
      .trim();
  }

  const openShadow = node.shadowRoots?.find((sr) => sr.shadowRootType === "open");
  if (openShadow) {
    const innerScope = collectScopeInfo(openShadow).byId;
    const innerHostLight = node.children ?? [];
    const innerSlotMap = buildShadowSlotOwnershipMap(openShadow, innerHostLight);
    return extractList(openShadow.children, innerScope, innerHostLight, innerSlotMap)
      .replace(/\s+/g, " ")
      .trim();
  }

  return extractList(node.children, scopeMap, options?.hostLightChildren, slotOwnershipMap)
    .replace(/\s+/g, " ")
    .trim();
}
