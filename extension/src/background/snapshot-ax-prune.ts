export const MAX_PRUNE_SUBTREE_NODES = 64;

export const DECORATIVE_BULLET_MARKER_RE =
  /^(?:[\u2022\u2023\u25E6\u2043\u2219\u25AA\u25AB\u25A0\u25CF\u25CB\u25C6\u00B7]+)$/u;

export const PRIORITY_FALLBACK_ROLES = new Set<string>([
  "dialog",
  "alertdialog",
  "alert",
  "status",
]);

export const MODAL_ROLES = new Set<string>([
  "dialog",
  "alertdialog",
  "alert",
]);

export const STATUS_BAR_NAME_RE = /\bstatus\s*(?:bar|strip|line|panel|footer)\b/i;
export const STATUS_PRIORITY_MAX_NODES = 8;
export const STATUS_PRIORITY_MAX_TEXT_LINES = 4;
export const STATUS_PRIORITY_MAX_BYTES = 600;

export const NAMED_STATUS_LANDMARK_ROLES = new Set<string>([
  "region",
  "toolbar",
  "contentinfo",
  "group",
]);

export function isStatusLandmark(lowerRole: string, accessibleName: string): boolean {
  if (lowerRole === "status") return true;
  return NAMED_STATUS_LANDMARK_ROLES.has(lowerRole) && STATUS_BAR_NAME_RE.test(accessibleName);
}

export const MODAL_CONTEXT_MAX_CHARS_PER_LINE = 200;
export const MODAL_CONTEXT_MAX_LINES = 12;
export const MODAL_CONTEXT_MAX_BYTES = 1_200;

export interface ModalContextBudget {
  readonly maxLines: number;
  readonly maxCharsPerLine: number;
  readonly maxBytes: number;
}

export function createModalContextBudget(
  byteLimit: number,
  maxStaticTextChars?: number | null,
): ModalContextBudget {
  return {
    maxLines: MODAL_CONTEXT_MAX_LINES,
    maxCharsPerLine: Math.min(
      typeof maxStaticTextChars === "number" && Number.isFinite(maxStaticTextChars) && maxStaticTextChars > 0
        ? Math.floor(maxStaticTextChars)
        : MODAL_CONTEXT_MAX_CHARS_PER_LINE,
      MODAL_CONTEXT_MAX_CHARS_PER_LINE,
    ),
    maxBytes: Math.min(MODAL_CONTEXT_MAX_BYTES, Math.max(64, Math.floor(byteLimit * 0.35))),
  };
}

export const LAYOUT_TABLE_ROLES = new Set<string>([
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
]);

