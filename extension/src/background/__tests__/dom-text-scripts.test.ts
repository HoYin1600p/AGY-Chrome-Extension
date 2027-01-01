import { describe, expect, it } from "vitest";
import { wrapUntrustedContent } from "../provenance.js";
import {
  FLAT_DOM_TEXT_MAX_CHARS,
  FLAT_DOM_TEXT_MAX_DEPTH,
  FLAT_DOM_TEXT_MAX_MS,
  FLAT_DOM_TEXT_MAX_NODES,
  buildPageReadTextExpression,
  buildReadNodeTextFunction,
  buildTextWaitExpression,
} from "../dom-text-scripts.js";

interface MockStyle {
  display?: string;
  visibility?: string;
  whiteSpace?: string;
  textTransform?: string;
}

interface MockNode {
  nodeType: number;
  tagName?: string;
  nodeName?: string;
  nodeValue?: string;
  attributes?: Record<string, string>;
  parentNode?: MockNode | { nodeType: number; host?: MockNode } | null;
  assignedSlot?: MockNode | null;
  host?: MockNode;
  inert?: boolean;
  children?: MockNode[];
  childNodes?: MockNode[];
  shadowRoot?: { mode?: string; nodeType?: number; host?: MockNode; childNodes?: MockNode[]; querySelector?: (selector: string) => MockNode | null; querySelectorAll?: (selector: string) => MockNode[] } | null;
  assignedNodes?: () => MockNode[];
  innerText?: string;
  textContent?: string;
  value?: string;
  hidden?: boolean;
  open?: boolean;
  style?: MockStyle;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  querySelector?: (selector: string) => MockNode | null;
  querySelectorAll?: (selector: string) => MockNode[];
  checkVisibility?: (opts?: unknown) => boolean;
  getBoundingClientRect?: () => { width: number; height: number };
}

function el(
  tagName: string,
  opts: Partial<Omit<MockNode, "nodeType" | "tagName">> = {},
): MockNode {
  const attrs = opts.attributes ?? {};
  return {
    nodeType: 1,
    tagName,
    nodeName: tagName,
    attributes: attrs,
    getAttribute: (name: string) => (name in attrs ? attrs[name]! : null),
    hasAttribute: (name: string) => name in attrs,
    ...opts,
  };
}

function text(nodeValue: string): MockNode {
  return { nodeType: 3, nodeValue };
}

function runScript(expr: string, body: MockNode | null, styles?: Map<MockNode, MockStyle>) {
  const fn = globalThis.Function(
    "document",
    "getComputedStyle",
    `return (${expr});`,
  ) as (doc: unknown, gcs: unknown) => unknown;
  const gcs = (node: MockNode) => styles?.get(node) ?? node.style ?? {};
  return fn({ body, documentElement: body }, gcs);
}

function runNodeFn(fnDecl: string, node: MockNode, styles?: Map<MockNode, MockStyle>) {
  const fn = globalThis.Function(
    "getComputedStyle",
    `return (${fnDecl}).call(this);`,
  ) as (this: MockNode, gcs: unknown) => unknown;
  const gcs = (n: MockNode) => styles?.get(n) ?? n.style ?? {};
  return fn.call(node, gcs);
}

