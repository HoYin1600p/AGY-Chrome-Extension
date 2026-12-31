import { describe, expect, it } from "vitest";
import type { AxPruneNodeLike } from "../snapshot-ax-prune.js";
import {
  MAX_SHADOW_BOX_PROBES,
  MAX_SHADOW_PROBE_MS,
  VISIBILITY_PROBE_FUNCTION,
  buildShadowCoverageSets,
  buildShadowScopeNodesMap,
  canRecoverShadowBackendId,
  createSessionShadowCache,
  extractCdpNodeText,
  isCustomButtonHostWithInnerButton,
  isShadowProbeResultVisible,
  orderShadowCandidates,
  shouldEmitNonRefShadowRole,
  shouldMarkSkippedAxBackendId,
} from "../snapshot-open-shadow.js";

describe("snapshot-open-shadow", () => {
  it("exports probe limits and parses visibility probe results strictly fail-closed", () => {
    expect(MAX_SHADOW_BOX_PROBES).toBe(64);
    expect(MAX_SHADOW_PROBE_MS).toBe(400);
    expect(VISIBILITY_PROBE_FUNCTION).toContain("checkVisibility");
    expect(VISIBILITY_PROBE_FUNCTION).toContain("dialog:modal");
    expect(VISIBILITY_PROBE_FUNCTION).toContain("inert");
    expect(VISIBILITY_PROBE_FUNCTION).toContain("aria-hidden");

    expect(isShadowProbeResultVisible({ result: { type: "boolean", value: true } })).toBe(true);
    expect(isShadowProbeResultVisible({ result: { type: "boolean", value: false } })).toBe(false);
    expect(isShadowProbeResultVisible({ result: { type: "undefined" } })).toBe(false);
    expect(isShadowProbeResultVisible({ result: { type: "string", value: "true" } })).toBe(false);
    expect(isShadowProbeResultVisible({ result: { value: true }, exceptionDetails: {} })).toBe(false);
    expect(isShadowProbeResultVisible(undefined)).toBe(false);
  });

  it("enforces strict fail-closed allow-list in shouldMarkSkippedAxBackendId", () => {
    const uninterestingNode: AxPruneNodeLike = {
      nodeId: "u1",
      ignored: true,
      role: { value: "generic" },
      ignoredReasons: [{ name: "uninteresting" }],
    };
    const axById = new Map<string, AxPruneNodeLike>([["u1", uninterestingNode]]);

    // All 5 conditions satisfied -> false (safe to recover).
    expect(
      shouldMarkSkippedAxBackendId(uninterestingNode, {
        axById,
        includeHidden: false,
        inHiddenDomSubtree: false,
        isSensitiveNode: false,
      }),
    ).toBe(false);

    // Non-ignored -> blocked.
    expect(
      shouldMarkSkippedAxBackendId(
        { ...uninterestingNode, ignored: false },
        { axById, includeHidden: false, inHiddenDomSubtree: false, isSensitiveNode: false },
      ),
    ).toBe(true);

    // Missing / empty / non-uninteresting ignoredReasons -> blocked.
    for (const badReasons of [
      undefined,
      [],
      [{ name: "ariaHidden" }],
      [{ name: "uninteresting" }, { name: "notRendered" }],
    ]) {
      expect(
        shouldMarkSkippedAxBackendId(
          { ...uninterestingNode, ignoredReasons: badReasons },
          { axById, includeHidden: false, inHiddenDomSubtree: false, isSensitiveNode: false },
        ),
      ).toBe(true);
    }

    // role=none / presentation in AX or DOM -> blocked.
    expect(
      shouldMarkSkippedAxBackendId(
        { ...uninterestingNode, role: { value: "presentation" } },
        { axById, includeHidden: false, inHiddenDomSubtree: false, isSensitiveNode: false },
      ),
    ).toBe(true);
    expect(
      shouldMarkSkippedAxBackendId(uninterestingNode, {
        axById,
        includeHidden: false,
        inHiddenDomSubtree: false,
        isSensitiveNode: false,
        domRole: "none",
      }),
    ).toBe(true);

    // Hidden / sensitive -> blocked.
    expect(
      shouldMarkSkippedAxBackendId(uninterestingNode, {
        axById,
        includeHidden: false,
        inHiddenDomSubtree: true,
        isSensitiveNode: false,
      }),
    ).toBe(true);
    expect(
      shouldMarkSkippedAxBackendId(uninterestingNode, {
        axById,
        includeHidden: false,
        inHiddenDomSubtree: false,
        isSensitiveNode: true,
      }),
    ).toBe(true);

    // Non-ignored descendant -> blocked; missing child -> blocked; cycle -> blocked.
    const parentWithActiveChild: AxPruneNodeLike = {
      ...uninterestingNode,
      nodeId: "p",
      childIds: ["active"],
    };
    const activeChild: AxPruneNodeLike = {
      nodeId: "active",
      ignored: false,
      role: { value: "button" },
    };
    expect(
      shouldMarkSkippedAxBackendId(parentWithActiveChild, {
        axById: new Map([
          ["p", parentWithActiveChild],
          ["active", activeChild],
        ]),
        includeHidden: false,
        inHiddenDomSubtree: false,
        isSensitiveNode: false,
      }),
    ).toBe(true);
    expect(
      shouldMarkSkippedAxBackendId(
        { ...uninterestingNode, nodeId: "p", childIds: ["missing"] },
        {
          axById: new Map([["p", { ...uninterestingNode, nodeId: "p", childIds: ["missing"] }]]),
          includeHidden: false,
          inHiddenDomSubtree: false,
          isSensitiveNode: false,
        },
      ),
    ).toBe(true);
  });

  it("applies 4-step precedence across sessionForbidden, sessionAxCovered, attempt sets, and recoverable", () => {
    const cache = createSessionShadowCache(null, null);
    const axNodes: AxPruneNodeLike[] = [
      {
        nodeId: "covered",
        ignored: false,
        role: { value: "StaticText" },
        backendDOMNodeId: 100,
      },
      {
        nodeId: "recover",
        ignored: true,
        role: { value: "generic" },
        backendDOMNodeId: 200,
        ignoredReasons: [{ name: "uninteresting" }],
      },
      {
        nodeId: "blocked",
        ignored: true,
        role: { value: "generic" },
        backendDOMNodeId: 300,
        ignoredReasons: [{ name: "ariaHidden" }],
      },
      {
        nodeId: "sensitive",
        ignored: false,
        role: { value: "textbox" },
        backendDOMNodeId: 400,
      },
    ];
    buildShadowCoverageSets(cache, {
      axNodes,
      includeHidden: false,
      domByBackendId: new Map(),
      isSensitiveAxNode: (n) => n.nodeId === "sensitive",
    });

    expect(cache.axCoveredBackendIds.has(100)).toBe(true);
    expect(cache.recoverableIgnoredBackendIds.has(200)).toBe(true);
    expect(cache.forbiddenBackendIds.has(300)).toBe(true);
    expect(cache.forbiddenBackendIds.has(400)).toBe(true);

    expect(canRecoverShadowBackendId(100, cache, new Set(), new Set())).toBe(false);
    expect(canRecoverShadowBackendId(200, cache, new Set(), new Set())).toBe(true);
    expect(canRecoverShadowBackendId(200, cache, new Set([200]), new Set())).toBe(false);
    expect(canRecoverShadowBackendId(200, cache, new Set(), new Set([200]))).toBe(false);
    expect(canRecoverShadowBackendId(300, cache, new Set(), new Set())).toBe(false);
    expect(canRecoverShadowBackendId(400, cache, new Set(), new Set())).toBe(false);
    expect(canRecoverShadowBackendId(999, cache, new Set(), new Set())).toBe(true);
  });

  it("reconstructs CDP slot text without duplicating duplicate slot names and respects cycle-safe aria-labelledby", () => {
    const shadowRoot = {
      nodeId: 10,
      nodeType: 11,
      shadowRootType: "open",
      children: [
        { nodeId: 11, nodeType: 1, nodeName: "SLOT", attributes: ["name", "head"], children: [{ nodeId: 12, nodeType: 3, nodeValue: "Default Head" }] },
        { nodeId: 13, nodeType: 1, nodeName: "SLOT", attributes: ["name", "head"], children: [] },
        { nodeId: 14, nodeType: 1, nodeName: "SLOT", children: [{ nodeId: 15, nodeType: 3, nodeValue: "Fallback Body" }] },
      ],
    };
    const host = {
      nodeId: 1,
      nodeType: 1,
      nodeName: "MY-CARD",
      children: [
        { nodeId: 2, nodeType: 1, nodeName: "SPAN", attributes: ["slot", "head"], children: [{ nodeId: 3, nodeType: 3, nodeValue: "Assigned Head" }] },
        { nodeId: 4, nodeType: 1, nodeName: "SPAN", attributes: ["slot", "orphan"], children: [{ nodeId: 5, nodeType: 3, nodeValue: "Unassigned" }] },
        { nodeId: 6, nodeType: 1, nodeName: "INPUT", attributes: ["type", "password", "slot", "pw"], children: [{ nodeId: 7, nodeType: 3, nodeValue: "secret" }] },
      ],
      shadowRoots: [shadowRoot],
    };
    const extracted = extractCdpNodeText(host);
    expect(extracted).toBe("Assigned Head Fallback Body");
    expect(extracted).not.toContain("secret");
    expect(extracted).not.toContain("Unassigned");

    // Password input assigned to default slot suppresses fallback and yields empty text.
    const pwDefaultHost = {
      nodeId: 30,
      nodeType: 1,
      nodeName: "PW-CARD",
      children: [
        { nodeId: 31, nodeType: 1, nodeName: "INPUT", attributes: ["type", "password"], children: [{ nodeId: 32, nodeType: 3, nodeValue: "pw-secret" }] },
      ],
      shadowRoots: [
        {
          nodeId: 33,
          nodeType: 11,
          shadowRootType: "open",
          children: [{ nodeId: 34, nodeType: 1, nodeName: "SLOT", children: [{ nodeId: 35, nodeType: 3, nodeValue: "Fallback" }] }],
        },
      ],
    };
    expect(extractCdpNodeText(pwDefaultHost)).toBe("");

    // Cycle-safe tree-scoped aria-labelledby.
    const a = {
      nodeId: 20,
      nodeType: 1,
      nodeName: "SPAN",
      attributes: ["id", "a", "aria-labelledby", "b a"],
      children: [{ nodeId: 21, nodeType: 3, nodeValue: "Alpha" }],
    };
    const b = {
      nodeId: 22,
      nodeType: 1,
      nodeName: "SPAN",
      attributes: ["id", "b", "aria-labelledby", "a"],
      children: [{ nodeId: 23, nodeType: 3, nodeValue: "Beta" }],
    };
    const scopeRoot = { nodeId: 19, nodeType: 11, shadowRootType: "open", children: [a, b] };
    expect(extractCdpNodeText(a, { scopeNodesById: buildShadowScopeNodesMap(scopeRoot) })).toBe("Beta");
  });

  it("orders modal shadow candidates first, skips custom button hosts with inner buttons, and classifies non-ref readable roles", () => {
    const ordered = orderShadowCandidates([
      { id: "bg1", inModalSubtree: false },
      { id: "m1", inModalSubtree: true },
      { id: "bg2", inModalSubtree: false },
      { id: "m2", inModalSubtree: true },
    ]);
    expect(ordered.map((x) => x.id)).toEqual(["m1", "m2", "bg1", "bg2"]);

    expect(
      isCustomButtonHostWithInnerButton({
        nodeId: 1,
        nodeName: "MY-BUTTON",
        shadowRoots: [
          {
            nodeId: 2,
            shadowRootType: "open",
            children: [{ nodeId: 3, nodeName: "BUTTON" }],
          },
        ],
      }),
    ).toBe(true);
    expect(
      isCustomButtonHostWithInnerButton({
        nodeId: 1,
        nodeName: "MY-BUTTON",
        shadowRoots: [
          {
            nodeId: 2,
            shadowRootType: "open",
            children: [{ nodeId: 3, nodeName: "SPAN" }],
          },
        ],
      }),
    ).toBe(false);

    expect(shouldEmitNonRefShadowRole("row", false)).toBe(true);
    expect(shouldEmitNonRefShadowRole("cell", false)).toBe(true);
    expect(shouldEmitNonRefShadowRole("heading", true)).toBe(true);
    expect(shouldEmitNonRefShadowRole("heading", false)).toBe(false);
    expect(shouldEmitNonRefShadowRole("button", true)).toBe(false);
  });
});
