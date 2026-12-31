import { utf8ByteLength } from "./provenance.js";
import {
  type AxPruneNodeLike,
  LAYOUT_TABLE_ROLES,
  MAX_PRUNE_SUBTREE_NODES,
  PRIORITY_FALLBACK_ROLES,
  type PruneSubtreeContext,
  isDecorativeBulletSubtree,
  isFocusedFallbackNode,
} from "./snapshot-ax-prune.js";

function normalizeWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function readAxStr(value: { value?: unknown } | undefined): string {
  return String(value?.value ?? "");
}

function isHiddenAxNode(node: AxPruneNodeLike): boolean {
  return Boolean(
    node.properties?.some((p) => p.name === "hidden" && String(p.value?.value) === "true"),
  );
}

function collectLayoutDescendantText(
  node: AxPruneNodeLike,
  inheritedFrameId: string,
  ctx: PruneSubtreeContext,
  state: { visited: Set<string>; texts: string[] },
): boolean {
  for (const cid of node.childIds ?? []) {
    const child = ctx.axById.get(cid);
    if (!child || state.visited.has(cid) || state.visited.size > MAX_PRUNE_SUBTREE_NODES) {
      return false;
    }
    state.visited.add(cid);
    const frameId = child.frameId || inheritedFrameId;
    if (frameId !== ctx.rootFrameId) return false;
    const childRole = readAxStr(child.role);
    if (childRole === "InlineTextBox") continue;
    if (ctx.isOverlayNode(child) || ctx.isSensitiveNode(child, childRole.toLowerCase())) {
      return false;
    }
    const skipped = Boolean(child.ignored) || (isHiddenAxNode(child) && !ctx.includeHidden);
    if (!skipped && isDecorativeBulletSubtree(child, ctx.axById)) continue;
    const childName = skipped ? "" : ctx.resolveText(readAxStr(child.name));
    if (!skipped && childRole === "StaticText") {
      if (childName) state.texts.push(childName);
      continue;
    }
    const beforeLen = state.texts.length;
    if (!collectLayoutDescendantText(child, frameId, ctx, state)) return false;
    if (
      !skipped &&
      state.texts.length === beforeLen &&
      childName &&
      !LAYOUT_TABLE_ROLES.has(childRole) &&
      (ctx.getsRef(childRole.toLowerCase(), childName) ||
        !ctx.structuralContainerRoles.has(childRole))
    ) {
      state.texts.push(childName);
    }
  }
  return true;
}

/**
 * Returns true when a `LayoutTable*` node can be flattened safely because its
 * accessible name is empty or fully reproduced by emitted descendants' text.
 */
export function shouldFlattenLayoutTableNode(
  node: AxPruneNodeLike,
  role: string,
  emittedName: string,
  ctx: PruneSubtreeContext,
): boolean {
  if (!LAYOUT_TABLE_ROLES.has(role)) return false;
  const normParent = normalizeWs(emittedName);
  if (!normParent) return true;
  if (!node.childIds?.length) return false;
  const state = { visited: new Set<string>([node.nodeId]), texts: [] as string[] };
  if (!collectLayoutDescendantText(node, ctx.rootFrameId, ctx, state)) return false;
  return (
    normalizeWs(state.texts.join(" ")) === normParent ||
    normalizeWs(state.texts.join("")) === normParent
  );
}

/**
 * Separates modal subtree priority (`dialog`/`alertdialog`/`alert`/`status`)
 * from non-modal `focused` priority (which prioritizes only the focused node
 * itself, never its descendants, and ignores `focused` on document web areas).
 */
export function classifyFallbackPriority(
  node: AxPruneNodeLike,
  lowerRole: string,
  eligibleSelf: boolean,
  inPrioritySubtree: boolean,
): { shouldConsider: boolean; propagateToChildren: boolean } {
  const isModal = eligibleSelf && PRIORITY_FALLBACK_ROLES.has(lowerRole);
  const isFocusedSelf = eligibleSelf && isFocusedFallbackNode(node, lowerRole);
  const propagateToChildren = inPrioritySubtree || isModal;
  return {
    shouldConsider: propagateToChildren || isFocusedSelf,
    propagateToChildren,
  };
}

/**
 * Exact UTF-8 byte length occupied by `text` inside the inner JSON string
 * after a second `JSON.stringify` pass (matching the MCP `CallToolResult`
 * text-block wrapper).
 */
export function doubleEscapedInnerBytes(text: string): number {
  const inner = JSON.stringify(text).slice(1, -1);
  return Math.max(0, utf8ByteLength(JSON.stringify(inner)) - 2);
}

export function computeLineExtraBytes(
  hasExistingLines: boolean,
  text: string,
  useJsonEscaping: boolean,
  doubleEscape = false,
): number {
  if (!useJsonEscaping) {
    return (hasExistingLines ? 1 : 0) + utf8ByteLength(text);
  }
  if (doubleEscape) {
    return (hasExistingLines ? 3 : 0) + doubleEscapedInnerBytes(text);
  }
  const escapedLineBytes = Math.max(0, utf8ByteLength(JSON.stringify(text)) - 2);
  return (hasExistingLines ? 2 : 0) + escapedLineBytes;
}

export interface FallbackEmissionPlan {
  readonly fits: boolean;
  readonly headerLine: string | null;
  readonly totalExtraBytes: number;
}

/**
 * Computes combined byte cost of any needed `# frame ...` header plus the
 * candidate node line so empty trailing frame headers are never emitted.
 */
export function planFallbackEmission(input: {
  currentBytes: number;
  lineCount: number;
  byteLimit: number;
  useJsonEscaping: boolean;
  doubleEscape?: boolean;
  lastEmittedFrameId: string | null;
  frameId: string;
  frameOrigin: string;
  headerDepth: number;
  nodeLine: string;
}): FallbackEmissionPlan {
  const headerLine =
    input.lastEmittedFrameId !== input.frameId
      ? `${"  ".repeat(input.headerDepth)}# frame ${JSON.stringify(input.frameId)} origin=${input.frameOrigin}`
      : null;
  let totalExtraBytes = 0;
  let lineCount = input.lineCount;
  if (headerLine !== null) {
    totalExtraBytes += computeLineExtraBytes(
      lineCount > 0,
      headerLine,
      input.useJsonEscaping,
      input.doubleEscape === true,
    );
    lineCount += 1;
  }
  totalExtraBytes += computeLineExtraBytes(
    lineCount > 0,
    input.nodeLine,
    input.useJsonEscaping,
    input.doubleEscape === true,
  );
  return {
    fits: input.currentBytes + totalExtraBytes <= input.byteLimit,
    headerLine,
    totalExtraBytes,
  };
}