export interface AxPruneNodeLike {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  ignoredReasons?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface PruneSubtreeContext {
  axById: ReadonlyMap<string, AxPruneNodeLike>;
  rootFrameId: string;
  includeHidden: boolean;
  structuralContainerRoles: ReadonlySet<string>;
  isSensitiveNode: (node: AxPruneNodeLike, lowerRole: string) => boolean;
  isOverlayNode: (node: AxPruneNodeLike) => boolean;
  getsRef: (lowerRole: string, name: string) => boolean;
  resolveText: (raw: string) => string;
}

function normalizeWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function readAxStr(value: { value?: unknown } | undefined): string {
  const raw = value?.value;
  return typeof raw === "string"
    ? raw
    : typeof raw === "number" || typeof raw === "boolean"
      ? String(raw)
      : "";
}

function isAxPropTruthy(node: AxPruneNodeLike, propName: string): boolean {
  return Boolean(
    node.properties?.some((p) => p.name === propName && String(p.value?.value) === "true"),
  );
}

export function isDecorativeBulletMarker(role: string, name: string): boolean {
  return role === "ListMarker" && DECORATIVE_BULLET_MARKER_RE.test(name.trim());
}

export function isFocusedFallbackNode(node: AxPruneNodeLike, lowerRole: string): boolean {
  if (lowerRole === "rootwebarea" || lowerRole === "webarea") return false;
  return isAxPropTruthy(node, "focused");
}

export function isPriorityFallbackNode(node: AxPruneNodeLike, lowerRole: string): boolean {
  return PRIORITY_FALLBACK_ROLES.has(lowerRole) || isFocusedFallbackNode(node, lowerRole);
}

function isSafeDecorativeMarkerDescendant(
  node: AxPruneNodeLike,
  axById: ReadonlyMap<string, AxPruneNodeLike>,
  inheritedFrameId: string | undefined,
  visited: Set<string>,
): boolean {
  for (const cid of node.childIds ?? []) {
    const child = axById.get(cid);
    if (!child || visited.has(cid) || visited.size > MAX_PRUNE_SUBTREE_NODES) return false;
    visited.add(cid);
    const frameId = child.frameId || inheritedFrameId;
    if (inheritedFrameId && frameId && frameId !== inheritedFrameId) return false;
    const childRole = readAxStr(child.role);
    if (childRole === "InlineTextBox") continue;
    const childName = readAxStr(child.name).trim();
    const isIgnored = Boolean(child.ignored);
    const isNone = childRole === "None" || childRole === "none";
    const isBulletStatic =
      childRole === "StaticText" &&
      (childName === "" || DECORATIVE_BULLET_MARKER_RE.test(childName));
    if (!isIgnored && !isNone && !isBulletStatic) return false;
    if (isAxPropTruthy(child, "disabled") || Boolean(readAxStr(child.value).trim())) return false;
    if (!isIgnored && childRole !== "StaticText" && childName !== "" && !DECORATIVE_BULLET_MARKER_RE.test(childName)) {
      return false;
    }
    if (!isSafeDecorativeMarkerDescendant(child, axById, frameId, visited)) return false;
  }
  return true;
}

export function isDecorativeBulletSubtree(
  axNode: AxPruneNodeLike,
  axById: ReadonlyMap<string, AxPruneNodeLike>,
): boolean {
  if (!isDecorativeBulletMarker(readAxStr(axNode.role), readAxStr(axNode.name))) return false;
  if (isAxPropTruthy(axNode, "disabled") || Boolean(readAxStr(axNode.value).trim())) return false;
  const visited = new Set<string>([axNode.nodeId]);
  return isSafeDecorativeMarkerDescendant(axNode, axById, axNode.frameId, visited);
}

export function capTextPreservingMasks(
  input: string,
  maxChars: number,
  redactedToken = "[REDACTED]",
): { text: string; truncated: boolean } {
  if (!input) return { text: "", truncated: false };
  let cut = 0;
  for (let count = 0; cut < input.length && count < maxChars; count += 1) {
    cut += input.codePointAt(cut)! > 0xffff ? 2 : 1;
  }
  if (cut >= input.length) return { text: input, truncated: false };
  if (redactedToken.length > 0) {
    let maskIdx = input.indexOf(redactedToken);
    while (maskIdx !== -1 && maskIdx < cut) {
      const maskEnd = maskIdx + redactedToken.length;
      if (cut < maskEnd) {
        cut = maskIdx;
        break;
      }
      maskIdx = input.indexOf(redactedToken, maskEnd);
    }
  }
  return { text: `${input.slice(0, cut)}…`, truncated: true };
}

function checkVisibleDescendant(
  child: AxPruneNodeLike,
  childRole: string,
  lowerRole: string,
  normParent: string,
  ctx: PruneSubtreeContext,
  staticTexts: string[],
): boolean {
  const childName = ctx.resolveText(readAxStr(child.name));
  const blocked =
    Boolean(readAxStr(child.value).trim()) ||
    isAxPropTruthy(child, "disabled") ||
    ctx.getsRef(lowerRole, childName);
  if (blocked) return false;
  if (childRole === "StaticText") {
    if (childName) staticTexts.push(childName);
    return true;
  }
  if (
    ctx.structuralContainerRoles.has(childRole) &&
    (!LAYOUT_TABLE_ROLES.has(childRole) || !childName || normalizeWs(childName) === normParent)
  ) {
    return true;
  }
  return !childName || normalizeWs(childName) === normParent;
}

function inspectPruneSubtree(
  node: AxPruneNodeLike,
  inheritedFrameId: string,
  normParent: string,
  ctx: PruneSubtreeContext,
  state: { visited: Set<string>; staticTexts: string[] },
): boolean {
  for (const cid of node.childIds ?? []) {
    const child = ctx.axById.get(cid);
    if (!child || state.visited.has(cid) || state.visited.size > MAX_PRUNE_SUBTREE_NODES) return false;
    state.visited.add(cid);

    const frameId = child.frameId || inheritedFrameId;
    if (frameId !== ctx.rootFrameId) return false;

    const childRole = readAxStr(child.role);
    if (childRole === "InlineTextBox") continue;

    const lowerRole = childRole.toLowerCase();
    if (ctx.isOverlayNode(child) || ctx.isSensitiveNode(child, lowerRole)) return false;

    const skipped = Boolean(child.ignored) || (isAxPropTruthy(child, "hidden") && !ctx.includeHidden);
    if (!skipped && isDecorativeBulletSubtree(child, ctx.axById)) {
      continue;
    }
    const ok =
      skipped || checkVisibleDescendant(child, childRole, lowerRole, normParent, ctx, state.staticTexts);
    if (!ok || !inspectPruneSubtree(child, frameId, normParent, ctx, state)) return false;
  }
  return true;
}

export function shouldPruneRedundantTextSubtree(
  node: AxPruneNodeLike,
  role: string,
  emittedName: string,
  isSensitiveNode: boolean,
  rawValueText: string,
  ctx: PruneSubtreeContext,
): boolean {
  if (role === "RootWebArea" || role === "WebArea" || !emittedName || isSensitiveNode || rawValueText) {
    return false;
  }
  const normParent = normalizeWs(emittedName);
  if (!normParent || !node.childIds?.length) return false;

  const state = { visited: new Set<string>([node.nodeId]), staticTexts: [] as string[] };
  if (!inspectPruneSubtree(node, ctx.rootFrameId, normParent, ctx, state)) {
    return false;
  }
  return (
    normalizeWs(state.staticTexts.join(" ")) === normParent ||
    normalizeWs(state.staticTexts.join("")) === normParent
  );
}