describe("dom-text-scripts", () => {
  it("exports locked caps and contains zero forbidden dynamic code patterns", () => {
    expect(FLAT_DOM_TEXT_MAX_NODES).toBe(100_000);
    expect(FLAT_DOM_TEXT_MAX_DEPTH).toBe(128);
    expect(FLAT_DOM_TEXT_MAX_CHARS).toBe(2_097_152);
    expect(FLAT_DOM_TEXT_MAX_MS).toBe(150);

    const forbidden = [
      /(?<![A-Za-z0-9_$.])import\s*\(/,
      /(?<![A-Za-z0-9_$.])eval\s*\(/,
      /\bnew\s+Function\s*\(/,
    ];
    for (const script of [
      buildPageReadTextExpression(),
      buildReadNodeTextFunction("[REDACTED]"),
      buildTextWaitExpression("hello"),
    ]) {
      for (const re of forbidden) {
        expect(re.test(script)).toBe(false);
      }
    }
  });

  it("handles targeted overlay, sensitive controls, non-sensitive controls, and synthetic mock fallback", () => {
    const fnDecl = buildReadNodeTextFunction("[REDACTED]");

    expect(
      runNodeFn(fnDecl, el("AGY-CHROME-OVERLAY", { innerText: "overlay secret" })),
    ).toEqual({ text: "", overflow: false });
    expect(
      runNodeFn(fnDecl, el("DIV", { attributes: { "data-agy-overlay": "1" }, innerText: "x" })),
    ).toEqual({ text: "", overflow: false });

    expect(
      runNodeFn(fnDecl, el("INPUT", { attributes: { type: "password" }, value: "pw123" })),
    ).toEqual({ text: "[REDACTED]", overflow: false });
    expect(
      runNodeFn(
        fnDecl,
        el("INPUT", { attributes: { type: "text", autocomplete: "one-time-code" }, value: "123456" }),
      ),
    ).toEqual({ text: "[REDACTED]", overflow: false });
    expect(
      runNodeFn(
        fnDecl,
        el("TEXTAREA", { attributes: { autocomplete: "cc-number" }, value: "4111" }),
      ),
    ).toEqual({ text: "[REDACTED]", overflow: false });
    expect(
      runNodeFn(
        fnDecl,
        el("SELECT", { attributes: { autocomplete: "current-password" }, value: "secret" }),
      ),
    ).toEqual({ text: "[REDACTED]", overflow: false });

    expect(
      runNodeFn(fnDecl, el("INPUT", { attributes: { type: "text" }, value: "public-val" })),
    ).toEqual({ text: "public-val", overflow: false });
    expect(
      runNodeFn(fnDecl, el("DIV", { innerText: "synthetic inner", textContent: "fallback" })),
    ).toEqual({ text: "synthetic inner", overflow: false });
    expect(runNodeFn(fnDecl, el("DIV", { textContent: "synthetic textContent" }))).toEqual({
      text: "synthetic textContent",
      overflow: false,
    });
  });

  it("walks open shadow roots, slots (assigned + fallback), preserves aria-hidden, skips overlay/non-rendered/input values", () => {
    const slotted = el("SPAN", { attributes: { slot: "title" }, childNodes: [text("Slotted Title")] });
    const unassigned = el("SPAN", { childNodes: [text("Unassigned Light")] });
    const namedSlot = el("SLOT", {
      attributes: { name: "title" },
      assignedNodes: () => [slotted],
      childNodes: [text("Fallback Title")],
    });
    const emptySlot = el("SLOT", {
      attributes: { name: "subtitle" },
      assignedNodes: () => [],
      childNodes: [text("Fallback Subtitle")],
    });
    const host = el("MY-CARD", {
      childNodes: [slotted, unassigned],
      shadowRoot: {
        mode: "open",
        childNodes: [
          el("DIV", { childNodes: [namedSlot] }),
          el("DIV", { childNodes: [emptySlot] }),
          el("SPAN", {
            attributes: { "aria-hidden": "true" },
            childNodes: [text("Visible Aria Hidden")],
          }),
          el("DIV", { style: { display: "none" }, childNodes: [text("Display None")] }),
          el("DIV", { attributes: { hidden: "" }, childNodes: [text("Hidden Attr")] }),
          el("DIALOG", { childNodes: [text("Closed Dialog")] }),
          el("AGY-CHROME-OVERLAY", { childNodes: [text("Overlay Hidden")] }),
          el("SCRIPT", { childNodes: [text("alert(1)")] }),
          el("INPUT", { attributes: { type: "text" }, value: "ignored-value" }),
          el("INPUT", { attributes: { type: "password" }, value: "secret" }),
        ],
      },
    });
    const body = el("BODY", {
      innerText: "should-bypass-native-because-shadow-desc",
      childNodes: [host],
    });

    const result = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(result.overflow).toBe(false);
    expect(result.text).toContain("Slotted Title");
    expect(result.text).toContain("Fallback Subtitle");
    expect(result.text).toContain("Visible Aria Hidden");
    expect(result.text).not.toContain("[REDACTED]");
    expect(result.text).not.toContain("secret");
    expect(result.text).not.toContain("Fallback Title");
    expect(result.text).not.toContain("Unassigned Light");
    expect(result.text).not.toContain("Display None");
    expect(result.text).not.toContain("Hidden Attr");
    expect(result.text).not.toContain("Closed Dialog");
    expect(result.text).not.toContain("Overlay Hidden");
    expect(result.text).not.toContain("alert(1)");
    expect(result.text).not.toContain("ignored-value");
    expect(result.text).not.toContain("should-bypass-native");
  });

  it("applies layout separators, whitespace collapse/pre preservation, text-transform, and visibility override", () => {
    const body = el("BODY", {
      childNodes: [
        el("DIV", {
          childNodes: [text("  Hello   "), text("world  ")],
        }),
        el("BR"),
        el("TABLE", {
          childNodes: [
            el("TR", {
              childNodes: [
                el("TD", { childNodes: [text("A")] }),
                el("TD", { childNodes: [text("B")] }),
              ],
            }),
          ],
        }),
        el("PRE", { childNodes: [text("x   y\n  z")] }),
        el("SPAN", {
          style: { textTransform: "uppercase" },
          childNodes: [text("upper")],
        }),
        el("DIV", {
          style: { visibility: "hidden" },
          childNodes: [
            text("vis-hidden"),
            el("SPAN", { style: { visibility: "visible" }, childNodes: [text("vis-shown")] }),
          ],
        }),
        // Shadow host with no text ensures flat-tree walk runs
        el("X-EMPTY", { shadowRoot: { mode: "open", childNodes: [] } }),
      ],
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(false);
    expect(res.text).toContain("Hello world");
    expect(res.text).toContain("A\tB");
    expect(res.text).toContain("x   y\n  z");
    expect(res.text).toContain("UPPER");
    expect(res.text).not.toContain("vis-hidden");
    expect(res.text).toContain("vis-shown");
  });

  it("uses native fast path in buildTextWaitExpression and falls back to flat-tree walk with overflow handling", () => {
    // Native fast path matches immediately even with shadow root present.
    const nativeHitBody = el("BODY", {
      innerText: "line1\nTarget Token\nline3",
      childNodes: [el("X-HOST", { shadowRoot: { mode: "open", childNodes: [text("Other")] } })],
    });
    expect(runScript(buildTextWaitExpression("Target Token"), nativeHitBody)).toEqual({
      matched: true,
      snippet: "Target Token",
      matchOffset: 0,
      matchLength: 12,
      contextComplete: true,
      overflow: false,
    });

    // Native misses -> flat-tree walk finds text in open shadow DOM.
    const shadowHitBody = el("BODY", {
      innerText: "outer only",
      childNodes: [
        el("X-HOST", { shadowRoot: { mode: "open", childNodes: [text("Shadow Ready")] } }),
      ],
    });
    expect(runScript(buildTextWaitExpression("Shadow Ready"), shadowHitBody)).toEqual({
      matched: true,
      snippet: "Shadow Ready",
      matchOffset: 0,
      matchLength: 12,
      contextComplete: true,
      overflow: false,
    });

    // Depth overflow in flat-tree walk (with open shadow root) aborts globally and reports overflow: true.
    let deepShadow: MockNode = el("X-DEEP", {
      shadowRoot: { mode: "open", childNodes: [text("too deep needle")] },
    });
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_DEPTH + 10; i += 1) {
      deepShadow = el("DIV", { childNodes: [deepShadow] });
    }
    const overflowBody = el("BODY", {
      innerText: "",
      childNodes: [deepShadow, text("should never concatenate after overflow")],
    });
    const pageOverflow = runScript(buildPageReadTextExpression(), overflowBody) as {
      text: string;
      overflow: boolean;
    };
    expect(pageOverflow.overflow).toBe(true);
    expect(pageOverflow.text).not.toContain("should never concatenate");

    const waitOverflow = runScript(buildTextWaitExpression("too deep needle"), overflowBody) as {
      matched: boolean;
      overflow: boolean;
    };
    expect(waitOverflow.matched).toBe(false);
    expect(waitOverflow.overflow).toBe(true);
  });

  it("preserves native innerText on deep (>135 levels) and large (>100k nodes) light-DOM pages without shadow roots", () => {
    let deepLight: MockNode = text("deep leaf");
    for (let i = 0; i < 140; i += 1) {
      deepLight = el("DIV", { childNodes: [deepLight] });
    }
    const deepLightBody = el("BODY", {
      innerText: "Visible deep light-DOM page text",
      childNodes: [deepLight],
    });
    expect(runScript(buildPageReadTextExpression(), deepLightBody)).toEqual({
      text: "Visible deep light-DOM page text",
      overflow: false,
    });

    const manyChildren: MockNode[] = new Array(FLAT_DOM_TEXT_MAX_NODES + 5);
    for (let i = 0; i < manyChildren.length; i += 1) {
      manyChildren[i] = el("SPAN", {});
    }
    const largeLightBody = el("BODY", {
      innerText: "Visible large light-DOM page text",
      childNodes: manyChildren,
    });
    expect(runScript(buildPageReadTextExpression(), largeLightBody)).toEqual({
      text: "Visible large light-DOM page text",
      overflow: true,
    });
  });

  it("does not fall through to textContent on shadow-only pages in buildTextWaitExpression", () => {
    const body = el("BODY", {
      innerText: "",
      textContent: "script-needle style-needle hidden-needle",
      childNodes: [
        el("SCRIPT", { childNodes: [text("script-needle")] }),
        el("STYLE", { childNodes: [text("style-needle")] }),
        el("DIV", { style: { display: "none" }, childNodes: [text("hidden-needle")] }),
        el("X-HOST", { shadowRoot: { mode: "open", childNodes: [text("real shadow text")] } }),
      ],
    });
    expect(runScript(buildTextWaitExpression("script-needle"), body)).toEqual({
      matched: false,
      snippet: "",
      overflow: false,
    });
    expect(runScript(buildTextWaitExpression("style-needle"), body)).toEqual({
      matched: false,
      snippet: "",
      overflow: false,
    });
    expect(runScript(buildTextWaitExpression("hidden-needle"), body)).toEqual({
      matched: false,
      snippet: "",
      overflow: false,
    });
    expect(runScript(buildTextWaitExpression("real shadow text"), body)).toEqual({
      matched: true,
      snippet: "real shadow text",
      matchOffset: 0,
      matchLength: 16,
      contextComplete: true,
      overflow: false,
    });
  });

  it("never bypasses slot assignedNodes when a slot-containing wrapper has native innerText", () => {
    const slotted = el("SPAN", { childNodes: [text("Projected Slot Content")] });
    const slot = el("SLOT", {
      assignedNodes: () => [slotted],
      childNodes: [text("Fallback Content")],
    });
    const innerWrapper = el("DIV", {
      innerText: "Fallback Content",
      childNodes: [slot],
    });
    const host = el("X-SLOT-HOST", {
      innerText: "Host Native Inner",
      childNodes: [slotted],
      shadowRoot: { mode: "open", childNodes: [innerWrapper] },
    });
    const res = runScript(buildPageReadTextExpression(), host) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(false);
    expect(res.text).toContain("Projected Slot Content");
    expect(res.text).not.toContain("Fallback Content");
    expect(res.text).not.toContain("Host Native Inner");

    // Light-DOM wrapper around a <slot> with no shadow root also reaches assignedNodes().
    const lightWrapper = el("DIV", {
      innerText: "Wrong Light Wrapper",
      childNodes: [
        el("SLOT", {
          assignedNodes: () => [el("SPAN", { childNodes: [text("Light Assigned")] })],
          childNodes: [text("Wrong Light Fallback")],
        }),
      ],
    });
    const lightRes = runScript(buildPageReadTextExpression(), lightWrapper) as {
      text: string;
      overflow: boolean;
    };
    expect(lightRes.overflow).toBe(false);
    expect(lightRes.text).toContain("Light Assigned");
    expect(lightRes.text).not.toContain("Wrong Light Wrapper");
    expect(lightRes.text).not.toContain("Wrong Light Fallback");
  });

  it("skips sensitive input descendants silently during page/container walks while redacting direct targets", () => {
    const container = el("FORM", {
      childNodes: [
        el("LABEL", { childNodes: [text("Password")] }),
        el("INPUT", { attributes: { type: "password" }, value: "super-secret" }),
        el("X-EMPTY", { shadowRoot: { mode: "open", childNodes: [] } }),
      ],
    });
    const pageRes = runScript(buildPageReadTextExpression(), container) as {
      text: string;
      overflow: boolean;
    };
    expect(pageRes.overflow).toBe(false);
    expect(pageRes.text).toContain("Password");
    expect(pageRes.text).not.toContain("[REDACTED]");
    expect(pageRes.text).not.toContain("super-secret");

    const fnDecl = buildReadNodeTextFunction("[REDACTED]");
    expect(runNodeFn(fnDecl, container)).toEqual({
      text: "Password",
      overflow: false,
    });
    expect(
      runNodeFn(fnDecl, el("INPUT", { attributes: { type: "password" }, value: "super-secret" })),
    ).toEqual({
      text: "[REDACTED]",
      overflow: false,
    });
  });

  it("collapses whitespace when white-space is reset to normal or nowrap inside <pre>", () => {
    const body = el("BODY", {
      childNodes: [
        el("PRE", {
          childNodes: [
            el("SPAN", {
              style: { whiteSpace: "normal" },
              childNodes: [text("  a   b  ")],
            }),
          ],
        }),
        el("PRE", {
          childNodes: [
            el("SPAN", {
              style: { whiteSpace: "nowrap" },
              childNodes: [text("  c   d  ")],
            }),
          ],
        }),
        el("PRE", {
          style: { whiteSpace: "normal" },
          childNodes: [text("  e   f  ")],
        }),
        el("X-EMPTY", { shadowRoot: { mode: "open", childNodes: [] } }),
      ],
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(false);
    expect(res.text).toContain("a b");
    expect(res.text).not.toContain("a   b");
    expect(res.text).toContain("c d");
    expect(res.text).not.toContain("c   d");
    expect(res.text).toContain("e f");
    expect(res.text).not.toContain("e   f");
  });

  it("never leaks sensitive <select> option text via native innerText in page reads or text waits", () => {
    const selectOnlyBody = el("BODY", {
      innerText: "SECRET123",
      childNodes: [
        el("SELECT", {
          attributes: { autocomplete: "cc-exp" },
          childNodes: [el("OPTION", { childNodes: [text("SECRET123")] })],
        }),
      ],
    });
    expect(runScript(buildPageReadTextExpression(), selectOnlyBody)).toEqual({
      text: "",
      overflow: false,
    });
    expect(runScript(buildTextWaitExpression("SECRET123"), selectOnlyBody)).toEqual({
      matched: false,
      snippet: "",
      overflow: false,
    });

    const mixedBody = el("BODY", {
      innerText: "Card Expiry\nSECRET123",
      childNodes: [
        el("LABEL", { childNodes: [text("Card Expiry")] }),
        el("SELECT", {
          attributes: { autocomplete: "current-password" },
          childNodes: [el("OPTION", { childNodes: [text("SECRET123")] })],
        }),
      ],
    });
    const mixedRead = runScript(buildPageReadTextExpression(), mixedBody) as {
      text: string;
      overflow: boolean;
    };
    expect(mixedRead.overflow).toBe(false);
    expect(mixedRead.text).toContain("Card Expiry");
    expect(mixedRead.text).not.toContain("SECRET123");
    expect(runScript(buildTextWaitExpression("SECRET123"), mixedBody)).toEqual({
      matched: false,
      snippet: "",
      overflow: false,
    });
    expect(runScript(buildTextWaitExpression("Card Expiry"), mixedBody)).toMatchObject({
      matched: true,
      snippet: "Card Expiry",
      overflow: false,
    });
  });

  it("makes zero getComputedStyle calls during the mark pass on a 15,000-element light-DOM page", () => {
    const children: MockNode[] = new Array(15_000);
    for (let i = 0; i < children.length; i += 1) {
      children[i] = el("DIV", { childNodes: [el("SPAN", {})] });
    }
    const largeLightBody = el("BODY", {
      innerText: "Plain 15k light-DOM page",
      childNodes: children,
    });

    let gcsCalls = 0;
    const throwingGcs = () => {
      gcsCalls += 1;
      throw new Error("getComputedStyle must not be called in mark pass");
    };

    const runWithGcs = (expr: string) => {
      const fn = globalThis.Function(
        "document",
        "getComputedStyle",
        `return (${expr});`,
      ) as (doc: unknown, gcs: unknown) => unknown;
      return fn({ body: largeLightBody, documentElement: largeLightBody }, throwingGcs);
    };

    expect(runWithGcs(buildPageReadTextExpression())).toEqual({
      text: "Plain 15k light-DOM page",
      overflow: false,
    });
    expect(gcsCalls).toBe(0);

    expect(runWithGcs(buildTextWaitExpression("Plain 15k"))).toMatchObject({
      matched: true,
      snippet: "Plain 15k light-DOM page",
      overflow: false,
    });
    expect(gcsCalls).toBe(0);
  });

  it("does not leak overlay text when markOverflow triggers", () => {
    const spanCount = FLAT_DOM_TEXT_MAX_NODES + 5;
    const startChildren: MockNode[] = [
      el("DIV", { innerText: "Clean Start", childNodes: [text("Clean Start")] }),
      el("AGY-CHROME-OVERLAY", {
        innerText: "OVERLAY_SECRET_START",
        childNodes: [text("OVERLAY_SECRET_START")],
      }),
    ];
    for (let i = 0; i < spanCount; i += 1) {
      startChildren.push(el("SPAN", {}));
    }
    const startOverlayBody = el("BODY", {
      innerText: "Clean Start\nOVERLAY_SECRET_START",
      childNodes: startChildren,
    });
    const startRes = runScript(buildPageReadTextExpression(), startOverlayBody) as {
      text: string;
      overflow: boolean;
    };
    expect(startRes.overflow).toBe(true);
    expect(startRes.text).toContain("Clean Start");
    expect(startRes.text).not.toContain("OVERLAY_SECRET_START");

    const endChildren: MockNode[] = [
      el("DIV", { innerText: "Clean End", childNodes: [text("Clean End")] }),
    ];
    for (let i = 0; i < spanCount; i += 1) {
      endChildren.push(el("SPAN", {}));
    }
    endChildren.push(
      el("DIV", {
        attributes: { "data-agy-overlay": "1" },
        innerText: "OVERLAY_SECRET_END",
        childNodes: [text("OVERLAY_SECRET_END")],
      }),
    );
    const endOverlayBody = el("BODY", {
      innerText: "Clean End\nOVERLAY_SECRET_END",
      childNodes: endChildren,
    });
    const endRes = runScript(buildPageReadTextExpression(), endOverlayBody) as {
      text: string;
      overflow: boolean;
    };
    expect(endRes.overflow).toBe(true);
    expect(endRes.text).toContain("Clean End");
    expect(endRes.text).not.toContain("OVERLAY_SECRET_END");
  });

  it("does not leak sensitive <select> text when markOverflow triggers", () => {
    const children: MockNode[] = [
      el("DIV", { innerText: "Clean Content", childNodes: [text("Clean Content")] }),
      el("SELECT", {
        attributes: { autocomplete: "cc-exp" },
        childNodes: [el("OPTION", { childNodes: [text("CC_EXP_SECRET")] })],
      }),
    ];
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_NODES + 5; i += 1) {
      children.push(el("SPAN", {}));
    }
    const body = el("BODY", {
      innerText: "Clean Content\nCC_EXP_SECRET",
      childNodes: children,
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(true);
    expect(res.text).toContain("Clean Content");
    expect(res.text).not.toContain("CC_EXP_SECRET");
  });

  it("does not leak late sensitive <select> placed after MAX_NODES + 5 spans when markOverflow triggers", () => {
    const lateSelect = el("SELECT", {
      attributes: { autocomplete: "cc-exp" },
      childNodes: [el("OPTION", { childNodes: [text("CC_SECRET_END")] })],
    });
    const children: MockNode[] = [
      el("DIV", { innerText: "Clean Prefix", childNodes: [text("Clean Prefix")] }),
    ];
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_NODES + 5; i += 1) {
      children.push(el("SPAN", {}));
    }
    children.push(lateSelect);
    const body = el("BODY", {
      innerText: "Clean Prefix\nCC_SECRET_END",
      childNodes: children,
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel === "select[autocomplete]" ? [lateSelect] : []),
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(true);
    expect(res.text).toContain("Clean Prefix");
    expect(res.text).not.toContain("CC_SECRET_END");
  });

  it("does not leak nested [data-agy-overlay='1'] placed after MAX_NODES + 5 spans when markOverflow triggers", () => {
    const nestedOverlay = el("DIV", {
      attributes: { "data-agy-overlay": "1" },
      innerText: "NESTED_OVERLAY_SECRET",
      childNodes: [text("NESTED_OVERLAY_SECRET")],
    });
    const children: MockNode[] = [
      el("DIV", { innerText: "Clean Prefix", childNodes: [text("Clean Prefix")] }),
    ];
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_NODES + 5; i += 1) {
      children.push(el("SPAN", {}));
    }
    children.push(el("DIV", { childNodes: [nestedOverlay] }));
    const body = el("BODY", {
      innerText: "Clean Prefix\nNESTED_OVERLAY_SECRET",
      childNodes: children,
      querySelector: (sel: string) =>
        sel.includes("data-agy-overlay") ? nestedOverlay : null,
      querySelectorAll: () => [],
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(true);
    expect(res.text).toContain("Clean Prefix");
    expect(res.text).not.toContain("NESTED_OVERLAY_SECRET");
  });

  it("never matches AGY-CHROME-OVERLAY text in buildTextWaitExpression native fast path", () => {
    const overlay = el("AGY-CHROME-OVERLAY", {
      innerText: "OVERLAY_TEXT",
      childNodes: [text("OVERLAY_TEXT")],
    });
    const bodyNoQs = el("BODY", {
      innerText: "Page Body\nOVERLAY_TEXT",
      childNodes: [
        el("DIV", { innerText: "Page Body", childNodes: [text("Page Body")] }),
        overlay,
      ],
    });
    expect(runScript(buildTextWaitExpression("OVERLAY_TEXT"), bodyNoQs)).toMatchObject({
      matched: false,
    });

    const bodyWithQs = el("BODY", {
      innerText: "Page Body\nOVERLAY_TEXT",
      childNodes: [
        el("DIV", { innerText: "Page Body", childNodes: [text("Page Body")] }),
        overlay,
      ],
      querySelector: (sel: string) =>
        sel.includes("agy-chrome-overlay") ? overlay : null,
      querySelectorAll: () => [],
    });
    expect(runScript(buildTextWaitExpression("OVERLAY_TEXT"), bodyWithQs)).toMatchObject({
      matched: false,
    });
  });

  it("grants walkNode a fresh time budget after markOverflow times out on overlay", () => {
    const origNow = performance.now.bind(performance);
    let calls = 0;
    performance.now = () => {
      calls += 1;
      // Call 1: startMs = 0; Call 2: 10; Call 3: 200 -> markOverflow (>= 150ms)
      // Call 4: walkStartMs = 200; Calls 5+: 210, 220, ... (< 200 + 150ms)
      if (calls <= 1) return 0;
      if (calls === 2) return 10;
      if (calls === 3) return 200;
      return 200 + (calls - 3) * 10;
    };
    try {
      const body = el("BODY", {
        innerText: "Clean After Timeout\nOVERLAY_TIMEOUT_SECRET",
        childNodes: [
          el("DIV", {
            innerText: "Clean After Timeout",
            childNodes: [text("Clean After Timeout")],
          }),
          el("DIV", { childNodes: [el("SPAN", {})] }),
          el("AGY-CHROME-OVERLAY", {
            innerText: "OVERLAY_TIMEOUT_SECRET",
            childNodes: [text("OVERLAY_TIMEOUT_SECRET")],
          }),
        ],
      });
      const res = runScript(buildPageReadTextExpression(), body) as {
        text: string;
        overflow: boolean;
      };
      expect(res.overflow).toBe(true);
      expect(res.text).toContain("Clean After Timeout");
      expect(res.text).not.toContain("OVERLAY_TIMEOUT_SECRET");
    } finally {
      performance.now = origNow;
    }
  });

  it("Slice C: validates composed modal ancestry, handles 0x0 MD-DIALOG host, stacked modals, shared deadline, and read_text native overflow fallback", () => {
    // 1. display:none modal, hidden ancestor, overlay ancestor are all rejected by collectActiveModalTargets.
    const hiddenModal = el("DIALOG", {
      attributes: { open: "" },
      style: { display: "none" },
      childNodes: [text("HIDDEN_MODAL_NEEDLE")],
    });
    const hiddenAncestor = el("DIV", {
      attributes: { hidden: "" },
    });
    const insideHiddenAncestor = el("DIALOG", {
      attributes: { open: "" },
      parentNode: hiddenAncestor,
      childNodes: [text("HIDDEN_ANCESTOR_NEEDLE")],
    });
    hiddenAncestor.childNodes = [insideHiddenAncestor];

    const overlayAncestor = el("AGY-CHROME-OVERLAY", {});
    const insideOverlay = el("DIALOG", {
      attributes: { open: "" },
      parentNode: overlayAncestor,
      childNodes: [text("OVERLAY_ANCESTOR_NEEDLE")],
    });
    overlayAncestor.childNodes = [insideOverlay];

    const blockedBody = el("BODY", {
      innerText: "Normal text",
      childNodes: [hiddenModal, hiddenAncestor, overlayAncestor],
      querySelectorAll: (sel: string) =>
        sel.includes("dialog[open]") ? [hiddenModal, insideHiddenAncestor, insideOverlay] : [],
      querySelector: (sel: string) => (sel.includes("agy-chrome-overlay") ? overlayAncestor : null),
    });
    expect(runScript(buildTextWaitExpression("HIDDEN_MODAL_NEEDLE"), blockedBody)).toMatchObject({
      matched: false,
    });
    expect(runScript(buildTextWaitExpression("HIDDEN_ANCESTOR_NEEDLE"), blockedBody)).toMatchObject({
      matched: false,
    });
    expect(runScript(buildTextWaitExpression("OVERLAY_ANCESTOR_NEEDLE"), blockedBody)).toMatchObject({
      matched: false,
    });

    // 2. 0x0 display:contents MD-DIALOG host targets its rendered inner DIALOG[open].
    const mdDialog = el("MD-DIALOG", {
      attributes: { open: "" },
      style: { display: "contents" },
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    });
    const innerOpenDialog = el("DIALOG", {
      attributes: { open: "" },
      childNodes: [text("Manage sessions")],
      getBoundingClientRect: () => ({ width: 420, height: 300 }),
      checkVisibility: () => true,
    });
    const mdShadow = {
      mode: "open",
      nodeType: 11,
      host: mdDialog,
      childNodes: [innerOpenDialog],
      querySelector: (sel: string) => (sel === "dialog[open]" ? innerOpenDialog : null),
      querySelectorAll: (sel: string) => (sel.includes("dialog[open]") ? [innerOpenDialog] : []),
    };
    innerOpenDialog.parentNode = mdShadow;
    mdDialog.shadowRoot = mdShadow;

    const mdBody = el("BODY", {
      innerText: "Notebook background",
      childNodes: [mdDialog],
      querySelectorAll: (sel: string) => (sel === "*" ? [mdDialog] : []),
      querySelector: () => null,
    });
    mdDialog.parentNode = mdBody;
    expect(runScript(buildTextWaitExpression("Manage sessions"), mdBody)).toMatchObject({
      matched: true,
      snippet: "Manage sessions",
      overflow: false,
    });

    // 3. Stacked modals: needle in second modal still matches.
    const modal1 = el("DIV", {
      attributes: { role: "dialog" },
      childNodes: [text("First modal")],
    });
    const modal2 = el("DIV", {
      attributes: { role: "alertdialog" },
      childNodes: [text("Second stacked modal target")],
    });
    const stackedBody = el("BODY", {
      innerText: "",
      childNodes: [modal1, modal2],
      querySelectorAll: (sel: string) =>
        sel.includes("dialog[open]") ? [modal1, modal2] : [],
      querySelector: () => null,
    });
    modal1.parentNode = stackedBody;
    modal2.parentNode = stackedBody;
    expect(runScript(buildTextWaitExpression("Second stacked modal target"), stackedBody)).toMatchObject({
      matched: true,
      snippet: "Second stacked modal target",
      overflow: false,
    });

    // 4. Modal phase timeout does NOT starve full-page fallback; fallback failing its own budget returns overflow: true.
    const origNow = performance.now.bind(performance);
    let tick = 0;
    performance.now = () => {
      tick += 1;
      // Call 1 sets modalDeadlineMs = 0 + 50; call 2 exceeds modalDeadlineMs (200 >= 50).
      // Fallback starts at 200 (markDeadlineMs = 350); subsequent calls return 200 so fallback completes.
      return tick === 1 ? 0 : 200;
    };
    try {
      const deadlineBody = el("BODY", {
        innerText: "",
        childNodes: [modal1],
        querySelectorAll: (sel: string) => (sel.includes("dialog[open]") ? [modal1] : []),
        querySelector: () => null,
      });
      expect(runScript(buildTextWaitExpression("Missing Needle"), deadlineBody)).toEqual({
        matched: false,
        snippet: "",
        overflow: false,
      });
    } finally {
      performance.now = origNow;
    }

    let fbTick = 0;
    performance.now = () => {
      fbTick += 1;
      // Exceed both modal deadline AND fallback mark+walk deadlines monotonically.
      return fbTick * 200;
    };
    try {
      const slowFallbackBody = el("BODY", {
        innerText: "",
        childNodes: [el("X-HOST", { shadowRoot: { mode: "open", childNodes: [text("Later")] } })],
        querySelectorAll: () => [],
        querySelector: () => null,
      });
      expect(runScript(buildTextWaitExpression("Missing Needle"), slowFallbackBody)).toEqual({
        matched: false,
        snippet: "",
        overflow: true,
      });
    } finally {
      performance.now = origNow;
    }

    // 5. Large page with a shadow child beyond MAX_NODES: read_text preserves light-DOM innerText
    // when zero shadow text was reached (marked overflow: true), while buildTextWaitExpression never
    // falls back to native innerText.
    const manyKids: MockNode[] = [
      el("DIV", { innerText: "Head", childNodes: [text("Head")] }),
    ];
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_NODES + 5; i++) {
      manyKids.push(el("SPAN", {}));
    }
    const tailShadow = el("MY-FOOTER", {
      shadowRoot: { mode: "open", childNodes: [text("Shadow Footer")] },
    });
    manyKids.push(tailShadow);
    const nativeBodyText = `Head ${"A".repeat(500)}`;
    const largeShadowBody = el("BODY", {
      innerText: nativeBodyText,
      childNodes: manyKids,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const readRes = runScript(buildPageReadTextExpression(), largeShadowBody) as {
      text: string;
      overflow: boolean;
    };
    expect(readRes.overflow).toBe(true);
    expect(readRes.text).toContain("Head");
    expect(readRes.text).toBe(nativeBodyText);

    const waitRes = runScript(buildTextWaitExpression("Shadow Footer"), largeShadowBody) as {
      matched: boolean;
      overflow: boolean;
    };
    expect(waitRes.overflow).toBe(true);
    expect(waitRes.matched).toBe(false);
  });

  it("handles open vs closed <dialog popover> across read, wait, and fallback overlay/select scans", () => {
    const openPopover = el("DIALOG", {
      attributes: { popover: "auto" },
      style: { display: "block" },
      childNodes: [text("Visible Popover Text")],
    });
    const closedPopover = el("DIALOG", {
      attributes: { popover: "auto" },
      style: { display: "none" },
      childNodes: [text("Hidden Closed Popover")],
    });
    const shadowMarker = el("X-MARKER", { shadowRoot: { mode: "open", childNodes: [] } });
    const body = el("BODY", {
      innerText: "",
      childNodes: [openPopover, closedPopover, shadowMarker],
    });
    const readRes = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(readRes.overflow).toBe(false);
    expect(readRes.text).toContain("Visible Popover Text");
    expect(readRes.text).not.toContain("Hidden Closed Popover");

    expect(runScript(buildTextWaitExpression("Visible Popover Text"), body)).toMatchObject({
      matched: true,
      snippet: "Visible Popover Text",
      overflow: false,
    });
    expect(runScript(buildTextWaitExpression("Hidden Closed Popover"), body)).toMatchObject({
      matched: false,
      overflow: false,
    });

    // Fallback DFS loops in hasOverlay and hasSensitiveSelect (no querySelector/querySelectorAll)
    // must enter <dialog popover> so overlays and sensitive selects inside it fail closed.
    const popoverWithOverlay = el("DIALOG", {
      attributes: { popover: "auto" },
      style: { display: "block" },
      childNodes: [
        el("AGY-CHROME-OVERLAY", { childNodes: [text("POPOVER_OVERLAY_SECRET")] }),
      ],
    });
    const overlayBody = el("BODY", {
      innerText: "POPOVER_OVERLAY_SECRET",
      childNodes: [popoverWithOverlay],
    });
    expect(runScript(buildTextWaitExpression("POPOVER_OVERLAY_SECRET"), overlayBody)).toMatchObject({
      matched: false,
    });

    const popoverWithSecretSelect = el("DIALOG", {
      attributes: { popover: "auto" },
      style: { display: "block" },
      childNodes: [
        el("SELECT", {
          attributes: { autocomplete: "cc-number" },
          childNodes: [el("OPTION", { childNodes: [text("4111-SECRET")] })],
        }),
      ],
    });
    const selectBody = el("BODY", {
      innerText: "4111-SECRET",
      childNodes: [popoverWithSecretSelect],
    });
    expect(runScript(buildTextWaitExpression("4111-SECRET"), selectBody)).toMatchObject({
      matched: false,
    });
  });

  it("does not let modal scan overflow or >32 modal candidates poison present:false full-page waits", () => {
    const modals: MockNode[] = [];
    for (let i = 0; i < 40; i += 1) {
      modals.push(
        el("DIV", {
          attributes: { role: "dialog" },
          childNodes: [text(`Modal ${i}`)],
        }),
      );
    }
    const over50k = new Array<MockNode>(50_005);
    for (let i = 0; i < over50k.length; i += 1) {
      over50k[i] = el("SPAN", {});
    }
    const allEls = [...modals, ...over50k];
    const body = el("BODY", {
      innerText: "",
      childNodes: modals,
      querySelectorAll: (sel: string) => {
        if (sel.includes("dialog[open]")) return modals;
        if (sel === "*") return allEls;
        return [];
      },
      querySelector: () => null,
    });
    for (const m of modals) m.parentNode = body;

    expect(runScript(buildTextWaitExpression("Definitely Absent"), body)).toEqual({
      matched: false,
      snippet: "",
      overflow: false,
    });
  });

  it("pops tail-appended modal host ahead of >1,024 earlier shadow hosts", () => {
    const earlierHosts: MockNode[] = [];
    for (let i = 0; i < 1050; i += 1) {
      earlierHosts.push(
        el("EARLY-CARD", {
          shadowRoot: {
            mode: "open",
            nodeType: 11,
            childNodes: [el("SPAN", { childNodes: [text(`Card ${i}`)] })],
            querySelectorAll: () => [],
          },
        }),
      );
    }
    const innerOpenDialog = el("DIALOG", {
      attributes: { open: "" },
      childNodes: [text("Tail Sessions Dialog")],
      getBoundingClientRect: () => ({ width: 400, height: 300 }),
      checkVisibility: () => true,
    });
    const tailModalHost = el("MD-DIALOG", {
      attributes: { open: "" },
      style: { display: "contents" },
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    });
    const tailSr = {
      mode: "open",
      nodeType: 11,
      host: tailModalHost,
      childNodes: [innerOpenDialog],
      querySelector: (sel: string) => (sel === "dialog[open]" ? innerOpenDialog : null),
      querySelectorAll: (sel: string) => (sel.includes("dialog[open]") ? [innerOpenDialog] : []),
    };
    innerOpenDialog.parentNode = tailSr;
    tailModalHost.shadowRoot = tailSr;

    const allEls = [...earlierHosts, tailModalHost];
    const body = el("BODY", {
      innerText: "Background page",
      childNodes: allEls,
      querySelectorAll: (sel: string) => (sel === "*" ? allEls : []),
      querySelector: () => null,
    });
    for (const h of allEls) h.parentNode = body;

    expect(runScript(buildTextWaitExpression("Tail Sessions Dialog"), body)).toMatchObject({
      matched: true,
      snippet: "Tail Sessions Dialog",
      overflow: false,
    });
  });

  it("reserves fresh full-page walk budget after modal scan/markOverflow for non-modal shadow text", () => {
    const origNow = performance.now.bind(performance);
    let calls = 0;
    performance.now = () => {
      calls += 1;
      // Call 1: modalDeadlineMs = 0 + 50
      // Call 2: inside collectActiveModalTargets -> 60 (>= 50, exits modal phase immediately)
      // Call 3: fallback startMs = 60 -> markDeadlineMs = 210
      // Call 4+: inside fallback mark/walk -> 70 (< 210, completes cleanly)
      if (calls === 1) return 0;
      if (calls === 2) return 60;
      if (calls === 3) return 60;
      return 70;
    };
    try {
      const shadowHost = el("MY-TOAST", {
        shadowRoot: {
          mode: "open",
          nodeType: 11,
          childNodes: [text("Non-modal Shadow Toast")],
        },
      });
      const body = el("BODY", {
        innerText: "Light only",
        childNodes: [shadowHost],
        querySelectorAll: () => [],
        querySelector: () => null,
      });
      expect(runScript(buildTextWaitExpression("Non-modal Shadow Toast"), body)).toEqual({
        matched: true,
        snippet: "Non-modal Shadow Toast",
        matchOffset: 0,
        matchLength: 22,
        contextComplete: true,
        overflow: false,
      });
    } finally {
      performance.now = origNow;
    }
  });

  it("caps native overflow fallback safely at MAX_CHARS without splitting surrogate pairs or dropping open-shadow text", () => {
    // 1. Light-only overflow with a surrogate pair straddling MAX_CHARS boundary.
    const prefix = "a".repeat(FLAT_DOM_TEXT_MAX_CHARS - 1);
    const hugeNative = `${prefix}\uD83D\uDE00TAIL_AFTER_CAP`;
    const manyLight: MockNode[] = new Array(FLAT_DOM_TEXT_MAX_NODES + 5);
    for (let i = 0; i < manyLight.length; i += 1) {
      manyLight[i] = el("SPAN", {});
    }
    const cappedBody = el("BODY", {
      innerText: hugeNative,
      childNodes: manyLight,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const cappedRes = runScript(buildPageReadTextExpression(), cappedBody) as {
      text: string;
      overflow: boolean;
    };
    expect(cappedRes.overflow).toBe(true);
    expect(cappedRes.text.length).toBe(FLAT_DOM_TEXT_MAX_CHARS - 1);
    const lastCode = cappedRes.text.charCodeAt(cappedRes.text.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);

    // 2. Open-shadow host present before overflow spans: read_text preserves walked open-shadow text instead of native innerText.
    const headShadow = el("MY-MODAL", {
      shadowRoot: { mode: "open", childNodes: [text("OPEN_SHADOW_TEXT")] },
    });
    const shadowOverflowKids: MockNode[] = [headShadow];
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_NODES + 5; i += 1) {
      shadowOverflowKids.push(el("SPAN", {}));
    }
    const longerLightNative = `LIGHT_ONLY_${"X".repeat(500)}`;
    const shadowBody = el("BODY", {
      innerText: longerLightNative,
      childNodes: shadowOverflowKids,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const shadowRes = runScript(buildPageReadTextExpression(), shadowBody) as {
      text: string;
      overflow: boolean;
    };
    expect(shadowRes.overflow).toBe(true);
    expect(shadowRes.text).toContain("OPEN_SHADOW_TEXT");
    expect(shadowRes.text).not.toBe(longerLightNative);
  });

  it("enforces MAX_CHARS on native read fast paths while preserving full-text wait matching", () => {
    const prefix = "a".repeat(FLAT_DOM_TEXT_MAX_CHARS - 1);
    const oversizedWithSurrogate = `${prefix}\uD83D\uDE00NEEDLE_PAST_CAP`;

    const fnDecl = buildReadNodeTextFunction("[REDACTED]");

    // 1. Targeted control fast path (INPUT).
    const inputRes = runNodeFn(
      fnDecl,
      el("INPUT", { attributes: { type: "text" }, value: oversizedWithSurrogate }),
    ) as { text: string; overflow: boolean };
    expect(inputRes.overflow).toBe(true);
    expect(inputRes.text.length).toBe(FLAT_DOM_TEXT_MAX_CHARS - 1);
    const inputLast = inputRes.text.charCodeAt(inputRes.text.length - 1);
    expect(inputLast >= 0xd800 && inputLast <= 0xdbff).toBe(false);

    // 2. No-children fallback fast path.
    const leafRes = runNodeFn(
      fnDecl,
      el("DIV", { innerText: oversizedWithSurrogate }),
    ) as { text: string; overflow: boolean };
    expect(leafRes.overflow).toBe(true);
    expect(leafRes.text.length).toBe(FLAT_DOM_TEXT_MAX_CHARS - 1);
    const leafLast = leafRes.text.charCodeAt(leafRes.text.length - 1);
    expect(leafLast >= 0xd800 && leafLast <= 0xdbff).toBe(false);

    // 3. !markOverflow && !rootNeedsWalk native innerText fast path.
    const plainBody = el("BODY", {
      innerText: oversizedWithSurrogate,
      childNodes: [el("DIV", {})],
    });
    const pageRes = runScript(buildPageReadTextExpression(), plainBody) as {
      text: string;
      overflow: boolean;
    };
    expect(pageRes.overflow).toBe(true);
    expect(pageRes.text.length).toBe(FLAT_DOM_TEXT_MAX_CHARS - 1);
    const pageLast = pageRes.text.charCodeAt(pageRes.text.length - 1);
    expect(pageLast >= 0xd800 && pageLast <= 0xdbff).toBe(false);

    // 4. buildTextWaitExpression still matches past MAX_CHARS (both nativeFull and extractFlatDomText fast path).
    expect(runScript(buildTextWaitExpression("NEEDLE_PAST_CAP"), plainBody)).toMatchObject({
      matched: true,
      overflow: false,
    });

    const modalPastCap = el("DIALOG", {
      attributes: { open: "" },
      innerText: oversizedWithSurrogate,
    });
    const modalBody = el("BODY", {
      innerText: "Light without needle",
      childNodes: [modalPastCap],
      querySelectorAll: (sel: string) => (sel.includes("dialog[open]") ? [modalPastCap] : []),
      querySelector: () => null,
    });
    modalPastCap.parentNode = modalBody;
    expect(runScript(buildTextWaitExpression("NEEDLE_PAST_CAP"), modalBody)).toMatchObject({
      matched: true,
      overflow: false,
    });
  });

  it("combines open-shadow text with light-DOM innerText on markOverflow without duplicating light content", () => {
    const headShadow = el("MY-MODAL", {
      shadowRoot: { mode: "open", childNodes: [text("OPEN_SHADOW_TEXT")] },
    });
    const kids: MockNode[] = [headShadow];
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_NODES + 5; i += 1) {
      kids.push(el("SPAN", {}));
    }
    const lightText = "LIGHT_DOM_CONTENT_VISIBLE";
    const body = el("BODY", {
      innerText: lightText,
      childNodes: kids,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(true);
    expect(res.text).toContain("OPEN_SHADOW_TEXT");
    expect(res.text).toContain(lightText);

    // Combined overflow past MAX_CHARS with surrogate pair straddling the boundary.
    const walkedPrefix = "OPEN_SHADOW_TEXT";
    const padLen = FLAT_DOM_TEXT_MAX_CHARS - walkedPrefix.length - 2; // accounts for "\n" separator
    const hugeLight = `${"L".repeat(padLen)}\uD83D\uDE00TRUNCATED_TAIL`;
    const hugeBody = el("BODY", {
      innerText: hugeLight,
      childNodes: kids,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const hugeRes = runScript(buildPageReadTextExpression(), hugeBody) as {
      text: string;
      overflow: boolean;
    };
    expect(hugeRes.overflow).toBe(true);
    expect(hugeRes.text).toContain("OPEN_SHADOW_TEXT");
    expect(hugeRes.text.length).toBe(FLAT_DOM_TEXT_MAX_CHARS - 1);
    const lastCode = hugeRes.text.charCodeAt(hugeRes.text.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
  });

  it("refreshes walk budget after modal timeout and fallback markOverflow", () => {
    const origNow = performance.now.bind(performance);
    let calls = 0;
    performance.now = () => {
      calls += 1;
      // Call 1: modalDeadlineMs = 0 + 50
      // Call 2: collectActiveModalTargets -> 60 (>= 50, exits modal phase)
      // Call 3: fallback startMs = 60 -> markDeadlineMs = 210
      // Call 4: mark loop iter 1 (body) -> 70 (< 210)
      // Call 5: mark loop iter 2 (shadowHost) -> 250 (>= 210, forces actual markOverflow)
      // Call 6: refreshed walkDeadlineMs = 250 + 150 = 400
      // Calls 7+: walkNode checks -> 260 (< 400, completes cleanly)
      if (calls === 1) return 0;
      if (calls === 2) return 60;
      if (calls === 3) return 60;
      if (calls === 4) return 70;
      if (calls === 5) return 250;
      if (calls === 6) return 250;
      return 260;
    };
    try {
      const shadowHost = el("MY-TOAST", {
        shadowRoot: {
          mode: "open",
          nodeType: 11,
          childNodes: [text("Refreshed Shadow Toast"), el("BR"), text("after")],
        },
      });
      const body = el("BODY", {
        innerText: "Light only",
        childNodes: [shadowHost],
        querySelectorAll: () => [],
        querySelector: () => null,
      });
      expect(runScript(buildTextWaitExpression("Refreshed Shadow Toast"), body)).toEqual({
        matched: true,
        snippet: "Refreshed Shadow Toast",
        matchOffset: 0,
        matchLength: 22,
        contextComplete: true,
        overflow: true,
      });
    } finally {
      performance.now = origNow;
    }
  });

  it("does not duplicate light-DOM prefix or tail when combining shadow text under markOverflow", () => {
    const shadowHost = el("MY-CHIP", {
      shadowRoot: { mode: "open", childNodes: [el("SPAN", { childNodes: [text("CHIP")] })] },
    });
    const slottedLight = el("SPAN", { childNodes: [text("SLOTTED")] });
    const slottedHost = el("MY-CARD", {
      childNodes: [slottedLight],
      shadowRoot: {
        mode: "open",
        childNodes: [
          el("SLOT", { assignedNodes: () => [slottedLight], childNodes: [text("FALLBACK")] }),
        ],
      },
    });
    const kids: MockNode[] = [
      el("DIV", { childNodes: [text("PREFIX")] }),
      shadowHost,
      slottedHost,
      el("DIV", { childNodes: [text("TAIL")] }),
    ];
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_NODES + 5; i += 1) {
      kids.push(el("SPAN", {}));
    }
    const body = el("BODY", {
      innerText: "PREFIX SLOTTED TAIL",
      childNodes: kids,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    const countOf = (needle: string) => res.text.split(needle).length - 1;
    expect(res.overflow).toBe(true);
    expect(countOf("PREFIX")).toBe(1);
    expect(countOf("SLOTTED")).toBe(1);
    expect(countOf("CHIP")).toBe(1);
    expect(countOf("TAIL")).toBe(1);
  });

  it("preserves 1.1M-char light-DOM prefix, shadow chip, and tail under walk overflow without duplicating prefix", () => {
    const largePrefix = `PREFIX_${"P".repeat(1_100_000 - 7)}`;
    const shadowHost = el("MY-CHIP", {
      shadowRoot: { mode: "open", childNodes: [el("SPAN", { childNodes: [text("CHIP")] })] },
    });
    const kids: MockNode[] = [
      el("DIV", { childNodes: [text(largePrefix)] }),
      shadowHost,
      el("DIV", { childNodes: [text("TAIL")] }),
    ];
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_NODES + 5; i += 1) {
      kids.push(el("SPAN", {}));
    }
    const body = el("BODY", {
      innerText: `${largePrefix}\nTAIL`,
      childNodes: kids,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(true);
    expect(res.text.length).toBeLessThanOrEqual(FLAT_DOM_TEXT_MAX_CHARS);
    expect(res.text.split("PREFIX_").length - 1).toBe(1);
    expect(res.text.split("CHIP").length - 1).toBe(1);
    expect(res.text.split("TAIL").length - 1).toBe(1);
  });

  it("keeps early shadow text inside default and max UTF-8 output caps under overflow", () => {
    for (const trailingLen of [70_000, 1_100_000]) {
      const chipHost = el("MY-CHIP", {
        shadowRoot: { mode: "open", childNodes: [text("CHIP")] },
      });
      let deep: MockNode = el("DIV", { childNodes: [text("DEEP")] });
      for (let i = 0; i < FLAT_DOM_TEXT_MAX_DEPTH + 5; i += 1) {
        deep = el("DIV", { childNodes: [deep] });
      }
      const trailing = `TAIL_${"T".repeat(trailingLen - 5)}`;
      const body = el("BODY", {
        innerText: `HEAD ${trailing}`,
        childNodes: [el("DIV", { childNodes: [text("HEAD")] }), chipHost, deep],
        querySelector: () => null,
        querySelectorAll: () => [],
      });
      const res = runScript(buildPageReadTextExpression(), body) as {
        text: string;
        overflow: boolean;
      };
      expect(res.overflow).toBe(true);
      expect(res.text.split("HEAD").length - 1).toBe(1);
      expect(res.text.split("CHIP").length - 1).toBe(1);
      expect(res.text.indexOf("HEAD")).toBeLessThan(res.text.indexOf("CHIP"));
      expect(res.text.indexOf("CHIP")).toBeLessThan(res.text.indexOf("TAIL_"));

      const defaultWrapped = wrapUntrustedContent("https://example.com", res.text, { maxBytes: 65_536 });
      const maxWrapped = wrapUntrustedContent("https://example.com", res.text, { maxBytes: 1_048_576 });
      expect(defaultWrapped.content.content).toContain("CHIP");
      expect(maxWrapped.content.content).toContain("CHIP");
    }
  });

  it("preserves text slotted inside nested shadow components on overflow without duplicating light DOM", () => {
    const innerSpan = el("SPAN", { childNodes: [text("NESTED")] });
    const innerShadowSlot = el("SLOT", { assignedNodes: () => [innerSpan] });
    const innerHost = el("INNER-HOST", {
      childNodes: [innerSpan],
      shadowRoot: { mode: "open", childNodes: [innerShadowSlot] },
    });
    const outerShadowRoot = {
      nodeType: 11,
      childNodes: [el("SPAN", { childNodes: [text("CHIP")] }), innerHost],
    };
    (innerSpan as unknown as { getRootNode?: () => unknown }).getRootNode = () => outerShadowRoot;
    innerHost.parentNode = outerShadowRoot as unknown as MockNode;
    innerSpan.parentNode = innerHost;
    const outerHost = el("OUTER-HOST", {
      shadowRoot: { mode: "open", childNodes: outerShadowRoot.childNodes },
    });
    let deep: MockNode = el("DIV", { childNodes: [text("DEEP")] });
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_DEPTH + 5; i += 1) {
      deep = el("DIV", { childNodes: [deep] });
    }
    const body = el("BODY", {
      innerText: "LIGHT",
      childNodes: [el("DIV", { childNodes: [text("LIGHT")] }), outerHost, deep],
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(true);
    expect(res.text.split("LIGHT").length - 1).toBe(1);
    expect(res.text.split("CHIP").length - 1).toBe(1);
    expect(res.text.split("NESTED").length - 1).toBe(1);
  });

  it("preserves tab separators between adjacent assigned slotted table-cell elements", () => {
    const cellA = el("DIV", { style: { display: "table-cell" }, childNodes: [text("A")] });
    const cellB = el("DIV", { style: { display: "table-cell" }, childNodes: [text("B")] });
    const slot = el("SLOT", { assignedNodes: () => [cellA, cellB] });
    const host = el("TABLE-HOST", {
      childNodes: [cellA, cellB],
      shadowRoot: { mode: "open", childNodes: [slot] },
    });
    const body = el("BODY", { childNodes: [host] });

    expect(runScript(buildPageReadTextExpression(), body)).toEqual({
      text: "A\tB",
      overflow: false,
    });
    expect(runNodeFn(buildReadNodeTextFunction(), host)).toEqual({
      text: "A\tB",
      overflow: false,
    });
    expect(runScript(buildTextWaitExpression("AB"), body)).toMatchObject({
      matched: false,
      overflow: false,
    });
    expect(runScript(buildTextWaitExpression("A\tB"), body)).toMatchObject({
      matched: true,
      overflow: false,
    });
  });

  it("preserves leading indentation on recovered preformatted tail lines after overflow", () => {
    const chipHost = el("MY-CHIP", {
      shadowRoot: { mode: "open", childNodes: [text("CHIP")] },
    });
    let deep: MockNode = el("DIV", { childNodes: [text("DEEP")] });
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_DEPTH + 5; i += 1) {
      deep = el("DIV", { childNodes: [deep] });
    }
    const body = el("BODY", {
      innerText: "HEAD\n    TAIL",
      childNodes: [el("DIV", { childNodes: [text("HEAD")] }), chipHost, deep],
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const res = runScript(buildPageReadTextExpression(), body) as {
      text: string;
      overflow: boolean;
    };
    expect(res.overflow).toBe(true);
    expect(res.text).toBe("HEAD\nCHIP\n    TAIL");
  });

  it("reads root.innerText only once on eligible overflow recovery and skips it on normal shadow walks", () => {
    const chipHost = el("MY-CHIP", {
      shadowRoot: { mode: "open", childNodes: [text("CHIP")] },
    });
    let reads = 0;
    const okBody = el("BODY", { childNodes: [chipHost] });
    Object.defineProperty(okBody, "innerText", {
      get() {
        reads += 1;
        return "CHIP";
      },
      configurable: true,
    });
    expect(runScript(buildPageReadTextExpression(), okBody)).toEqual({
      text: "CHIP",
      overflow: false,
    });
    expect(reads).toBe(0);

    let overflowReads = 0;
    let deep: MockNode = el("DIV", { childNodes: [text("DEEP")] });
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_DEPTH + 5; i += 1) {
      deep = el("DIV", { childNodes: [deep] });
    }
    const ovBody = el("BODY", {
      childNodes: [el("DIV", { childNodes: [text("HEAD\u00a0")] }), chipHost, deep],
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    Object.defineProperty(ovBody, "innerText", {
      get() {
        overflowReads += 1;
        return "HEAD\u00a0\n    TAIL";
      },
      configurable: true,
    });
    const ovRes = runScript(buildPageReadTextExpression(), ovBody) as {
      text: string;
      overflow: boolean;
    };
    expect(ovRes.overflow).toBe(true);
    expect(ovRes.text).toBe("HEAD\u00a0\nCHIP\n    TAIL");
    expect(overflowReads).toBe(1);
  });
});
