import { describe, expect, it } from "vitest";
import { shouldSuppressCoveredStaticText } from "../snapshot-ax-covered.js";
import {
  type AxPruneNodeLike,
  MAX_PRUNE_SUBTREE_NODES,
  MODAL_CONTEXT_MAX_BYTES,
  MODAL_CONTEXT_MAX_CHARS_PER_LINE,
  MODAL_CONTEXT_MAX_LINES,
  MODAL_ROLES,
  PRIORITY_FALLBACK_ROLES,
  STATUS_BAR_NAME_RE,
  STATUS_PRIORITY_MAX_BYTES,
  STATUS_PRIORITY_MAX_NODES,
  STATUS_PRIORITY_MAX_TEXT_LINES,
  type PruneSubtreeContext,
  capTextPreservingMasks,
  createModalContextBudget,
  isDecorativeBulletMarker,
  isDecorativeBulletSubtree,
  isFocusedFallbackNode,
  isPriorityFallbackNode,
  isStatusLandmark,
  shouldPruneRedundantTextSubtree,
} from "../snapshot-ax-prune.js";
import {
  computeLineExtraBytes,
  doubleEscapedInnerBytes,
  planFallbackEmission,
  shouldFlattenLayoutTableNode,
} from "../snapshot-fallback.js";

const BASE_CONTAINERS = new Set<string>([
  "generic",
  "none",
  "presentation",
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
  "img",
]);

function makeCtx(
  nodes: AxPruneNodeLike[],
  overrides: Partial<PruneSubtreeContext> = {},
): PruneSubtreeContext {
  const axById = new Map<string, AxPruneNodeLike>(nodes.map((n) => [n.nodeId, n]));
  return {
    axById,
    rootFrameId: "root",
    includeHidden: false,
    structuralContainerRoles: BASE_CONTAINERS,
    isSensitiveNode: () => false,
    isOverlayNode: () => false,
    getsRef: (lowerRole, name) =>
      lowerRole === "button" || lowerRole === "link" || (lowerRole === "img" && name !== ""),
    resolveText: (raw) => raw.trim(),
    ...overrides,
  };
}

