import { describe, expect, it } from "vitest";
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
  childNodes?: MockNode[];
  shadowRoot?: { mode?: string; childNodes?: MockNode[] } | null;
  assignedNodes?: () => MockNode[];
  innerText?: string;
  textContent?: string;
  value?: string;
  hidden?: boolean;
  open?: boolean;
  style?: MockStyle;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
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
    expect(result.text).toContain("[REDACTED]");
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

    // Depth overflow aborts globally and reports overflow: true.
    let deep: MockNode = text("too deep needle");
    for (let i = 0; i < FLAT_DOM_TEXT_MAX_DEPTH + 10; i += 1) {
      deep = el("DIV", { childNodes: [deep] });
    }
    const overflowBody = el("BODY", {
      innerText: "",
      childNodes: [deep, text("should never concatenate after overflow")],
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
});
