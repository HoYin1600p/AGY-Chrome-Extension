import {
  type AxPruneNodeLike,
  LAYOUT_TABLE_ROLES,
  MAX_PRUNE_SUBTREE_NODES,
  type PruneSubtreeContext,
  isDecorativeBulletSubtree,
} from "./snapshot-ax-prune.js";

function normalizeWs(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function readAxStr(value: { value?: unknown } | undefined): string {
  return String(value?.value ?? "");
}

function isAxPropTruthy(node: AxPruneNodeLike, propName: string): boolean {
  return Boolean(
    node.properties?.some((p) => p.name === propName && String(p.value?.value) === "true"),
  );
}

function onlyInlineTextBoxDescendants(
  node: AxPruneNodeLike,
  inheritedFrameId: string,
  ctx: PruneSubtreeContext,
  state: { visited: Set<string> },
): boolean {
  for (const cid of node.childIds ?? []) {
    const child = ctx.axById.get(cid);
    if (!child || state.visited.has(cid) || state.visited.size > MAX_PRUNE_SUBTREE_NODES) {
      return false;
    }
    state.visited.add(cid);

    const frameId = child.frameId || inheritedFrameId;
    if (frameId !== ctx.rootFrameId) return false;
    if (readAxStr(child.role) !== "InlineTextBox") return false;
    if (!onlyInlineTextBoxDescendants(child, frameId, ctx, state)) return false;
  }
  return true;
}

function inspectCoveredDescendants(
  node: AxPruneNodeLike,
  inheritedFrameId: string,
  ctx: PruneSubtreeContext,
  state: {
    visited: Set<string>;
    texts: string[];
    sawStaticText: boolean;
    sawRefChild: boolean;
  },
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

    const lowerRole = childRole.toLowerCase();
    if (ctx.isOverlayNode(child) || ctx.isSensitiveNode(child, lowerRole)) return false;
    if (isAxPropTruthy(child, "disabled") || Boolean(readAxStr(child.value).trim())) return false;

    const skipped = Boolean(child.ignored) || (isAxPropTruthy(child, "hidden") && !ctx.includeHidden);
    if (skipped) {
      if (!inspectCoveredDescendants(child, frameId, ctx, state)) return false;
      continue;
    }

    if (isDecorativeBulletSubtree(child, ctx.axById)) continue;

    const childName = ctx.resolveText(readAxStr(child.name));
    if (childRole === "StaticText") {
      if (childName) state.texts.push(childName);
      state.sawStaticText = true;
      if (!onlyInlineTextBoxDescendants(child, frameId, ctx, state)) return false;
      continue;
    }

    if (ctx.getsRef(lowerRole, childName)) {
      if (childName) state.texts.push(childName);
      state.sawRefChild = true;
      // Do not descend into a ref child's own subtree; it handles its own pruning.
      continue;
    }

    if (ctx.structuralContainerRoles.has(childRole) || childName === "") {
      // Conservative leaf check: do not descend through named LayoutTable* wrappers.
      if (LAYOUT_TABLE_ROLES.has(childRole) && childName !== "") return false;
      if (!inspectCoveredDescendants(child, frameId, ctx, state)) return false;
      continue;
    }

    // Any other emitted non-ref named node prevents ancestor-covered StaticText suppression.
    return false;
  }
  return true;
}

/**
 * Returns true when an emitted parent node's accessible name losslessly covers
 * every visible descendant (`StaticText` plus ref-bearing children), allowing
 * redundant non-ref `StaticText` descendants to be suppressed while keeping
 * ref-bearing children emitted (e.g. a card link containing a heading + summary).
 */
export function shouldSuppressCoveredStaticText(
  node: AxPruneNodeLike,
  role: string,
  emittedName: string,
  isSensitiveNode: boolean,
  rawValueText: string,
  ctx: PruneSubtreeContext,
): boolean {
  if (
    role === "RootWebArea" ||
    role === "WebArea" ||
    role === "StaticText" ||
    emittedName === "" ||
    isSensitiveNode ||
    rawValueText ||
    (node.childIds?.length ?? 0) === 0
  ) {
    return false;
  }
  const normParent = normalizeWs(emittedName);
  if (!normParent) return false;

  const state = {
    visited: new Set<string>([node.nodeId]),
    texts: [] as string[],
    sawStaticText: false,
    sawRefChild: false,
  };
  if (!inspectCoveredDescendants(node, ctx.rootFrameId, ctx, state)) {
    return false;
  }
  return (
    state.sawStaticText &&
    state.sawRefChild &&
    (normalizeWs(state.texts.join(" ")) === normParent ||
      normalizeWs(state.texts.join("")) === normParent)
  );
}