describe("snapshot-ax-prune", () => {
  it("matches only pure decorative bullet ListMarkers", () => {
    for (const bullet of ["\u2022", "\u2023", "\u25E6", "\u2043", "\u2219", "\u25AA", "\u25AB", "\u25A0", "\u25CF", "\u25CB", "\u25C6", "\u00B7", "\u2022\u2022"]) {
      expect(isDecorativeBulletMarker("ListMarker", bullet)).toBe(true);
    }
    for (const keep of ["1.", "a)", "-", "+", "*", "\u2014", "i."]) {
      expect(isDecorativeBulletMarker("ListMarker", keep)).toBe(false);
    }
    expect(isDecorativeBulletMarker("StaticText", "\u2022")).toBe(false);
  });

  it("caps text safely without slicing [REDACTED] masks or surrogate pairs", () => {
    expect(capTextPreservingMasks("short", 10)).toEqual({ text: "short", truncated: false });
    expect(capTextPreservingMasks("a".repeat(160), 160)).toEqual({
      text: "a".repeat(160),
      truncated: false,
    });
    expect(capTextPreservingMasks("a".repeat(161), 160)).toEqual({
      text: `${"a".repeat(160)}\u2026`,
      truncated: true,
    });
    expect(capTextPreservingMasks("prefix [REDACTED] suffix", 12)).toEqual({
      text: "prefix \u2026",
      truncated: true,
    });
    expect(capTextPreservingMasks("[REDACTED] rest", 5)).toEqual({
      text: "\u2026",
      truncated: true,
    });
    // Surrogate pair straddling maxChars must not be split.
    expect(capTextPreservingMasks("a\u{1F600}b", 2)).toEqual({
      text: "a\u{1F600}\u2026",
      truncated: true,
    });
  });

  it("prunes redundant StaticText through ignored wrappers and decorative bullets", () => {
    const nodes: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: "Save changes" }, childIds: ["w", "m"] },
      { nodeId: "m", role: { value: "ListMarker" }, name: { value: "\u2022" } },
      { nodeId: "w", ignored: true, role: { value: "generic" }, childIds: ["t1", "t2"] },
      { nodeId: "t1", role: { value: "StaticText" }, name: { value: "Save" } },
      { nodeId: "t2", role: { value: "StaticText" }, name: { value: "changes" } },
    ];
    expect(shouldPruneRedundantTextSubtree(nodes[0]!, "button", "Save changes", false, "", makeCtx(nodes))).toBe(true);

    const tightNodes: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "link" }, name: { value: "Hello" }, childIds: ["t1", "t2"] },
      { nodeId: "t1", role: { value: "StaticText" }, name: { value: "He" } },
      { nodeId: "t2", role: { value: "StaticText" }, name: { value: "llo" } },
    ];
    expect(shouldPruneRedundantTextSubtree(tightNodes[0]!, "link", "Hello", false, "", makeCtx(tightNodes))).toBe(true);
  });

  it("refuses to prune RootWebArea, WebArea, sensitive, valued, or mismatched subtrees", () => {
    const nodes: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "RootWebArea" }, name: { value: "Doc" }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Doc" } },
    ];
    expect(shouldPruneRedundantTextSubtree(nodes[0]!, "RootWebArea", "Doc", false, "", makeCtx(nodes))).toBe(false);
    expect(shouldPruneRedundantTextSubtree(nodes[0]!, "WebArea", "Doc", false, "", makeCtx(nodes))).toBe(false);
    expect(shouldPruneRedundantTextSubtree(nodes[0]!, "button", "Doc", true, "", makeCtx(nodes))).toBe(false);
    expect(shouldPruneRedundantTextSubtree(nodes[0]!, "button", "Doc", false, "val", makeCtx(nodes))).toBe(false);
    expect(shouldPruneRedundantTextSubtree(nodes[0]!, "button", "", false, "", makeCtx(nodes))).toBe(false);
  });

  it("preserves semantic svg cells, labelled abbr, numbered markers, disabled/valued/ref/cross-frame children", () => {
    // <td aria-label="Approved"><svg/></td>
    const tdSvg: AxPruneNodeLike[] = [
      { nodeId: "td", role: { value: "cell" }, name: { value: "Approved" }, childIds: ["svg"] },
      { nodeId: "svg", role: { value: "img" }, name: { value: "Check" } },
    ];
    expect(shouldPruneRedundantTextSubtree(tdSvg[0]!, "cell", "Approved", false, "", makeCtx(tdSvg))).toBe(false);

    // <abbr title="HyperText Markup Language">HTML</abbr>
    const abbrNodes: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "cell" }, name: { value: "HTML" }, childIds: ["abbr", "t"] },
      { nodeId: "abbr", role: { value: "Abbr" }, name: { value: "HyperText Markup Language" } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "HTML" } },
    ];
    expect(shouldPruneRedundantTextSubtree(abbrNodes[0]!, "cell", "HTML", false, "", makeCtx(abbrNodes))).toBe(false);

    // Numbered marker preserved
    const numMarker: AxPruneNodeLike[] = [
      { nodeId: "li", role: { value: "listitem" }, name: { value: "Item" }, childIds: ["m", "t"] },
      { nodeId: "m", role: { value: "ListMarker" }, name: { value: "1." } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Item" } },
    ];
    expect(shouldPruneRedundantTextSubtree(numMarker[0]!, "listitem", "Item", false, "", makeCtx(numMarker))).toBe(false);

    // Different frameId
    const crossFrame: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: "Go" }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Go" }, frameId: "child-frame" },
    ];
    expect(shouldPruneRedundantTextSubtree(crossFrame[0]!, "button", "Go", false, "", makeCtx(crossFrame))).toBe(false);

    // Disabled / value / ref child
    const disabledChild: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: "Go" }, childIds: ["t"] },
      {
        nodeId: "t",
        role: { value: "StaticText" },
        name: { value: "Go" },
        properties: [{ name: "disabled", value: { value: true } }],
      },
    ];
    expect(shouldPruneRedundantTextSubtree(disabledChild[0]!, "button", "Go", false, "", makeCtx(disabledChild))).toBe(false);

    const valuedChild: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: "Go" }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Go" }, value: { value: "x" } },
    ];
    expect(shouldPruneRedundantTextSubtree(valuedChild[0]!, "button", "Go", false, "", makeCtx(valuedChild))).toBe(false);

    // Sensitive child
    const sensitiveChild: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: "Secret" }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Secret" } },
    ];
    expect(
      shouldPruneRedundantTextSubtree(
        sensitiveChild[0]!,
        "button",
        "Secret",
        false,
        "",
        makeCtx(sensitiveChild, { isSensitiveNode: (n) => n.nodeId === "t" }),
      ),
    ).toBe(false);
  });

  it("returns false on incomplete trees, cycles, and subtrees exceeding 64 descendants", () => {
    const incomplete: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: "Go" }, childIds: ["missing"] },
    ];
    expect(shouldPruneRedundantTextSubtree(incomplete[0]!, "button", "Go", false, "", makeCtx(incomplete))).toBe(false);

    const cycle: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: "Go" }, childIds: ["w"] },
      { nodeId: "w", ignored: true, role: { value: "generic" }, childIds: ["p"] },
    ];
    expect(shouldPruneRedundantTextSubtree(cycle[0]!, "button", "Go", false, "", makeCtx(cycle))).toBe(false);

    // Exactly 64 descendants (1 StaticText + 63 ignored wrappers) -> allowed
    const ok64: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: "Go" }, childIds: ["d0"] },
    ];
    for (let i = 0; i < MAX_PRUNE_SUBTREE_NODES - 1; i += 1) {
      ok64.push({ nodeId: `d${i}`, ignored: true, role: { value: "generic" }, childIds: [`d${i + 1}`] });
    }
    ok64.push({ nodeId: `d${MAX_PRUNE_SUBTREE_NODES - 1}`, role: { value: "StaticText" }, name: { value: "Go" } });
    expect(shouldPruneRedundantTextSubtree(ok64[0]!, "button", "Go", false, "", makeCtx(ok64))).toBe(true);

    // 65 descendants -> rejected
    const over64: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: "Go" }, childIds: ["d0"] },
    ];
    for (let i = 0; i < MAX_PRUNE_SUBTREE_NODES; i += 1) {
      over64.push({ nodeId: `d${i}`, ignored: true, role: { value: "generic" }, childIds: [`d${i + 1}`] });
    }
    over64.push({ nodeId: `d${MAX_PRUNE_SUBTREE_NODES}`, role: { value: "StaticText" }, name: { value: "Go" } });
    expect(shouldPruneRedundantTextSubtree(over64[0]!, "button", "Go", false, "", makeCtx(over64))).toBe(false);
  });

  it("compares complete redacted leaf text before any preview capping", () => {
    const longText = `${"x".repeat(200)} secret-val`;
    const nodes: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: `${"x".repeat(200)} [REDACTED]` }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: longText } },
    ];
    const redact = (s: string) => s.replace("secret-val", "[REDACTED]").trim();
    expect(
      shouldPruneRedundantTextSubtree(
        nodes[0]!,
        "button",
        `${"x".repeat(200)} [REDACTED]`,
        false,
        "",
        makeCtx(nodes, { resolveText: redact }),
      ),
    ).toBe(true);

    // Distinct text after 160 chars must NOT be pruned.
    const diffNodes: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "button" }, name: { value: `${"x".repeat(170)} A` }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: `${"x".repeat(170)} B` } },
    ];
    expect(
      shouldPruneRedundantTextSubtree(
        diffNodes[0]!,
        "button",
        `${"x".repeat(170)} A`,
        false,
        "",
        makeCtx(diffNodes),
      ),
    ).toBe(false);
  });

  it("identifies dialog/alertdialog/alert/status and non-document focused nodes for priority fallback", () => {
    expect(isPriorityFallbackNode({ nodeId: "1" }, "dialog")).toBe(true);
    expect(isPriorityFallbackNode({ nodeId: "2" }, "alertdialog")).toBe(true);
    expect(isPriorityFallbackNode({ nodeId: "3" }, "alert")).toBe(true);
    expect(isPriorityFallbackNode({ nodeId: "4" }, "status")).toBe(true);
    expect(
      isPriorityFallbackNode({ nodeId: "5", properties: [{ name: "focused", value: { value: true } }] }, "textbox"),
    ).toBe(true);
    expect(isPriorityFallbackNode({ nodeId: "6" }, "link")).toBe(false);

    // Document web areas must NOT trigger focused priority fallback.
    expect(
      isPriorityFallbackNode({ nodeId: "7", properties: [{ name: "focused", value: { value: true } }] }, "rootwebarea"),
    ).toBe(false);
    expect(
      isPriorityFallbackNode({ nodeId: "8", properties: [{ name: "focused", value: { value: true } }] }, "webarea"),
    ).toBe(false);
    expect(
      isFocusedFallbackNode({ nodeId: "9", properties: [{ name: "focused", value: { value: true } }] }, "rootwebarea"),
    ).toBe(false);
    expect(
      isFocusedFallbackNode({ nodeId: "10", properties: [{ name: "focused", value: { value: true } }] }, "textbox"),
    ).toBe(true);
  });

  it("keeps status out of MODAL_ROLES while remaining in PRIORITY_FALLBACK_ROLES and enforces modal context budgets", () => {
    expect(MODAL_ROLES.has("dialog")).toBe(true);
    expect(MODAL_ROLES.has("alertdialog")).toBe(true);
    expect(MODAL_ROLES.has("alert")).toBe(true);
    expect(MODAL_ROLES.has("status")).toBe(false);
    expect(PRIORITY_FALLBACK_ROLES.has("status")).toBe(true);

    expect(MODAL_CONTEXT_MAX_CHARS_PER_LINE).toBe(200);
    expect(MODAL_CONTEXT_MAX_LINES).toBe(12);
    expect(MODAL_CONTEXT_MAX_BYTES).toBe(1_200);

    expect(createModalContextBudget(10_000, 160)).toEqual({
      maxLines: 12,
      maxCharsPerLine: 160,
      maxBytes: 1_200,
    });
    expect(createModalContextBudget(10_000, 500)).toEqual({
      maxLines: 12,
      maxCharsPerLine: 200,
      maxBytes: 1_200,
    });
    expect(createModalContextBudget(100)).toEqual({
      maxLines: 12,
      maxCharsPerLine: 200,
      maxBytes: 64,
    });
    expect(createModalContextBudget(1_000)).toEqual({
      maxLines: 12,
      maxCharsPerLine: 200,
      maxBytes: 350,
    });
  });

  it("handles empty redactedToken in capTextPreservingMasks without looping", () => {
    expect(capTextPreservingMasks("abcdef", 3, "")).toEqual({
      text: "abc\u2026",
      truncated: true,
    });
  });

  it("skips only safe leaf/presentation-only decorative bullet subtrees and allows sibling pruning", () => {
    // Leaf bullet marker
    const leafMarker: AxPruneNodeLike[] = [
      { nodeId: "m", role: { value: "ListMarker" }, name: { value: "\u2022" } },
    ];
    expect(isDecorativeBulletSubtree(leafMarker[0]!, new Map(leafMarker.map((n) => [n.nodeId, n])))).toBe(true);

    // ListMarker wrapping StaticText("• ") + InlineTextBox -> safe and allows sibling StaticText pruning
    const wrappedBullet: AxPruneNodeLike[] = [
      { nodeId: "li", role: { value: "listitem" }, name: { value: "Item" }, childIds: ["m", "t"] },
      { nodeId: "m", role: { value: "ListMarker" }, name: { value: "\u2022" }, childIds: ["mt"] },
      { nodeId: "mt", role: { value: "StaticText" }, name: { value: "\u2022 " }, childIds: ["mib"] },
      { nodeId: "mib", role: { value: "InlineTextBox" }, name: { value: "\u2022 " } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Item" } },
    ];
    const wrappedMap = new Map(wrappedBullet.map((n) => [n.nodeId, n]));
    expect(isDecorativeBulletSubtree(wrappedBullet[1]!, wrappedMap)).toBe(true);
    expect(shouldPruneRedundantTextSubtree(wrappedBullet[0]!, "listitem", "Item", false, "", makeCtx(wrappedBullet))).toBe(true);

    // Non-leaf ListMarker containing an interactive button or arbitrary text -> NOT safe
    const interactiveMarker: AxPruneNodeLike[] = [
      { nodeId: "li", role: { value: "listitem" }, name: { value: "Item" }, childIds: ["m", "t"] },
      { nodeId: "m", role: { value: "ListMarker" }, name: { value: "\u2022" }, childIds: ["btn"] },
      { nodeId: "btn", role: { value: "button" }, name: { value: "Remove" } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Item" } },
    ];
    const interactiveMap = new Map(interactiveMarker.map((n) => [n.nodeId, n]));
    expect(isDecorativeBulletSubtree(interactiveMarker[1]!, interactiveMap)).toBe(false);
    expect(
      shouldPruneRedundantTextSubtree(interactiveMarker[0]!, "listitem", "Item", false, "", makeCtx(interactiveMarker)),
    ).toBe(false);

    const namedTextMarker: AxPruneNodeLike[] = [
      { nodeId: "m", role: { value: "ListMarker" }, name: { value: "\u2022" }, childIds: ["mt"] },
      { nodeId: "mt", role: { value: "StaticText" }, name: { value: "Note" } },
    ];
    expect(isDecorativeBulletSubtree(namedTextMarker[0]!, new Map(namedTextMarker.map((n) => [n.nodeId, n])))).toBe(false);
  });

  it("does not silently drop a named LayoutTableCell descendant with mismatched name", () => {
    const nodes: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "row" }, name: { value: "Status" }, childIds: ["ltc"] },
      { nodeId: "ltc", role: { value: "LayoutTableCell" }, name: { value: "Approved" }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Status" } },
    ];
    expect(shouldPruneRedundantTextSubtree(nodes[0]!, "row", "Status", false, "", makeCtx(nodes))).toBe(false);
  });

  it("does not flatten named LayoutTableCell when child is an unemitted structural container without StaticText", () => {
    const unemittedRoles = [
      "generic",
      "none",
      "presentation",
      "group",
      "list",
      "row",
      "rowgroup",
      "grid",
      "tree",
      "tablist",
      "menu",
      "menubar",
      "toolbar",
      "document",
      "LayoutTable",
      "LayoutTableRow",
      "LayoutTableCell",
    ];
    const structuralContainerRoles = new Set<string>([...unemittedRoles, "paragraph", "img"]);
    for (const role of unemittedRoles) {
      const nodes: AxPruneNodeLike[] = [
        { nodeId: "ltc", role: { value: "LayoutTableCell" }, name: { value: "Total" }, childIds: ["w"] },
        { nodeId: "w", role: { value: role }, name: { value: "Total" } },
      ];
      expect(
        shouldFlattenLayoutTableNode(
          nodes[0]!,
          "LayoutTableCell",
          "Total",
          makeCtx(nodes, { structuralContainerRoles }),
        ),
        `expected role="${role}" not to be flattened`,
      ).toBe(false);
    }

    // With StaticText reproducing the name, flattening IS allowed even inside role="group".
    const groupWithText: AxPruneNodeLike[] = [
      { nodeId: "ltc", role: { value: "LayoutTableCell" }, name: { value: "Total" }, childIds: ["g"] },
      { nodeId: "g", role: { value: "group" }, name: { value: "Total" }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Total" } },
    ];
    expect(
      shouldFlattenLayoutTableNode(
        groupWithText[0]!,
        "LayoutTableCell",
        "Total",
        makeCtx(groupWithText, { structuralContainerRoles }),
      ),
    ).toBe(true);
  });

  it("flattens named LayoutTableCell when child is an emitted named paragraph or ref/non-structural node", () => {
    const structuralContainerRoles = new Set<string>([...BASE_CONTAINERS, "group", "paragraph"]);
    const getsRef = (lowerRole: string, name: string) =>
      lowerRole === "button" ||
      lowerRole === "link" ||
      ((lowerRole === "img" || lowerRole === "paragraph") && name.trim() !== "");

    // Named paragraph is in SEMANTIC_ROLES (getsRef=true) even though it's also in structuralContainerRoles.
    const namedParagraph: AxPruneNodeLike[] = [
      { nodeId: "ltc", role: { value: "LayoutTableCell" }, name: { value: "Summary" }, childIds: ["p"] },
      { nodeId: "p", role: { value: "paragraph" }, name: { value: "Summary" } },
    ];
    expect(
      shouldFlattenLayoutTableNode(
        namedParagraph[0]!,
        "LayoutTableCell",
        "Summary",
        makeCtx(namedParagraph, { structuralContainerRoles, getsRef }),
      ),
    ).toBe(true);

    // Non-structural named child (e.g. Abbr) and interactive child (button) also reproduce the label.
    const namedAbbr: AxPruneNodeLike[] = [
      { nodeId: "ltc", role: { value: "LayoutTableCell" }, name: { value: "HTML" }, childIds: ["a"] },
      { nodeId: "a", role: { value: "Abbr" }, name: { value: "HTML" } },
    ];
    expect(
      shouldFlattenLayoutTableNode(
        namedAbbr[0]!,
        "LayoutTableCell",
        "HTML",
        makeCtx(namedAbbr, { structuralContainerRoles, getsRef }),
      ),
    ).toBe(true);

    const namedButton: AxPruneNodeLike[] = [
      { nodeId: "ltc", role: { value: "LayoutTableCell" }, name: { value: "Submit" }, childIds: ["b"] },
      { nodeId: "b", role: { value: "button" }, name: { value: "Submit" } },
    ];
    expect(
      shouldFlattenLayoutTableNode(
        namedButton[0]!,
        "LayoutTableCell",
        "Submit",
        makeCtx(namedButton, { structuralContainerRoles, getsRef }),
      ),
    ).toBe(true);
  });
});

