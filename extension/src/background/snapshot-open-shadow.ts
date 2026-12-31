/**
 * Pure helpers for open Shadow DOM coverage accounting, strict fail-closed
 * ignored-node recovery, CDP slot reconstruction, visibility probe scripts,
 * and modal-first candidate ordering.
 *
 * Leaf module: imports ONLY `./sensitive-input.js` and `./snapshot-ax-prune.js`.
 */

import { isSensitiveInputAttrs } from "./sensitive-input.js";
import { type AxPruneNodeLike, MAX_PRUNE_SUBTREE_NODES } from "./snapshot-ax-prune.js";

export const MAX_SHADOW_BOX_PROBES = 64;
export const MAX_SHADOW_PROBE_MS = 400;

export const NON_REF_READABLE_ROLES = new Set<string>(["row", "cell", "heading"]);

export const VISIBILITY_PROBE_FUNCTION = `function() {
  if (typeof this.checkVisibility === "function") {
    try {
      if (!this.checkVisibility({ visibilityProperty: true })) {
        return false;
      }
    } catch (_err) {
      return false;
    }
  }
  var cur = this;
  var steps = 0;
  while (cur && steps < 256) {
    steps++;
    if (cur.nodeType === 1) {
      if (cur.inert === true || (typeof cur.hasAttribute === "function" && cur.hasAttribute("inert"))) {
        return false;
      }
      var ah = typeof cur.getAttribute === "function" ? cur.getAttribute("aria-hidden") : null;
      if (typeof ah === "string" && ah.trim().toLowerCase() === "true") {
        return false;
      }
    }
    if (cur.parentNode) {
      cur = cur.parentNode;
    } else if (cur.nodeType === 11 && cur.host) {
      cur = cur.host;
    } else {
      break;
    }
  }
  if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
    var modals = document.querySelectorAll("dialog:modal");
    if (modals && modals.length > 0) {
      var topModal = modals[modals.length - 1];
      var insideModal = false;
      var mCur = this;
      var mSteps = 0;
      while (mCur && mSteps < 256) {
        mSteps++;
        if (mCur === topModal) {
          insideModal = true;
          break;
        }
        if (mCur.parentNode) {
          mCur = mCur.parentNode;
        } else if (mCur.nodeType === 11 && mCur.host) {
          mCur = mCur.host;
        } else {
          break;
        }
      }
      if (!insideModal) return false;
    }
  }
  return true;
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
  depth: number;
  node: ShadowDomNodeLike;
  scopeNodesById?: ReadonlyMap<string, ShadowDomNodeLike>;
  hostLightChildren?: ReadonlyArray<ShadowDomNodeLike>;
}

export interface SessionShadowCache {
  readonly sessionId: string | null;
  readonly sessionIncarnation: number | null;
  readonly openShadowNodesByFrame: Map<string, IndexedShadowNode[]>;
  readonly boxCache: Map<number, ShadowBoxResult | null>;
  readonly visibilityCache: Map<number, boolean>;
  readonly forbiddenBackendIds: Set<number>;
  readonly axCoveredBackendIds: Set<number>;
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
    recoverableIgnoredBackendIds: new Set(),
  };
}

function parseRawAttrs(rawAttrs: readonly string[] | undefined): Record<string, string> {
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
  return String(node.role?.value ?? "").toLowerCase();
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
    !reasons.every((r) => r && r.name === "uninteresting")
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

export interface BuildCoverageSetsInput {
  readonly axNodes: ReadonlyArray<AxPruneNodeLike>;
  readonly includeHidden: boolean;
  readonly domByBackendId: ReadonlyMap<
    number,
    { inHiddenSubtree: boolean; inOverlay?: boolean; nodeName: string; attributes: Record<string, string> }
  >;
  readonly isSensitiveAxNode: (node: AxPruneNodeLike, lowerRole: string) => boolean;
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

export function isShadowProbeResultVisible(callRes: {
  result?: { type?: string; value?: unknown };
  exceptionDetails?: unknown;
} | undefined): boolean {
  if (!callRes || callRes.exceptionDetails) return false;
  if (callRes.result?.type === "undefined") return false;
  return callRes.result?.value === true;
}

export function orderShadowCandidates<T extends { inModalSubtree?: boolean }>(
  candidates: ReadonlyArray<T>,
): T[] {
  const modal: T[] = [];
  const rest: T[] = [];
  for (const item of candidates) {
    if (item.inModalSubtree) modal.push(item);
    else rest.push(item);
  }
  return modal.length > 0 ? [...modal, ...rest] : [...rest];
}

export function isCustomButtonHostWithInnerButton(node: ShadowDomNodeLike): boolean {
  const tag = (node.nodeName ?? "").toUpperCase();
  if (!tag.includes("-") || !tag.endsWith("-BUTTON")) return false;
  if (!node.shadowRoots) return false;

  const hasInnerButton = (cur: ShadowDomNodeLike, visited: Set<ShadowDomNodeLike>): boolean => {
    if (visited.has(cur)) return false;
    visited.add(cur);
    const curTag = (cur.nodeName ?? "").toUpperCase();
    const curAttrs = parseRawAttrs(cur.attributes);
    if (curTag === "BUTTON" || (curAttrs.role ?? "").trim().toLowerCase() === "button") {
      return true;
    }
    if (cur.children) {
      for (const child of cur.children) {
        if (hasInnerButton(child, visited)) return true;
      }
    }
    if (cur.shadowRoots) {
      for (const sr of cur.shadowRoots) {
        if (sr.shadowRootType !== "open" || !sr.children) continue;
        for (const child of sr.children) {
          if (hasInnerButton(child, visited)) return true;
        }
      }
    }
    return false;
  };

  const visited = new Set<ShadowDomNodeLike>();
  for (const sr of node.shadowRoots) {
    if (sr.shadowRootType !== "open" || !sr.children) continue;
    for (const child of sr.children) {
      if (hasInnerButton(child, visited)) return true;
    }
  }
  return false;
}

export function shouldEmitNonRefShadowRole(role: string, inModalSubtree: boolean): boolean {
  const lower = role.toLowerCase();
  if (lower === "row" || lower === "cell") return true;
  if (inModalSubtree && lower === "heading") return true;
  return false;
}

function collectScopeNodesById(root: ShadowDomNodeLike): Map<string, ShadowDomNodeLike> {
  const byId = new Map<string, ShadowDomNodeLike>();
  const walk = (node: ShadowDomNodeLike): void => {
    const attrs = parseRawAttrs(node.attributes);
    const id = attrs.id?.trim();
    if (id && !byId.has(id)) {
      byId.set(id, node);
    }
    if (node.children) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };
  walk(root);
  return byId;
}

export function buildShadowScopeNodesMap(shadowRoot: ShadowDomNodeLike): Map<string, ShadowDomNodeLike> {
  return collectScopeNodesById(shadowRoot);
}

/**
 * Reconstructs accessible text from a CDP `CdpDomNode` with explicit slot
 * assignment (named/default slots, text nodes, fallback only when zero
 * assigned, nested/duplicate slot names without duplication, skipping
 * unassigned light-DOM children), cycle-safe tree-scoped `aria-labelledby`,
 * and overlay/sensitive exclusion.
 */
export function extractCdpNodeText(
  node: ShadowDomNodeLike,
  options?: {
    scopeNodesById?: ReadonlyMap<string, ShadowDomNodeLike>;
    hostLightChildren?: ReadonlyArray<ShadowDomNodeLike>;
    visitedLabelIds?: Set<string>;
    visitedNodes?: Set<ShadowDomNodeLike>;
    consumedSlotNodes?: Set<ShadowDomNodeLike>;
  },
): string {
  const visitedNodes = options?.visitedNodes ?? new Set<ShadowDomNodeLike>();
  const visitedLabelIds = options?.visitedLabelIds ?? new Set<string>();
  const consumedSlotNodes = options?.consumedSlotNodes ?? new Set<ShadowDomNodeLike>();
  if (visitedNodes.has(node)) return "";
  visitedNodes.add(node);

  if (node.nodeType === 3 && typeof node.nodeValue === "string") {
    return node.nodeValue;
  }

  const attrs = parseRawAttrs(node.attributes);
  const tag = (node.nodeName ?? "").toUpperCase();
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
          hostLightChildren: options?.hostLightChildren,
          visitedLabelIds,
          visitedNodes,
          consumedSlotNodes,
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
    listConsumed: Set<ShadowDomNodeLike>,
  ): string => {
    if (!items || items.length === 0) return "";
    let out = "";
    for (const child of items) {
      const piece = extractCdpNodeText(child, {
        scopeNodesById: listScopeMap,
        hostLightChildren: listHostLight,
        visitedLabelIds,
        visitedNodes,
        consumedSlotNodes: listConsumed,
      });
      if (piece) {
        out += out.length > 0 && !/\s$/.test(out) && !/^\s/.test(piece) ? ` ${piece}` : piece;
      }
    }
    return out;
  };

  if (tag === "SLOT") {
    const slotName = (attrs.name ?? "").trim();
    const assigned: ShadowDomNodeLike[] = [];
    const lightPool = options?.hostLightChildren ?? [];
    for (const lightChild of lightPool) {
      if (consumedSlotNodes.has(lightChild)) continue;
      const lAttrs = parseRawAttrs(lightChild.attributes);
      const targetSlot = (lAttrs.slot ?? "").trim();
      if (targetSlot === slotName) {
        consumedSlotNodes.add(lightChild);
        assigned.push(lightChild);
      }
    }
    if (assigned.length > 0) {
      return extractList(assigned, scopeMap, options?.hostLightChildren, consumedSlotNodes)
        .replace(/\s+/g, " ")
        .trim();
    }
    return extractList(node.children, scopeMap, options?.hostLightChildren, consumedSlotNodes)
      .replace(/\s+/g, " ")
      .trim();
  }

  const openShadow = node.shadowRoots?.find((sr) => sr.shadowRootType === "open");
  if (openShadow) {
    const innerScope = collectScopeNodesById(openShadow);
    const innerConsumed = new Set<ShadowDomNodeLike>();
    return extractList(openShadow.children, innerScope, node.children ?? [], innerConsumed)
      .replace(/\s+/g, " ")
      .trim();
  }

  return extractList(node.children, scopeMap, options?.hostLightChildren, consumedSlotNodes)
    .replace(/\s+/g, " ")
    .trim();
}
