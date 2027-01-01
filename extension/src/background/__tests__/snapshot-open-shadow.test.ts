import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { AxPruneNodeLike } from "../snapshot-ax-prune.js";
import {
  MAX_SHADOW_BOX_PROBES,
  MAX_SHADOW_PROBE_MS,
  VISIBILITY_PROBE_FUNCTION,
  buildShadowCoverageSets,
  buildShadowScopeInfo,
  buildShadowScopeNodesMap,
  buildShadowSlotOwnershipMap,
  canRecoverShadowBackendId,
  createSessionShadowCache,
  extractCdpNodeText,
  extractAriaLabelledByText,
  findIconButtonHostTarget,
  findUnambiguousInnerButton,
  firstNonEmptyTrimmed,
  hasOwnButtonLabel,
  isActiveModalDomElement,
  isClosedDialogElement,
  isCustomButtonHostWithInnerButton,
  isGenericIconLigatureText,
  isShadowProbeResultVisible,
  orderShadowCandidates,
  parseShadowProbeResult,
  referencesExcludedLabelId,
  resolveInheritedHostButtonLabel,
  shouldEmitNonRefShadowRole,
  shouldMarkSkippedAxBackendId,
  type ShadowProbeResult,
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

    expect(parseShadowProbeResult({ result: { type: "boolean", value: true } })).toEqual({ visible: true });
    expect(parseShadowProbeResult({ result: { type: "boolean", value: false } })).toEqual({ visible: false });
    expect(parseShadowProbeResult({ result: { type: "object", value: { visible: true, modalSearchIncomplete: true } } })).toEqual({
      visible: true,
      modalSearchIncomplete: true,
    });
    expect(parseShadowProbeResult({ result: { type: "object", value: { visible: false, modalSearchIncomplete: true } } })).toEqual({
      visible: false,
      modalSearchIncomplete: true,
    });
    expect(parseShadowProbeResult({ result: { type: "object", value: { visible: "true" } } })).toEqual({
      visible: false,
    });
    expect(parseShadowProbeResult({ result: { type: "undefined" } })).toEqual({ visible: false });
    expect(parseShadowProbeResult(undefined)).toEqual({ visible: false });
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
    expect(shouldEmitNonRefShadowRole("columnheader", false)).toBe(true);
    expect(shouldEmitNonRefShadowRole("heading", false)).toBe(false);
    expect(shouldEmitNonRefShadowRole("heading", true)).toBe(false);
    expect(shouldEmitNonRefShadowRole("row", false, true)).toBe(false);
    expect(shouldEmitNonRefShadowRole("cell", false, true)).toBe(false);
    expect(shouldEmitNonRefShadowRole("columnheader", false, true)).toBe(false);
    expect(shouldEmitNonRefShadowRole("row", true, true)).toBe(true);
    expect(shouldEmitNonRefShadowRole("cell", true, true)).toBe(true);
    expect(shouldEmitNonRefShadowRole("columnheader", true, true)).toBe(true);
    expect(shouldEmitNonRefShadowRole("heading", true, true)).toBe(true);
    expect(shouldEmitNonRefShadowRole("heading", false, true)).toBe(false);
    expect(shouldEmitNonRefShadowRole("dialog", false, false)).toBe(false);
    expect(shouldEmitNonRefShadowRole("dialog", true, false)).toBe(false);
    expect(shouldEmitNonRefShadowRole("dialog", true, true)).toBe(true);
    expect(shouldEmitNonRefShadowRole("alertdialog", false, true)).toBe(true);
    expect(shouldEmitNonRefShadowRole("alert", true, true)).toBe(true);
    expect(shouldEmitNonRefShadowRole("button", true)).toBe(false);
  });

  it("skips non-rendered tags, ignores comment nodes in slot fallback, and deduplicates duplicate named slots by nodeId", () => {
    const styledButton = {
      nodeId: 100,
      nodeType: 1,
      nodeName: "BUTTON",
      children: [
        { nodeId: 101, nodeType: 1, nodeName: "STYLE", children: [{ nodeId: 102, nodeType: 3, nodeValue: ":host{display:block}" }] },
        { nodeId: 103, nodeType: 1, nodeName: "SCRIPT", children: [{ nodeId: 104, nodeType: 3, nodeValue: "alert(1)" }] },
        { nodeId: 105, nodeType: 1, nodeName: "NOSCRIPT", children: [{ nodeId: 106, nodeType: 3, nodeValue: "nojs" }] },
        { nodeId: 107, nodeType: 1, nodeName: "TEMPLATE", children: [{ nodeId: 108, nodeType: 3, nodeValue: "tpl" }] },
        { nodeId: 109, nodeType: 1, nodeName: "DEFS", children: [{ nodeId: 110, nodeType: 3, nodeValue: "svgdef" }] },
        { nodeId: 111, nodeType: 3, nodeValue: "Save" },
      ],
    };
    expect(extractCdpNodeText(styledButton)).toBe("Save");

    // Comment-only light child must not suppress default slot fallback.
    const commentHost = {
      nodeId: 200,
      nodeType: 1,
      nodeName: "MY-BADGE",
      children: [{ nodeId: 201, nodeType: 8, nodeValue: "placeholder comment" }],
      shadowRoots: [
        {
          nodeId: 202,
          nodeType: 11,
          shadowRootType: "open",
          children: [
            { nodeId: 203, nodeType: 1, nodeName: "SLOT", children: [{ nodeId: 204, nodeType: 3, nodeValue: "Fallback Label" }] },
          ],
        },
      ],
    };
    expect(extractCdpNodeText(commentHost)).toBe("Fallback Label");

    // Duplicate named slots deduplicate by nodeId across cloned light nodes.
    const dupSlotHost = {
      nodeId: 300,
      nodeType: 1,
      nodeName: "MY-DUP",
      children: [
        { nodeId: 301, nodeType: 1, nodeName: "SPAN", attributes: ["slot", "title"], children: [{ nodeId: 302, nodeType: 3, nodeValue: "Once" }] },
        { nodeId: 301, nodeType: 1, nodeName: "SPAN", attributes: ["slot", "title"], children: [{ nodeId: 303, nodeType: 3, nodeValue: "Once" }] },
      ],
      shadowRoots: [
        {
          nodeId: 304,
          nodeType: 11,
          shadowRootType: "open",
          children: [
            { nodeId: 305, nodeType: 1, nodeName: "SLOT", attributes: ["name", "title"], children: [] },
            { nodeId: 306, nodeType: 1, nodeName: "SLOT", attributes: ["name", "title"], children: [] },
          ],
        },
      ],
    };
    expect(extractCdpNodeText(dupSlotHost)).toBe("Once");
  });

  it("handles VISIBILITY_PROBE_FUNCTION 256-step cap fail-closed and recursive open-shadow modal dialogs", () => {
    const runProbe = (target: unknown, mockDocument?: unknown): ShadowProbeResult =>
      vm.runInNewContext(`(${VISIBILITY_PROBE_FUNCTION}).call(target)`, {
        target,
        document: mockDocument,
      }) as ShadowProbeResult;

    // 1. Ancestor loop past 256 steps fails closed.
    let deepRoot: { nodeType: number; parentNode: unknown; inert: boolean; getAttribute: () => null } = {
      nodeType: 1,
      parentNode: null,
      inert: false,
      getAttribute: () => null,
    };
    const leaf = deepRoot;
    for (let i = 0; i < 260; i += 1) {
      const parent = {
        nodeType: 1,
        parentNode: null,
        inert: false,
        getAttribute: () => null,
      };
      deepRoot.parentNode = parent;
      deepRoot = parent;
    }
    expect(runProbe(leaf)).toEqual({ visible: false });

    // 2. Shadow-hosted modal + light-DOM modal beneath shadow modal: accept nodes inside either modal, reject background.
    const lightModal = { nodeType: 1, parentNode: null as unknown, inert: false, getAttribute: () => null };
    const lightModalBtn = { nodeType: 1, parentNode: lightModal, inert: false, getAttribute: () => null };
    const shadowModal = { nodeType: 1, parentNode: null as unknown, inert: false, getAttribute: () => null };
    const shadowModalBtn = { nodeType: 1, parentNode: shadowModal, inert: false, getAttribute: () => null };
    const host = {
      nodeType: 1,
      parentNode: null as unknown,
      inert: false,
      getAttribute: () => null,
      shadowRoot: {
        nodeType: 11,
        host: null as unknown,
        querySelectorAll: (sel: string) => {
          if (sel === "dialog:modal") return [shadowModal];
          if (sel === "*") return [shadowModal, shadowModalBtn];
          return [];
        },
      },
    };
    host.shadowRoot.host = host;
    shadowModal.parentNode = host.shadowRoot;
    const bgBtn = { nodeType: 1, parentNode: null as unknown, inert: false, getAttribute: () => null };
    const mockDoc = {
      nodeType: 9,
      parentNode: null,
      querySelectorAll: (sel: string) => {
        if (sel === "dialog:modal") return [lightModal];
        if (sel === "*") return [lightModal, lightModalBtn, host, bgBtn];
        return [];
      },
    };
    lightModal.parentNode = mockDoc;
    host.parentNode = mockDoc;
    bgBtn.parentNode = mockDoc;

    expect(runProbe(shadowModalBtn, mockDoc)).toEqual({ visible: true });
    expect(runProbe(lightModalBtn, mockDoc)).toEqual({ visible: true });
    expect(runProbe(bgBtn, mockDoc)).toEqual({ visible: false });
  });

  it("provides firstNonEmptyTrimmed, findUnambiguousInnerButton, and hasOwnButtonLabel helpers", () => {
    expect(firstNonEmptyTrimmed("", "   ", undefined, "  Terminate  ", "Fallback")).toBe("Terminate");
    expect(firstNonEmptyTrimmed("", "  ", null, undefined)).toBe("");

    const lightBtn = { nodeId: 2, nodeName: "BUTTON", attributes: ["aria-label", ""] };
    const lightHost = { nodeId: 1, nodeName: "X-ICON-BUTTON", attributes: ["aria-label", "Terminate"], children: [lightBtn] };
    expect(findUnambiguousInnerButton(lightHost)).toBe(lightBtn);
    expect(hasOwnButtonLabel(lightBtn)).toBe(false);

    const shadowBtn = { nodeId: 4, nodeName: "BUTTON", attributes: ["title", "Own"] };
    const shadowHost = {
      nodeId: 3,
      nodeName: "X-ICON-BUTTON",
      attributes: ["aria-label", "Terminate"],
      shadowRoots: [{ nodeId: 5, shadowRootType: "open", children: [shadowBtn] }],
    };
    expect(findUnambiguousInnerButton(shadowHost)).toBe(shadowBtn);
    expect(hasOwnButtonLabel(shadowBtn)).toBe(true);

    // Ambiguous host with 2 buttons returns null.
    const twoBtnHost = {
      nodeId: 6,
      nodeName: "X-TOOLBAR",
      attributes: ["aria-label", "Actions"],
      children: [
        { nodeId: 7, nodeName: "BUTTON" },
        { nodeId: 8, nodeName: "BUTTON" },
      ],
    };
    expect(findUnambiguousInnerButton(twoBtnHost)).toBeNull();
  });

  it("Round 2: enforces strict icon-button host-label inheritance, blocks sensitive/overlay scopeById leaks, fails closed on visibility scan caps, and prevents sibling duplicate slot reuse", () => {
    // 1. Strict *-BUTTON host matching and ligature gating (H5).
    const dialogHost = {
      nodeId: 10,
      nodeName: "CONFIRM-DIALOG",
      attributes: ["aria-label", "Delete project"],
      children: [{ nodeId: 11, nodeName: "BUTTON", children: [{ nodeId: 12, nodeType: 3, nodeValue: "Cancel" }] }],
    };
    expect(findIconButtonHostTarget(dialogHost)).toBeNull();
    expect(isCustomButtonHostWithInnerButton(dialogHost)).toBe(false);

    const panelHost = {
      nodeId: 13,
      nodeName: "ACCOUNT-PANEL",
      attributes: ["aria-label", "Account settings"],
      children: [{ nodeId: 14, nodeName: "BUTTON", children: [{ nodeId: 15, nodeType: 3, nodeValue: "Remove profile" }] }],
    };
    expect(findIconButtonHostTarget(panelHost)).toBeNull();

    const lightIconBtn = { nodeId: 16, nodeName: "BUTTON", attributes: ["aria-label", ""], children: [{ nodeId: 17, nodeType: 3, nodeValue: "delete" }] };
    const lightIconHost = {
      nodeId: 18,
      nodeName: "X-ICON-BUTTON",
      attributes: ["role", "button", "aria-label", "Terminate scratchpad"],
      children: [lightIconBtn],
    };
    expect(findIconButtonHostTarget(lightIconHost)).toBe(lightIconBtn);
    expect(isCustomButtonHostWithInnerButton(lightIconHost)).toBe(true);
    expect(isGenericIconLigatureText("delete")).toBe(true);
    expect(isGenericIconLigatureText("delete_forever")).toBe(true);
    expect(isGenericIconLigatureText("more_vert")).toBe(true);
    expect(isGenericIconLigatureText("pause")).toBe(true);
    expect(isGenericIconLigatureText("")).toBe(true);
    expect(isGenericIconLigatureText("pay")).toBe(false);
    expect(isGenericIconLigatureText("save")).toBe(false);
    expect(isGenericIconLigatureText("Cancel")).toBe(false);
    expect(isGenericIconLigatureText("Remove profile")).toBe(false);
    expect(resolveInheritedHostButtonLabel("Terminate scratchpad", "delete")).toBe("Terminate scratchpad");
    expect(resolveInheritedHostButtonLabel("Cancel order", "pay")).toBeNull();
    expect(resolveInheritedHostButtonLabel("Terminate scratchpad", "Cancel")).toBeNull();
    expect(resolveInheritedHostButtonLabel("Terminate scratchpad", "Remove profile")).toBeNull();

    // Host with extra text outside inner button is rejected.
    const noisyBtnHost = {
      nodeId: 19,
      nodeName: "X-ICON-BUTTON",
      attributes: ["aria-label", "Wrapper"],
      children: [
        { nodeId: 20, nodeType: 3, nodeValue: "Extra context" },
        { nodeId: 21, nodeName: "BUTTON", children: [{ nodeId: 22, nodeType: 3, nodeValue: "delete" }] },
      ],
    };
    expect(findIconButtonHostTarget(noisyBtnHost)).toBeNull();

    // 2. collectScopeNodesById skips sensitive & overlay subtrees (H6).
    const sensRoot = {
      nodeId: 30,
      nodeType: 11,
      shadowRootType: "open",
      children: [
        {
          nodeId: 31,
          nodeType: 1,
          nodeName: "SELECT",
          attributes: ["autocomplete", "cc-exp-month"],
          children: [
            {
              nodeId: 32,
              nodeType: 1,
              nodeName: "OPTION",
              attributes: ["id", "opt1"],
              children: [{ nodeId: 33, nodeType: 3, nodeValue: "CANARY" }],
            },
          ],
        },
        {
          nodeId: 34,
          nodeType: 1,
          nodeName: "DIV",
          attributes: ["data-agy-overlay", "1"],
          children: [
            {
              nodeId: 35,
              nodeType: 1,
              nodeName: "SPAN",
              attributes: ["id", "ov1"],
              children: [{ nodeId: 36, nodeType: 3, nodeValue: "OVERLAY_CANARY" }],
            },
          ],
        },
        {
          nodeId: 37,
          nodeType: 1,
          nodeName: "BUTTON",
          attributes: ["aria-labelledby", "opt1 ov1"],
        },
      ],
    };
    const scopeInfo = buildShadowScopeInfo(sensRoot);
    expect(scopeInfo.byId.has("opt1")).toBe(false);
    expect(scopeInfo.byId.has("ov1")).toBe(false);
    expect(scopeInfo.excludedIds.has("opt1")).toBe(true);
    expect(scopeInfo.excludedIds.has("ov1")).toBe(true);
    expect(referencesExcludedLabelId({ "aria-labelledby": "opt1" }, scopeInfo.excludedIds)).toBe(true);
    expect(referencesExcludedLabelId({ "aria-labelledby": "safe ov1" }, scopeInfo.excludedIds)).toBe(true);
    expect(referencesExcludedLabelId({ "aria-labelledby": "safe" }, scopeInfo.excludedIds)).toBe(false);
    expect(
      extractAriaLabelledByText(sensRoot.children[2]!, { scopeNodesById: scopeInfo.byId }),
    ).toBe("");

    // 3. VISIBILITY_PROBE_FUNCTION tail-backward scan, large no-modal pages, and modalSearchIncomplete.
    const runProbe = (target: unknown, mockDocument?: unknown): ShadowProbeResult =>
      vm.runInNewContext(`(${VISIBILITY_PROBE_FUNCTION}).call(target)`, {
        target,
        document: mockDocument,
      }) as ShadowProbeResult;

    const accessOrder: number[] = [];
    const earlyHost = {
      nodeType: 1,
      parentNode: null as unknown,
      inert: false,
      getAttribute: () => null,
      get shadowRoot() {
        accessOrder.push(0);
        return null;
      },
    };
    const lateModalHost = {
      nodeType: 1,
      parentNode: null as unknown,
      inert: false,
      getAttribute: () => null,
      get shadowRoot() {
        accessOrder.push(1);
        return null;
      },
    };
    const probeBtn = { nodeType: 1, parentNode: null as unknown, inert: false, getAttribute: () => null };
    const orderDoc = {
      nodeType: 9,
      parentNode: null,
      querySelectorAll: (sel: string) => (sel === "*" ? [earlyHost, lateModalHost] : []),
    };
    probeBtn.parentNode = orderDoc;
    expect(runProbe(probeBtn, orderDoc)).toEqual({ visible: true });
    expect(accessOrder).toEqual([1, 0]);

    // 3,000 elements + 100 shadow roots with NO modal returns visible: true (complete).
    const largeEls = Array.from({ length: 3000 }, (_, i) => ({
      shadowRoot:
        i < 100
          ? {
              nodeType: 11,
              querySelectorAll: () => [],
            }
          : null,
    }));
    const largeNoModalDoc = {
      nodeType: 9,
      parentNode: null,
      querySelectorAll: (sel: string) => (sel === "*" ? largeEls : []),
    };
    expect(runProbe(probeBtn, largeNoModalDoc)).toEqual({ visible: true });

    // >50,000 elements with NO modal keeps visible: true and flags modalSearchIncomplete: true.
    const hugeEls = Array.from({ length: 50001 }, () => ({ shadowRoot: null }));
    const hugeDoc = {
      nodeType: 9,
      parentNode: null,
      querySelectorAll: (sel: string) => (sel === "*" ? hugeEls : []),
    };
    expect(runProbe(probeBtn, hugeDoc)).toEqual({ visible: true, modalSearchIncomplete: true });

    // >512 shadow roots with NO modal keeps visible: true and flags modalSearchIncomplete: true.
    const manyHosts = Array.from({ length: 513 }, () => ({
      shadowRoot: {
        nodeType: 11,
        querySelectorAll: () => [],
      },
    }));
    const manyRootsDoc = {
      nodeType: 9,
      parentNode: null,
      querySelectorAll: (sel: string) => (sel === "*" ? manyHosts : []),
    };
    expect(runProbe(probeBtn, manyRootsDoc)).toEqual({ visible: true, modalSearchIncomplete: true });

    // 4. Immutable per-shadow-root slot ownership map prevents parent consumption & sibling shift.
    const lightAssigned = {
      nodeId: 401,
      nodeType: 1,
      nodeName: "SPAN",
      attributes: ["slot", "x"],
      children: [{ nodeId: 402, nodeType: 3, nodeValue: "Assigned" }],
    };
    const sibBtn1 = {
      nodeId: 403,
      nodeType: 1,
      nodeName: "BUTTON",
      attributes: ["aria-label", "Explicit First"],
      children: [
        { nodeId: 404, nodeType: 1, nodeName: "SLOT", attributes: ["name", "x"], children: [{ nodeId: 405, nodeType: 3, nodeValue: "Fallback 1" }] },
      ],
    };
    const sibBtn2 = {
      nodeId: 406,
      nodeType: 1,
      nodeName: "BUTTON",
      children: [
        { nodeId: 407, nodeType: 1, nodeName: "SLOT", attributes: ["name", "x"], children: [{ nodeId: 408, nodeType: 3, nodeValue: "Fallback 2" }] },
      ],
    };
    const sibRoot = {
      nodeId: 400,
      nodeType: 11,
      shadowRootType: "open",
      children: [sibBtn1, sibBtn2],
    };
    const sibSlotMap = buildShadowSlotOwnershipMap(sibRoot, [lightAssigned]);
    // Even if sibBtn1 is skipped (explicitly labeled), sibBtn2 still gets Fallback 2.
    expect(extractCdpNodeText(sibBtn2, { hostLightChildren: [lightAssigned], slotOwnershipMap: sibSlotMap })).toBe("Fallback 2");
    expect(extractCdpNodeText(sibBtn1, { hostLightChildren: [lightAssigned], slotOwnershipMap: sibSlotMap })).toBe("Assigned");

    // Parent <dialog> reading its name does NOT steal child <button>'s slotted text.
    const confirmLight = { nodeId: 420, nodeType: 3, nodeValue: "Confirm" };
    const confirmBtn = {
      nodeId: 421,
      nodeType: 1,
      nodeName: "BUTTON",
      children: [{ nodeId: 422, nodeType: 1, nodeName: "SLOT", children: [] }],
    };
    const dialogEl = {
      nodeId: 423,
      nodeType: 1,
      nodeName: "DIALOG",
      children: [confirmBtn],
    };
    const dialogRoot = {
      nodeId: 424,
      nodeType: 11,
      shadowRootType: "open",
      children: [dialogEl],
    };
    const dialogSlotMap = buildShadowSlotOwnershipMap(dialogRoot, [confirmLight]);
    expect(extractCdpNodeText(dialogEl, { hostLightChildren: [confirmLight], slotOwnershipMap: dialogSlotMap })).toBe("Confirm");
    expect(extractCdpNodeText(confirmBtn, { hostLightChildren: [confirmLight], slotOwnershipMap: dialogSlotMap })).toBe("Confirm");

    // Excluded overlay containing first duplicate named slot still claims ownership
    // structurally so a later sibling duplicate slot does NOT leak the assigned text.
    const overlayLight = {
      nodeId: 430,
      nodeType: 1,
      nodeName: "SPAN",
      attributes: ["slot", "secret"],
      children: [{ nodeId: 431, nodeType: 3, nodeValue: "OverlaySecret" }],
    };
    const overlayWrap = {
      nodeId: 432,
      nodeType: 1,
      nodeName: "AGY-CHROME-OVERLAY",
      children: [{ nodeId: 433, nodeType: 1, nodeName: "SLOT", attributes: ["name", "secret"], children: [] }],
    };
    const laterDupBtn = {
      nodeId: 434,
      nodeType: 1,
      nodeName: "BUTTON",
      children: [
        { nodeId: 435, nodeType: 1, nodeName: "SLOT", attributes: ["name", "secret"], children: [{ nodeId: 436, nodeType: 3, nodeValue: "SafeFallback" }] },
      ],
    };
    const overlayRoot = {
      nodeId: 437,
      nodeType: 11,
      shadowRootType: "open",
      children: [overlayWrap, laterDupBtn],
    };
    const overlaySlotMap = buildShadowSlotOwnershipMap(overlayRoot, [overlayLight]);
    expect(extractCdpNodeText(laterDupBtn, { hostLightChildren: [overlayLight], slotOwnershipMap: overlaySlotMap })).toBe("SafeFallback");
  });

  it("Round 4 H3: accepts candidate inside own open dialog:modal even when global modal scan hits 512 shadow-root cap, and counts document separately", () => {
    const runProbe = (target: unknown, mockDocument: unknown): ShadowProbeResult =>
      vm.runInNewContext(`(${VISIBILITY_PROBE_FUNCTION}).call(target)`, {
        target,
        document: mockDocument,
      }) as ShadowProbeResult;

    const makeEl = (opts: { isModal?: boolean; shadowRoot?: unknown; parentNode?: unknown } = {}) => ({
      nodeType: 1,
      parentNode: opts.parentNode ?? null,
      inert: false,
      shadowRoot: opts.shadowRoot ?? null,
      getAttribute: () => null,
      checkVisibility: () => true,
      matches: (sel: string) => sel === "dialog:modal" && Boolean(opts.isModal),
    });

    const makeMockDoc = (hostCount: number, withLightModal: boolean, innerShadowModal: boolean) => {
      const hosts: Array<ReturnType<typeof makeEl>> = [];
      const firstModal = innerShadowModal ? makeEl({ isModal: true }) : null;
      const targetInsideFirstModal = firstModal
        ? makeEl({ parentNode: firstModal })
        : makeEl();
      for (let i = 0; i < hostCount; i++) {
        const sr = {
          nodeType: 11,
          host: null as unknown,
          querySelectorAll: (sel: string) => {
            if (sel === "dialog:modal") return i === 0 && firstModal ? [firstModal] : [];
            if (sel === "*") return i === 0 && firstModal ? [firstModal, targetInsideFirstModal] : [];
            return [];
          },
        };
        const host = makeEl({ shadowRoot: sr });
        sr.host = host;
        hosts.push(host);
      }
      const lightModal = withLightModal ? makeEl({ isModal: true }) : null;
      const outsideBtn = makeEl();
      return {
        targetInsideFirstModal,
        outsideBtn,
        doc: {
          querySelectorAll: (sel: string) => {
            if (sel === "dialog:modal") return lightModal ? [lightModal] : [];
            if (sel === "*") return [...hosts, ...(lightModal ? [lightModal] : []), outsideBtn];
            return [];
          },
        },
      };
    };

    // 512 shadow roots fit cleanly (document does NOT consume a shadow-root slot).
    const exact512 = makeMockDoc(512, false, false);
    expect(runProbe(exact512.outsideBtn, exact512.doc)).toEqual({ visible: true });

    // 513 shadow roots hit cap -> outside node with no modal found keeps visible + incomplete.
    const over513 = makeMockDoc(513, false, false);
    expect(runProbe(over513.outsideBtn, over513.doc)).toEqual({
      visible: true,
      modalSearchIncomplete: true,
    });

    // Simultaneous light modal + shadow modal behind 513 hosts:
    // candidate inside own shadow modal MUST be accepted via self-ancestor fast path!
    const dualOverCap = makeMockDoc(513, true, true);
    expect(runProbe(dualOverCap.targetInsideFirstModal, dualOverCap.doc)).toEqual({ visible: true });

    // Candidate outside found light modal when 513 hosts overflowed -> rejected AND flagged incomplete.
    expect(runProbe(dualOverCap.outsideBtn, dualOverCap.doc)).toEqual({
      visible: false,
      modalSearchIncomplete: true,
    });

    // Candidate slotted via assignedSlot into an open modal dialog remains visible
    // (composedParent follows assignedSlot before parentNode).
    const slotModal = makeEl({ isModal: true });
    const modalSlot = {
      nodeType: 1,
      parentNode: slotModal,
      assignedSlot: null,
      inert: false,
      getAttribute: () => null,
      matches: () => false,
    };
    const slottedTarget = {
      nodeType: 1,
      parentNode: makeEl(),
      assignedSlot: modalSlot,
      inert: false,
      getAttribute: () => null,
      checkVisibility: () => true,
      matches: () => false,
    };
    const slotDoc = {
      querySelectorAll: (sel: string) => {
        if (sel === "dialog:modal") return [slotModal];
        if (sel === "*") return [slotModal, modalSlot, slottedTarget];
        return [];
      },
    };
    expect(runProbe(slottedTarget, slotDoc)).toEqual({ visible: true });

    // Duplicate same-name slots consume their bucket once (O(slots + lightChildren)).
    const manyLight = Array.from({ length: 10 }, (_, i) => ({
      nodeId: 900 + i,
      nodeType: 1,
      nodeName: "SPAN",
      attributes: ["slot", "dup"],
      children: [{ nodeId: 950 + i, nodeType: 3, nodeValue: `V${i}` }],
    }));
    const dupSlots = Array.from({ length: 10 }, (_, i) => ({
      nodeId: 980 + i,
      nodeType: 1,
      nodeName: "SLOT",
      attributes: ["name", "dup"],
      children: [],
    }));
    const dupMap = buildShadowSlotOwnershipMap(
      { nodeId: 999, nodeType: 11, shadowRootType: "open", children: dupSlots },
      manyLight,
    );
    expect(dupMap.get(dupSlots[0]!)).toHaveLength(10);
    expect(dupMap.get(dupSlots[1]!)).toEqual([]);
  });

  it("Slice C: closed dialog vs popover, active modal helper, 3-way ordering, axInteractiveBackendIds, non-interactive inner button role, and new ligatures", () => {
    // 1. isClosedDialogElement exempts <dialog popover> and <dialog open>.
    expect(isClosedDialogElement("DIALOG", {})).toBe(true);
    expect(isClosedDialogElement("DIALOG", { open: "" })).toBe(false);
    expect(isClosedDialogElement("DIALOG", { popover: "" })).toBe(false);
    expect(isClosedDialogElement("DIALOG", { popover: "manual" })).toBe(false);
    expect(isClosedDialogElement("DIV", {})).toBe(false);

    // 2. isActiveModalDomElement rejects hidden subtrees and non-open <dialog popover>.
    expect(isActiveModalDomElement("DIALOG", "", { open: "" }, false)).toBe(true);
    expect(isActiveModalDomElement("DIALOG", "", { open: "" }, true)).toBe(false);
    expect(isActiveModalDomElement("DIALOG", "", { popover: "" }, false)).toBe(false);
    expect(isActiveModalDomElement("DIALOG", "dialog", { popover: "" }, false)).toBe(false);
    expect(isActiveModalDomElement("DIALOG", "", {}, false)).toBe(false);
    expect(isActiveModalDomElement("DIV", "dialog", {}, false)).toBe(true);
    expect(isActiveModalDomElement("DIV", "dialog", {}, true)).toBe(false);
    expect(isActiveModalDomElement("DIV", "region", {}, false)).toBe(false);

    // 3. 3-way stable partition: modal -> status (non-modal) -> ordinary.
    const ordered3 = orderShadowCandidates([
      { id: "o1" },
      { id: "s1", inStatusSubtree: true },
      { id: "m1", inModalSubtree: true, inStatusSubtree: true },
      { id: "o2", inModalSubtree: false, inStatusSubtree: false },
      { id: "s2", inStatusSubtree: true },
      { id: "m2", inModalSubtree: true },
    ]);
    expect(ordered3.map((x) => x.id)).toEqual(["m1", "m2", "s1", "s2", "o1", "o2"]);

    // 4. axInteractiveBackendIds tracks only interactive covered roles (conservative default false).
    const defaultCache = createSessionShadowCache(null, null);
    buildShadowCoverageSets(defaultCache, {
      axNodes: [{ nodeId: "b", ignored: false, role: { value: "button" }, backendDOMNodeId: 10 }],
      includeHidden: false,
      domByBackendId: new Map(),
      isSensitiveAxNode: () => false,
    });
    expect(defaultCache.axCoveredBackendIds.has(10)).toBe(true);
    expect(defaultCache.axInteractiveBackendIds.has(10)).toBe(false);

    const interactiveCache = createSessionShadowCache(null, null);
    buildShadowCoverageSets(interactiveCache, {
      axNodes: [
        { nodeId: "b", ignored: false, role: { value: "button" }, backendDOMNodeId: 10 },
        { nodeId: "h", ignored: false, role: { value: "heading" }, backendDOMNodeId: 11 },
      ],
      includeHidden: false,
      domByBackendId: new Map(),
      isSensitiveAxNode: () => false,
      isInteractiveAxRole: (r) => r === "button",
    });
    expect(interactiveCache.axInteractiveBackendIds.has(10)).toBe(true);
    expect(interactiveCache.axInteractiveBackendIds.has(11)).toBe(false);

    // 5. Native <button> with explicit non-interactive role is NOT treated as an inner actionable button.
    for (const nonIntRole of ["heading", "presentation", "none", "img", "status", "text"]) {
      const hostWithNonInt = {
        nodeId: 500,
        nodeName: "MD-ICON-BUTTON",
        attributes: ["aria-label", "Section"],
        shadowRoots: [
          {
            nodeId: 501,
            shadowRootType: "open",
            children: [
              {
                nodeId: 502,
                nodeName: "BUTTON",
                attributes: ["role", nonIntRole],
                children: [{ nodeId: 503, nodeType: 3, nodeValue: "delete" }],
              },
            ],
          },
        ],
      };
      expect(findIconButtonHostTarget(hostWithNonInt)).toBeNull();
      expect(isCustomButtonHostWithInnerButton(hostWithNonInt)).toBe(false);
    }

    // Explicit role="button" and omitted role still match.
    const hostWithRoleBtn = {
      nodeId: 510,
      nodeName: "MD-ICON-BUTTON",
      attributes: ["aria-label", "Close"],
      children: [{ nodeId: 511, nodeName: "BUTTON", attributes: ["role", "button"] }],
    };
    expect(findIconButtonHostTarget(hostWithRoleBtn)).toBe(hostWithRoleBtn.children[0]!);

    // 6. Expanded icon ligatures.
    for (const lig of [
      "delete_sweep",
      "power_settings_new",
      "restart_alt",
      "stop_circle",
      "highlight_off",
      "cancel_presentation",
      "link_off",
      "cloud_off",
      "eject",
    ]) {
      expect(isGenericIconLigatureText(lig)).toBe(true);
    }
  });
});