describe("shouldSuppressCoveredStaticText", () => {
  const CARD_CONTAINERS = new Set<string>([...BASE_CONTAINERS, "paragraph", "heading"]);
  const cardGetsRef = (lowerRole: string, name: string) =>
    lowerRole === "button" ||
    lowerRole === "link" ||
    lowerRole === "heading" ||
    (lowerRole === "img" && name.trim() !== "");

  it("returns true for a card link whose name covers a ref child (heading) plus StaticText", () => {
    const nodes: AxPruneNodeLike[] = [
      {
        nodeId: "card",
        role: { value: "link" },
        name: { value: "The DNS Root Zone The root zone is the top level of DNS." },
        childIds: ["h", "p"],
      },
      { nodeId: "h", role: { value: "heading" }, name: { value: "The DNS Root Zone" }, childIds: ["ht"] },
      { nodeId: "ht", role: { value: "StaticText" }, name: { value: "The DNS Root Zone" } },
      { nodeId: "p", role: { value: "paragraph" }, name: { value: "" }, childIds: ["pt"] },
      { nodeId: "pt", role: { value: "StaticText" }, name: { value: "The root zone is the top level of DNS." } },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        nodes[0]!,
        "link",
        "The DNS Root Zone The root zone is the top level of DNS.",
        false,
        "",
        makeCtx(nodes, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(true);
  });

  it("returns false when extra uncovered text exists or concatenated text mismatches", () => {
    const extraNodes: AxPruneNodeLike[] = [
      { nodeId: "card", role: { value: "link" }, name: { value: "Title Summary" }, childIds: ["h", "t"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Summary Extra" } },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        extraNodes[0]!,
        "link",
        "Title Summary",
        false,
        "",
        makeCtx(extraNodes, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);
  });

  it("returns false for RootWebArea, WebArea, StaticText, empty name, sensitive, value, or empty children", () => {
    const nodes: AxPruneNodeLike[] = [
      { nodeId: "card", role: { value: "link" }, name: { value: "Title Body" }, childIds: ["h", "t"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Body" } },
    ];
    const ctx = makeCtx(nodes, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef });
    expect(shouldSuppressCoveredStaticText(nodes[0]!, "RootWebArea", "Title Body", false, "", ctx)).toBe(false);
    expect(shouldSuppressCoveredStaticText(nodes[0]!, "WebArea", "Title Body", false, "", ctx)).toBe(false);
    expect(shouldSuppressCoveredStaticText(nodes[0]!, "StaticText", "Title Body", false, "", ctx)).toBe(false);
    expect(shouldSuppressCoveredStaticText(nodes[0]!, "link", "", false, "", ctx)).toBe(false);
    expect(shouldSuppressCoveredStaticText(nodes[0]!, "link", "Title Body", true, "", ctx)).toBe(false);
    expect(shouldSuppressCoveredStaticText(nodes[0]!, "link", "Title Body", false, "val", ctx)).toBe(false);
    expect(
      shouldSuppressCoveredStaticText({ nodeId: "leaf", role: { value: "link" }, name: { value: "Title" } }, "link", "Title", false, "", ctx),
    ).toBe(false);
  });

  it("requires both sawRefChild and sawStaticText", () => {
    const onlyStatic: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "link" }, name: { value: "Hello" }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Hello" } },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        onlyStatic[0]!,
        "link",
        "Hello",
        false,
        "",
        makeCtx(onlyStatic, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);

    const onlyRefs: AxPruneNodeLike[] = [
      { nodeId: "p", role: { value: "link" }, name: { value: "Title More" }, childIds: ["h", "b"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
      { nodeId: "b", role: { value: "button" }, name: { value: "More" } },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        onlyRefs[0]!,
        "link",
        "Title More",
        false,
        "",
        makeCtx(onlyRefs, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);
  });

  it("returns false for sensitive, disabled, valued, cross-frame, overlay, cycle, 65-node, and named LayoutTable* descendants", () => {
    const base = (): AxPruneNodeLike[] => [
      { nodeId: "card", role: { value: "link" }, name: { value: "Title Body" }, childIds: ["h", "t"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Body" } },
    ];

    const s1 = base();
    expect(
      shouldSuppressCoveredStaticText(
        s1[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(s1, {
          structuralContainerRoles: CARD_CONTAINERS,
          getsRef: cardGetsRef,
          isSensitiveNode: (n) => n.nodeId === "t",
        }),
      ),
    ).toBe(false);

    const sOverlay = base();
    expect(
      shouldSuppressCoveredStaticText(
        sOverlay[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(sOverlay, {
          structuralContainerRoles: CARD_CONTAINERS,
          getsRef: cardGetsRef,
          isOverlayNode: (n) => n.nodeId === "t",
        }),
      ),
    ).toBe(false);

    const sDisabled = base();
    sDisabled[2]!.properties = [{ name: "disabled", value: { value: true } }];
    expect(
      shouldSuppressCoveredStaticText(
        sDisabled[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(sDisabled, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);

    const sValued = base();
    sValued[2]!.value = { value: "x" };
    expect(
      shouldSuppressCoveredStaticText(
        sValued[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(sValued, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);

    const sCrossFrame = base();
    sCrossFrame[2]!.frameId = "child-frame";
    expect(
      shouldSuppressCoveredStaticText(
        sCrossFrame[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(sCrossFrame, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);

    const sCycle: AxPruneNodeLike[] = [
      { nodeId: "card", role: { value: "link" }, name: { value: "Title Body" }, childIds: ["h", "w"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
      { nodeId: "w", ignored: true, role: { value: "generic" }, childIds: ["card"] },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        sCycle[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(sCycle, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);

    // 65 descendants -> aborted conservatively (false)
    const over64: AxPruneNodeLike[] = [
      { nodeId: "card", role: { value: "link" }, name: { value: "Title Body" }, childIds: ["h", "d0"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
    ];
    for (let i = 0; i < MAX_PRUNE_SUBTREE_NODES - 1; i += 1) {
      over64.push({ nodeId: `d${i}`, ignored: true, role: { value: "generic" }, childIds: [`d${i + 1}`] });
    }
    over64.push({ nodeId: `d${MAX_PRUNE_SUBTREE_NODES - 1}`, role: { value: "StaticText" }, name: { value: "Body" } });
    expect(
      shouldSuppressCoveredStaticText(
        over64[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(over64, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);

    // Named LayoutTable* descendant -> false
    const namedLayout: AxPruneNodeLike[] = [
      { nodeId: "card", role: { value: "link" }, name: { value: "Title Body" }, childIds: ["h", "ltc"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
      { nodeId: "ltc", role: { value: "LayoutTableCell" }, name: { value: "Body" }, childIds: ["t"] },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Body" } },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        namedLayout[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(namedLayout, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);

    // Emitted non-ref named node (e.g. Abbr) -> false
    const namedAbbr: AxPruneNodeLike[] = [
      { nodeId: "card", role: { value: "link" }, name: { value: "Title HTML" }, childIds: ["h", "a", "t"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
      { nodeId: "a", role: { value: "Abbr" }, name: { value: "HyperText Markup Language" } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "HTML" } },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        namedAbbr[0]!,
        "link",
        "Title HTML",
        false,
        "",
        makeCtx(namedAbbr, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);
  });

  it("ignores decorative bullet markers and ignored/hidden structural wrappers safely", () => {
    const nodes: AxPruneNodeLike[] = [
      { nodeId: "card", role: { value: "link" }, name: { value: "Item Body" }, childIds: ["m", "w"] },
      { nodeId: "m", role: { value: "ListMarker" }, name: { value: "\u2022" }, childIds: ["mt"] },
      { nodeId: "mt", role: { value: "StaticText" }, name: { value: "\u2022 " }, childIds: ["mib"] },
      { nodeId: "mib", role: { value: "InlineTextBox" }, name: { value: "\u2022 " } },
      { nodeId: "w", ignored: true, role: { value: "generic" }, childIds: ["h", "t"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Item" } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Body" } },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        nodes[0]!,
        "link",
        "Item Body",
        false,
        "",
        makeCtx(nodes, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(true);
  });

  it("rejects synthetic StaticText nodes that contain non-InlineTextBox descendants", () => {
    const nodes: AxPruneNodeLike[] = [
      { nodeId: "card", role: { value: "link" }, name: { value: "Title Body" }, childIds: ["h", "t"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Body" }, childIds: ["nested-h"] },
      { nodeId: "nested-h", role: { value: "heading" }, name: { value: "Nested Ref" } },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        nodes[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(nodes, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(false);

    // Valid InlineTextBox child under StaticText remains allowed.
    const validNodes: AxPruneNodeLike[] = [
      { nodeId: "card", role: { value: "link" }, name: { value: "Title Body" }, childIds: ["h", "t"] },
      { nodeId: "h", role: { value: "heading" }, name: { value: "Title" } },
      { nodeId: "t", role: { value: "StaticText" }, name: { value: "Body" }, childIds: ["ib"] },
      { nodeId: "ib", role: { value: "InlineTextBox" }, name: { value: "Body" } },
    ];
    expect(
      shouldSuppressCoveredStaticText(
        validNodes[0]!,
        "link",
        "Title Body",
        false,
        "",
        makeCtx(validNodes, { structuralContainerRoles: CARD_CONTAINERS, getsRef: cardGetsRef }),
      ),
    ).toBe(true);
  });
});

describe("doubleEscapedInnerBytes & computeLineExtraBytes", () => {
  it("matches exact MCP CallToolResult double-JSON-escaped byte delta for prose, quotes, backslashes, newlines, and Unicode", () => {
    const encoder = new TextEncoder();
    const wrapMcpBytes = (text: string): number =>
      encoder.encode(
        JSON.stringify({
          content: [{ type: "text", text: JSON.stringify({ content: text }) }],
        }),
      ).byteLength;

    const emptyMcpBytes = wrapMcpBytes("");
    const samples = [
      "Plain prose line.",
      '[@e1] link "Say \\"hi\\""',
      "a\nb",
      "Line with \\backslash\\ and \t tab and \r CR",
      "Control chars \b backspace \f formfeed \u0007 bell",
      "Emoji 🚀 and CJK 你好",
    ];

    for (const sample of samples) {
      expect(doubleEscapedInnerBytes(sample)).toBe(wrapMcpBytes(sample) - emptyMcpBytes);
    }

    const lines = [
      '[@e1] link "Alpha \\"1\\""',
      '[@e2] button "Beta\\Gamma"',
      "StaticText \"Line with\nnewline and 🚀\"",
    ];
    let runningBytes = 0;
    const joined: string[] = [];
    for (const line of lines) {
      const extra = computeLineExtraBytes(joined.length > 0, line, true, true);
      runningBytes += extra;
      joined.push(line);
      expect(runningBytes).toBe(wrapMcpBytes(joined.join("\n")) - emptyMcpBytes);
    }

    const plan = planFallbackEmission({
      currentBytes: runningBytes,
      lineCount: joined.length,
      byteLimit: 10_000,
      useJsonEscaping: true,
      doubleEscape: true,
      lastEmittedFrameId: null,
      frameId: "f1",
      frameOrigin: "https://example.com",
      headerDepth: 0,
      nodeLine: '[@e3] link "Next"',
    });
    expect(plan.headerLine).not.toBeNull();
    expect(plan.fits).toBe(true);
    const fullText = [...joined, plan.headerLine!, '[@e3] link "Next"'].join("\n");
    expect(runningBytes + plan.totalExtraBytes).toBe(wrapMcpBytes(fullText) - emptyMcpBytes);
  });
});

describe("status landmark helpers", () => {
  it("exports status priority constants and matches only status role or status-named landmarks", () => {
    expect(STATUS_PRIORITY_MAX_NODES).toBe(8);
    expect(STATUS_PRIORITY_MAX_TEXT_LINES).toBe(4);
    expect(STATUS_PRIORITY_MAX_BYTES).toBe(600);
    expect(STATUS_BAR_NAME_RE.test("Runtime status bar")).toBe(true);
    expect(STATUS_BAR_NAME_RE.test("Status strip")).toBe(true);
    expect(STATUS_BAR_NAME_RE.test("Connection status line")).toBe(true);
    expect(STATUS_BAR_NAME_RE.test("Build status panel")).toBe(true);
    expect(STATUS_BAR_NAME_RE.test("Status footer")).toBe(true);
    expect(STATUS_BAR_NAME_RE.test("Sidebar")).toBe(false);

    expect(isStatusLandmark("status", "")).toBe(true);
    expect(isStatusLandmark("region", "Runtime status bar")).toBe(true);
    expect(isStatusLandmark("toolbar", "Editor status strip")).toBe(true);
    expect(isStatusLandmark("contentinfo", "Status footer")).toBe(true);
    expect(isStatusLandmark("group", "GPU status panel")).toBe(true);
    expect(isStatusLandmark("region", "")).toBe(false);
    expect(isStatusLandmark("region", "Main content")).toBe(false);
    expect(isStatusLandmark("navigation", "Status bar")).toBe(false);
    expect(isStatusLandmark("button", "Status bar")).toBe(false);
  });
});
