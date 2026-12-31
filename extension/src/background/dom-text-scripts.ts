/**
 * Pure serialized browser script builders for flat-tree text extraction and
 * text wait evaluation.
 *
 * Leaf module: zero imports (preserves acyclic extension dependency DAG).
 *
 * NOTE: Keep generated scripts and comments strictly free of dynamic code
 * execution constructs forbidden by bundle safety checks.
 */

export const FLAT_DOM_TEXT_MAX_NODES = 100_000;
export const FLAT_DOM_TEXT_MAX_DEPTH = 128;
export const FLAT_DOM_TEXT_MAX_CHARS = 2_097_152;
export const FLAT_DOM_TEXT_MAX_MS = 150;

const SHARED_FLAT_DOM_HELPERS = `
  var MAX_NODES = ${FLAT_DOM_TEXT_MAX_NODES};
  var MAX_DEPTH = ${FLAT_DOM_TEXT_MAX_DEPTH};
  var MAX_CHARS = ${FLAT_DOM_TEXT_MAX_CHARS};
  var MAX_MS = ${FLAT_DOM_TEXT_MAX_MS};

  var SKIPPED_TAGS = {
    SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, TITLE: 1,
    META: 1, LINK: 1, OBJECT: 1, IFRAME: 1, FRAME: 1, DEFS: 1
  };
  var BLOCK_TAGS = {
    ADDRESS: 1, ARTICLE: 1, ASIDE: 1, BLOCKQUOTE: 1, CAPTION: 1, DD: 1,
    DETAILS: 1, DIALOG: 1, DIV: 1, DL: 1, DT: 1, FIELDSET: 1, FIGCAPTION: 1,
    FIGURE: 1, FOOTER: 1, FORM: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1,
    HEADER: 1, HR: 1, LI: 1, MAIN: 1, NAV: 1, OL: 1, P: 1, PRE: 1,
    SECTION: 1, SUMMARY: 1, TABLE: 1, TBODY: 1, TFOOT: 1, THEAD: 1, TR: 1, UL: 1
  };
  var BLOCK_DISPLAYS = {
    block: 1, flex: 1, grid: 1, table: 1, "table-row": 1, "list-item": 1,
    "flow-root": 1, "table-row-group": 1, "table-header-group": 1,
    "table-footer-group": 1, "table-caption": 1
  };

  function nowMs() {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  function getAttr(el, name) {
    if (!el) return "";
    if (typeof el.getAttribute === "function") {
      var v = el.getAttribute(name);
      return v == null ? "" : String(v);
    }
    if (el.attributes && typeof el.attributes === "object" && !Array.isArray(el.attributes)) {
      var av = el.attributes[name];
      return av == null ? "" : String(av);
    }
    return "";
  }

  function hasAttr(el, name) {
    if (!el) return false;
    if (typeof el.hasAttribute === "function") {
      return Boolean(el.hasAttribute(name));
    }
    if (el.attributes && typeof el.attributes === "object" && !Array.isArray(el.attributes)) {
      return name in el.attributes;
    }
    return false;
  }

  function isOverlayEl(el) {
    var tag = String(el.tagName || el.nodeName || "").toUpperCase();
    return tag === "AGY-CHROME-OVERLAY" || getAttr(el, "data-agy-overlay") === "1";
  }

  function isSensitiveControl(el) {
    var tag = String(el.tagName || el.nodeName || "").toUpperCase();
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") return false;
    if (tag === "INPUT") {
      var t = (getAttr(el, "type") || el.type || "").toLowerCase();
      if (t === "password") return true;
    }
    var ac = getAttr(el, "autocomplete").toLowerCase().trim();
    if (!ac) return false;
    var tokens = ac.split(/\\s+/);
    for (var i = 0; i < tokens.length; i++) {
      var tok = tokens[i];
      if (
        tok === "current-password" ||
        tok === "new-password" ||
        tok === "one-time-code" ||
        tok.indexOf("cc-") === 0
      ) {
        return true;
      }
    }
    return false;
  }

  function readStyle(el) {
    if (typeof getComputedStyle !== "function") return null;
    try {
      return getComputedStyle(el);
    } catch (_err) {
      return null;
    }
  }

  function isUnrenderedEl(el, tag, style) {
    if (SKIPPED_TAGS[tag]) return true;
    if (style && style.display === "none") return true;
    if (hasAttr(el, "hidden") || el.hidden === true) return true;
    if (tag === "DIALOG" && !hasAttr(el, "open") && el.open !== true) return true;
    return false;
  }

  function isBlockEl(tag, style) {
    if (style && style.display) {
      return Boolean(BLOCK_DISPLAYS[style.display]);
    }
    return Boolean(BLOCK_TAGS[tag]);
  }

  function isTableCellEl(tag, style) {
    if (tag === "TD" || tag === "TH") return true;
    return Boolean(style && style.display === "table-cell");
  }

  function getOpenShadowRoot(el) {
    var sr = el && el.shadowRoot;
    if (!sr) return null;
    if (sr.mode !== undefined && sr.mode !== "open") return null;
    return sr;
  }

  function applyTextTransform(text, transform) {
    if (!transform || transform === "none") return text;
    if (transform === "uppercase") return text.toUpperCase();
    if (transform === "lowercase") return text.toLowerCase();
    if (transform === "capitalize") {
      return text.replace(/(^|[\\s\\-_/])(\\p{L})/gu, function(_m, p, c) {
        return p + c.toUpperCase();
      });
    }
    return text;
  }

  function hasOverlay(root) {
    if (!root) return false;
    if (root.nodeType === 1 && isOverlayEl(root)) {
      return true;
    }
    if (typeof root.querySelector === "function") {
      try {
        return Boolean(root.querySelector('agy-chrome-overlay, [data-agy-overlay="1"]'));
      } catch (_err) {
        return true;
      }
    }
    var scanStartMs = nowMs();
    var scanned = 0;
    var visited = new Set();
    var scanStack = [root];
    while (scanStack.length > 0) {
      var cur = scanStack.pop();
      if (!cur || visited.has(cur)) continue;
      scanned++;
      if (scanned > MAX_NODES || nowMs() - scanStartMs >= MAX_MS) {
        return true;
      }
      visited.add(cur);
      var cType = cur.nodeType;
      if (cType !== 1 && cType !== 11 && cType !== 9) continue;
      if (cType === 1) {
        if (isOverlayEl(cur)) return true;
        var cTag = String(cur.tagName || cur.nodeName || "").toUpperCase();
        if (SKIPPED_TAGS[cTag] || hasAttr(cur, "hidden") || cur.hidden === true) continue;
        if (cTag === "DIALOG" && !hasAttr(cur, "open") && cur.open !== true) continue;
      }
      var kids = cur.childNodes;
      if (!kids) continue;
      for (var k = kids.length - 1; k >= 0; k--) {
        var ch = kids[k];
        if (!ch) continue;
        var kt = ch.nodeType;
        if (kt !== 1 && kt !== 11 && kt !== 9) continue;
        if (!visited.has(ch)) scanStack.push(ch);
      }
    }
    return false;
  }

  function hasSensitiveSelect(root) {
    if (!root) return false;
    if (
      root.nodeType === 1 &&
      String(root.tagName || root.nodeName || "").toUpperCase() === "SELECT" &&
      isSensitiveControl(root)
    ) {
      return true;
    }
    if (typeof root.querySelectorAll === "function") {
      try {
        var sels = root.querySelectorAll("select[autocomplete]");
        for (var i = 0; i < sels.length; i++) {
          if (isSensitiveControl(sels[i])) return true;
        }
        return false;
      } catch (_err) {
        return true;
      }
    }
    var scanStartMs = nowMs();
    var scanned = 0;
    var visited = new Set();
    var scanStack = [root];
    while (scanStack.length > 0) {
      var cur = scanStack.pop();
      if (!cur || visited.has(cur)) continue;
      scanned++;
      if (scanned > MAX_NODES || nowMs() - scanStartMs >= MAX_MS) {
        return true;
      }
      visited.add(cur);
      var cType = cur.nodeType;
      if (cType !== 1 && cType !== 11 && cType !== 9) continue;
      if (cType === 1) {
        var cTag = String(cur.tagName || cur.nodeName || "").toUpperCase();
        if (cTag === "SELECT" && isSensitiveControl(cur)) return true;
        if (SKIPPED_TAGS[cTag] || hasAttr(cur, "hidden") || cur.hidden === true) continue;
        if (cTag === "DIALOG" && !hasAttr(cur, "open") && cur.open !== true) continue;
      }
      var kids = cur.childNodes;
      if (!kids) continue;
      for (var k = kids.length - 1; k >= 0; k--) {
        var ch = kids[k];
        if (!ch) continue;
        var kt = ch.nodeType;
        if (kt !== 1 && kt !== 11 && kt !== 9) continue;
        if (!visited.has(ch)) scanStack.push(ch);
      }
    }
    return false;
  }

  function extractFlatDomText(root, redactedToken, treatAsTargetedNode) {
    if (!root) return { text: "", overflow: false };
    var rootTag = String(root.tagName || root.nodeName || "").toUpperCase();
    if (isOverlayEl(root)) return { text: "", overflow: false };
    if (isSensitiveControl(root)) {
      return { text: treatAsTargetedNode ? redactedToken : "", overflow: false };
    }
    if (treatAsTargetedNode && (rootTag === "INPUT" || rootTag === "TEXTAREA" || rootTag === "SELECT")) {
      var ctrlText =
        typeof root.innerText === "string" && root.innerText.length > 0
          ? root.innerText
          : (root.value !== undefined && root.value !== null ? String(root.value) : (root.textContent || ""));
      return { text: ctrlText, overflow: false };
    }
    if (!root.childNodes && !getOpenShadowRoot(root)) {
      var fallbackText =
        typeof root.innerText === "string"
          ? root.innerText
          : (root.textContent || "");
      return { text: fallbackText, overflow: false };
    }

    var startMs = nowMs();
    var markNodes = 0;
    var markOverflow = false;
    var overlaySeen = false;
    var sensitiveSelectSeen = false;
    var rootNeedsWalk = false;
    var noNative = new Set();
    var markVisited = new Set();
    var parentOf = new Map();
    var stack = [root];

    function markNoNative(node) {
      rootNeedsWalk = true;
      var cur = node;
      while (cur && !noNative.has(cur)) {
        noNative.add(cur);
        cur = parentOf.get(cur);
      }
    }

    function pushMarkChildren(nodes, parent) {
      if (!nodes) return;
      for (var i = nodes.length - 1; i >= 0; i--) {
        var child = nodes[i];
        if (!child) continue;
        var ct = child.nodeType;
        if (ct !== 1 && ct !== 11 && ct !== 9) continue;
        if (markVisited.has(child)) continue;
        if (ct === 1 && isOverlayEl(child)) {
          overlaySeen = true;
          markNoNative(parent);
          continue;
        }
        if (!parentOf.has(child)) parentOf.set(child, parent);
        stack.push(child);
      }
    }

    while (stack.length > 0) {
      var mNode = stack.pop();
      if (!mNode || markVisited.has(mNode)) continue;
      markNodes++;
      if (markNodes > MAX_NODES || nowMs() - startMs >= MAX_MS) {
        markOverflow = true;
        break;
      }
      markVisited.add(mNode);

      var mType = mNode.nodeType;
      if (mType !== 1 && mType !== 11 && mType !== 9) continue;

      if (mType === 1) {
        var mTag = String(mNode.tagName || mNode.nodeName || "").toUpperCase();
        if (isOverlayEl(mNode)) {
          overlaySeen = true;
          markNoNative(mNode);
          continue;
        }
        if (isSensitiveControl(mNode)) {
          if (mTag === "SELECT") sensitiveSelectSeen = true;
          markNoNative(mNode);
          continue;
        }
        if (mTag === "INPUT" || mTag === "TEXTAREA") {
          continue;
        }
        if (isUnrenderedEl(mNode, mTag, null)) {
          continue;
        }
        var mSr = getOpenShadowRoot(mNode);
        if (mSr) {
          markNoNative(mNode);
          pushMarkChildren(mSr.childNodes, mNode);
        }
        if (mTag === "SLOT") {
          markNoNative(mNode);
          var mAssigned = typeof mNode.assignedNodes === "function" ? mNode.assignedNodes() : null;
          if (mAssigned && mAssigned.length > 0) {
            pushMarkChildren(mAssigned, mNode);
          }
        }
      }
      pushMarkChildren(mNode.childNodes, mNode);
    }

    if (markOverflow) {
      if (!overlaySeen && typeof root.querySelector === "function") {
        try {
          if (root.querySelector('agy-chrome-overlay, [data-agy-overlay="1"]')) {
            overlaySeen = true;
          }
        } catch (_err) {
          overlaySeen = true;
        }
      }
      if (!sensitiveSelectSeen && typeof root.querySelectorAll === "function") {
        try {
          var ovSels = root.querySelectorAll("select[autocomplete]");
          for (var osi = 0; osi < ovSels.length; osi++) {
            if (isSensitiveControl(ovSels[osi])) {
              sensitiveSelectSeen = true;
              break;
            }
          }
        } catch (_err) {
          sensitiveSelectSeen = true;
        }
      }
      if (!overlaySeen && !sensitiveSelectSeen) {
        var overflowFallback =
          typeof root.innerText === "string" ? root.innerText : (root.textContent || "");
        return { text: overflowFallback, overflow: true };
      }
      rootNeedsWalk = true;
    }

    if (!markOverflow && !rootNeedsWalk && typeof root.innerText === "string") {
      return { text: root.innerText, overflow: false };
    }

    var walkStartMs = markOverflow ? nowMs() : startMs;
    var nodesVisited = 0;
    var overflow = false;

    function checkTimeAndNodes() {
      nodesVisited++;
      if (nodesVisited > MAX_NODES || nowMs() - walkStartMs >= MAX_MS) {
        overflow = true;
        return false;
      }
      return true;
    }

    var chunks = [];
    var outLen = 0;
    var hasEmittedText = false;
    var pendingNewline = false;
    var pendingTab = false;
    var pendingSpace = false;
    var walkVisited = new Set();

    function appendRaw(str) {
      if (!str || overflow) return;
      if (outLen + str.length > MAX_CHARS) {
        var remain = MAX_CHARS - outLen;
        if (remain > 0) {
          chunks.push(str.slice(0, remain));
          outLen = MAX_CHARS;
        }
        overflow = true;
        return;
      }
      chunks.push(str);
      outLen += str.length;
    }

    function emitBreak() {
      if (!hasEmittedText) return;
      pendingSpace = false;
      pendingTab = false;
      pendingNewline = true;
    }

    function flushSeparators() {
      if (!hasEmittedText) {
        pendingNewline = false;
        pendingTab = false;
        pendingSpace = false;
        return;
      }
      if (pendingNewline) {
        appendRaw("\\n");
        pendingNewline = false;
        pendingTab = false;
        pendingSpace = false;
      } else if (pendingTab) {
        appendRaw("\\t");
        pendingTab = false;
        pendingSpace = false;
      } else if (pendingSpace) {
        appendRaw(" ");
        pendingSpace = false;
      }
    }

    function emitText(raw, preserveMode, textTransform) {
      if (overflow || !raw) return;
      var transformed = applyTextTransform(raw, textTransform);
      if (preserveMode === "pre" || preserveMode === "pre-wrap" || preserveMode === "break-spaces") {
        flushSeparators();
        appendRaw(transformed);
        if (transformed.length > 0) hasEmittedText = true;
        return;
      }
      if (preserveMode === "pre-line") {
        var preLine = transformed.replace(/[ \\t\\r]+/g, " ");
        if (preLine.length === 0) return;
        flushSeparators();
        appendRaw(preLine);
        hasEmittedText = true;
        return;
      }
      var collapsed = transformed.replace(/[ \\t\\r\\n]+/g, " ");
      if (collapsed === " ") {
        if (hasEmittedText && !pendingNewline && !pendingTab) {
          pendingSpace = true;
        }
        return;
      }
      var startsWithSpace = collapsed.charAt(0) === " ";
      var endsWithSpace = collapsed.charAt(collapsed.length - 1) === " ";
      var core = collapsed.slice(startsWithSpace ? 1 : 0, endsWithSpace ? collapsed.length - 1 : collapsed.length);
      if (core.length === 0) return;
      if (startsWithSpace && hasEmittedText && !pendingNewline && !pendingTab) {
        pendingSpace = true;
      }
      flushSeparators();
      appendRaw(core);
      hasEmittedText = true;
      if (endsWithSpace) {
        pendingSpace = true;
      }
    }

    function walkChildren(nodes, depth, hiddenVis, preserveMode, textTransform) {
      if (!nodes || overflow) return;
      var prevCellHadSibling = false;
      for (var i = 0; i < nodes.length; i++) {
        if (overflow) return;
        var child = nodes[i];
        var isCell = false;
        if (child && child.nodeType === 1) {
          var cTag = String(child.tagName || child.nodeName || "").toUpperCase();
          var cStyle = readStyle(child);
          isCell = isTableCellEl(cTag, cStyle);
          if (isCell && prevCellHadSibling && hasEmittedText && !pendingNewline) {
            pendingSpace = false;
            pendingTab = true;
          }
          walkNode(child, depth + 1, hiddenVis, preserveMode, textTransform, cStyle);
          if (isCell && !isUnrenderedEl(child, cTag, cStyle)) {
            prevCellHadSibling = true;
          } else if (isBlockEl(cTag, cStyle)) {
            prevCellHadSibling = false;
          }
        } else {
          walkNode(child, depth + 1, hiddenVis, preserveMode, textTransform, null);
        }
      }
    }

    function walkNode(node, depth, hiddenVis, preserveMode, textTransform, preloadedStyle) {
      if (overflow || !node) return;
      if (depth > MAX_DEPTH) {
        overflow = true;
        return;
      }
      if (!checkTimeAndNodes()) return;

      if (node.nodeType === 3) {
        if (!hiddenVis && typeof node.nodeValue === "string") {
          emitText(node.nodeValue, preserveMode, textTransform);
        }
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11 && node.nodeType !== 9) {
        return;
      }
      if (walkVisited.has(node)) return;
      walkVisited.add(node);

      if (node.nodeType !== 1) {
        walkChildren(node.childNodes, depth, hiddenVis, preserveMode, textTransform);
        return;
      }

      var tag = String(node.tagName || node.nodeName || "").toUpperCase();
      if (isOverlayEl(node)) return;
      if (isSensitiveControl(node)) {
        return;
      }

      var style = preloadedStyle !== undefined && preloadedStyle !== null ? preloadedStyle : readStyle(node);
      if (isUnrenderedEl(node, tag, style)) return;

      if (tag === "BR") {
        if (!hiddenVis) emitBreak();
        return;
      }
      if (tag === "INPUT" || tag === "TEXTAREA") {
        return;
      }

      var nextHiddenVis = hiddenVis;
      if (style && (style.visibility === "hidden" || style.visibility === "collapse")) {
        nextHiddenVis = true;
      } else if (style && style.visibility === "visible") {
        nextHiddenVis = false;
      }

      var nextPreserve = preserveMode;
      var ws = style && style.whiteSpace ? String(style.whiteSpace) : "";
      if (ws === "pre" || ws === "pre-wrap" || ws === "pre-line" || ws === "break-spaces") {
        nextPreserve = ws;
      } else if (ws === "normal" || ws === "nowrap") {
        nextPreserve = "";
      } else if (tag === "PRE") {
        nextPreserve = "pre";
      }

      var nextTransform = textTransform;
      if (style && style.textTransform) {
        nextTransform = String(style.textTransform);
      }

      var isContents = Boolean(style && style.display === "contents");
      var isBlock = !isContents && isBlockEl(tag, style);
      var needsWalk = markOverflow || noNative.has(node);

      if (
        !isContents &&
        !needsWalk &&
        !nextHiddenVis &&
        tag !== "SLOT" &&
        typeof node.innerText === "string"
      ) {
        if (isBlock) emitBreak();
        var nativeVal = node.innerText;
        if (nativeVal.length > 0) {
          flushSeparators();
          appendRaw(nativeVal);
          hasEmittedText = true;
        }
        if (isBlock) emitBreak();
        return;
      }

      if (isBlock) emitBreak();

      if (tag === "SLOT") {
        var assigned = typeof node.assignedNodes === "function" ? node.assignedNodes() : null;
        if (assigned && assigned.length > 0) {
          walkChildren(assigned, depth, nextHiddenVis, nextPreserve, nextTransform);
        } else {
          walkChildren(node.childNodes, depth, nextHiddenVis, nextPreserve, nextTransform);
        }
      } else {
        var sr = getOpenShadowRoot(node);
        if (sr) {
          walkChildren(sr.childNodes, depth, nextHiddenVis, nextPreserve, nextTransform);
        } else {
          walkChildren(node.childNodes, depth, nextHiddenVis, nextPreserve, nextTransform);
        }
      }

      if (isBlock) emitBreak();
    }

    var rootStyle = root.nodeType === 1 ? readStyle(root) : null;
    walkNode(root, 0, false, "", "", rootStyle);
    return { text: chunks.join(""), overflow: overflow || markOverflow };
  }
`;

export function buildPageReadTextExpression(): string {
  return `(() => {
  ${SHARED_FLAT_DOM_HELPERS}
  var root = document.body || document.documentElement;
  return extractFlatDomText(root, "[REDACTED]", false);
})()`;
}

export function buildReadNodeTextFunction(redactedToken = "[REDACTED]"): string {
  return `function() {
  ${SHARED_FLAT_DOM_HELPERS}
  return extractFlatDomText(this, ${JSON.stringify(redactedToken)}, true);
}`;
}

export function buildTextWaitExpression(text: string): string {
  return `(() => {
  var needle = ${JSON.stringify(text)};
  var root = document.body || document.documentElement;
  function buildMatchResult(full, overflow) {
    var idx = full.indexOf(needle);
    if (idx === -1) return { matched: false, snippet: "", overflow: Boolean(overflow) };
    var maxLineExpand = 2048;
    var lineStart = idx;
    while (lineStart > 0 && idx - lineStart < maxLineExpand && full[lineStart - 1] !== "\\n" && full[lineStart - 1] !== "\\r") {
      lineStart--;
    }
    var lineEnd = idx + needle.length;
    while (lineEnd < full.length && lineEnd - (idx + needle.length) < maxLineExpand && full[lineEnd] !== "\\n" && full[lineEnd] !== "\\r") {
      lineEnd++;
    }
    var leftLineComplete = lineStart === 0 || full[lineStart - 1] === "\\n" || full[lineStart - 1] === "\\r";
    var rightLineComplete = (lineEnd === full.length && !overflow) || (lineEnd < full.length && (full[lineEnd] === "\\n" || full[lineEnd] === "\\r"));
    if (!leftLineComplete || !rightLineComplete) {
      return { matched: true, snippet: "", contextComplete: false, overflow: Boolean(overflow) };
    }
    var start = lineStart;
    while (start > 0) {
      var probe = start;
      var wsSteps = 0;
      while (probe > 0 && wsSteps < 18 && /\\s/.test(full[probe - 1])) {
        probe--;
        wsSteps++;
      }
      var needsPrevLine = false;
      if (probe > 0 && full[probe - 1] === ":") {
        needsPrevLine = true;
        probe--;
        var keyWsSteps = 0;
        while (probe > 0 && keyWsSteps < 18 && /\\s/.test(full[probe - 1])) {
          probe--;
          keyWsSteps++;
        }
      } else if (probe > 0 && full[probe - 1] === '"') {
        var cur = start;
        var wsFwd = 0;
        while (cur < lineEnd && wsFwd < 18 && /\\s/.test(full[cur])) {
          cur++;
          wsFwd++;
        }
        if (cur < lineEnd && full[cur] === ":") {
          needsPrevLine = true;
        }
      }
      if (!needsPrevLine) break;
      if (idx - probe >= maxLineExpand) {
        return { matched: true, snippet: "", contextComplete: false, overflow: Boolean(overflow) };
      }
      var prevLineStart = probe;
      while (prevLineStart > 0 && idx - prevLineStart < maxLineExpand && full[prevLineStart - 1] !== "\\n" && full[prevLineStart - 1] !== "\\r") {
        prevLineStart--;
      }
      if (prevLineStart > 0 && full[prevLineStart - 1] !== "\\n" && full[prevLineStart - 1] !== "\\r") {
        return { matched: true, snippet: "", contextComplete: false, overflow: Boolean(overflow) };
      }
      if (prevLineStart >= start) break;
      start = prevLineStart;
    }
    return {
      matched: true,
      snippet: full.slice(start, lineEnd),
      matchOffset: idx - start,
      matchLength: needle.length,
      contextComplete: true,
      overflow: Boolean(overflow)
    };
  }

  ${SHARED_FLAT_DOM_HELPERS}
  var nativeFull = root
    ? (typeof root.innerText === "string" ? root.innerText : (root.textContent || ""))
    : "";
  if (nativeFull.indexOf(needle) !== -1 && !hasOverlay(root) && !hasSensitiveSelect(root)) {
    return buildMatchResult(nativeFull, false);
  }
  var flat = extractFlatDomText(root, "[REDACTED]", false);
  return buildMatchResult(flat.text, flat.overflow);
})()`;
}
