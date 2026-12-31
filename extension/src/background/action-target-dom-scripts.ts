/**
 * Isolated-world DOM inspection scripts passed to CDP `Runtime.callFunctionOn`
 * and `Runtime.evaluate`. Kept verbatim to preserve exact DOM traversal,
 * Shadow DOM depth limits, and label-redirection semantics.
 */

export const JS_IS_NODE_CONNECTED = "function() { return Boolean(this && this.isConnected); }";

export const JS_READ_APPROVAL_LABEL = `function() {
                const el = this;
                if (!el) return "";
                const tag = (el.tagName || "").toLowerCase();
                if (tag === "input" || tag === "textarea" || tag === "select") return "";
                const raw = (typeof el.innerText === "string" && el.innerText.trim())
                  ? el.innerText
                  : (el.textContent || "");
                return raw.replace(/\\s+/g, " ").trim().slice(0, 128);
              }`;

export const JS_CHILD_VIEWPORT_METRICS_EXPRESSION =
  "({ pageX: window.scrollX || 0, pageY: window.scrollY || 0, width: document.documentElement?.clientWidth || window.innerWidth || 0, height: document.documentElement?.clientHeight || window.innerHeight || 0 })";

export const JS_INTERACTIVE_LABEL_STOP_HELPER = `
  const isInteractiveStop = (el) => {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toLowerCase();
    if (
      tag === 'button' ||
      tag === 'select' ||
      tag === 'textarea' ||
      tag === 'embed' ||
      tag === 'iframe'
    ) {
      return true;
    }
    if (tag === 'details' || tag === 'summary') {
      return !el.isContentEditable;
    }
    if (tag === 'input') {
      return (el.type || '').toLowerCase() !== 'hidden';
    }
    if (tag === 'a') {
      if (el.isContentEditable) return false;
      return typeof el.hasAttribute === 'function'
        ? el.hasAttribute('href')
        : ('href' in el && el.href !== undefined && el.href !== null);
    }
    if (tag === 'audio' || tag === 'video') {
      return typeof el.hasAttribute === 'function'
        ? el.hasAttribute('controls')
        : Boolean(el.controls);
    }
    if (tag === 'img') {
      if (el.isContentEditable) return false;
      return typeof el.hasAttribute === 'function'
        ? el.hasAttribute('usemap')
        : Boolean(el.useMap);
    }
    return false;
  };
  const labelOwnsNode = (labelEl, el) =>
    'control' in labelEl
      ? labelEl.control === el
      : Boolean(el.id && labelEl.htmlFor && labelEl.htmlFor === el.id);
`;

export const JS_FIND_NEAREST_ENCLOSING_LABEL = `function() {
            ${JS_INTERACTIVE_LABEL_STOP_HELPER}
            let cur = this;
            let firstInteractive = null;
            for (let i = 0; i < 128 && cur; i++) {
              if (cur.tagName && cur.tagName.toLowerCase() === 'label') {
                return !firstInteractive || labelOwnsNode(cur, firstInteractive) ? cur : null;
              }
              if (!firstInteractive && isInteractiveStop(cur)) {
                firstInteractive = cur;
              }
              if (cur.parentNode) {
                cur = cur.parentNode;
              } else if (cur.nodeType === 11 && cur.host) {
                cur = cur.host;
              } else {
                return null;
              }
            }
            return cur ? '__exhausted' : null;
          }`;

export const JS_RESOLVE_LABEL_CONTROL = `function() {
            const lbl = this;
            if (!lbl || !lbl.tagName || lbl.tagName.toLowerCase() !== 'label') return null;
            if ('control' in lbl) return lbl.control || null;
            if (lbl.htmlFor) {
              const root = lbl.getRootNode ? lbl.getRootNode() : document;
              const el = (root && root.getElementById ? root.getElementById(lbl.htmlFor) : null) || document.getElementById(lbl.htmlFor);
              if (!el || !el.tagName) return null;
              const tag = el.tagName.toLowerCase();
              if (
                tag === 'button' ||
                tag === 'meter' ||
                tag === 'output' ||
                tag === 'progress' ||
                tag === 'select' ||
                tag === 'textarea' ||
                (tag === 'input' && (el.type || '').toLowerCase() !== 'hidden')
              ) {
                return el;
              }
              return null;
            }
            return null;
          }`;

export function buildTargetCorrespondenceScript(allowLabelHit: boolean): string {
  return `function(leaf) {
            ${JS_INTERACTIVE_LABEL_STOP_HELPER}
            const target = this;
            const targetIsLabel = Boolean(target.tagName && target.tagName.toLowerCase() === 'label');
            if (target === leaf) return { matched: true, targetIsLabel };
            // Walk ancestors crossing open ShadowRoot boundaries via getRootNode().host.
            let cur = leaf;
            let nearestLabel = null;
            let firstInteractive = null;
            for (let i = 0; i < 128 && cur; i++) {
              if (cur === target) {
                if (targetIsLabel) {
                  if (nearestLabel) {
                    return {
                      matched: true,
                      targetIsLabel: true,
                      labelActivationBlocked: true,
                      hasEnclosingLabel: true,
                      enclosingLabelIsLeaf: nearestLabel === leaf,
                    };
                  }
                  if (nearestLabel === false) {
                    return {
                      matched: true,
                      targetIsLabel: true,
                      labelActivationBlocked: true,
                      ...(firstInteractive && firstInteractive !== target
                        ? {
                            hasActionableOwner: true,
                            actionableOwnerIsLeaf: firstInteractive === leaf,
                          }
                        : {}),
                    };
                  }
                  if (firstInteractive && !labelOwnsNode(cur, firstInteractive)) {
                    return {
                      matched: true,
                      targetIsLabel: true,
                      labelActivationBlocked: true,
                      hasActionableOwner: true,
                      actionableOwnerIsLeaf: firstInteractive === leaf,
                    };
                  }
                  return { matched: true, targetIsLabel: true };
                }
                if (nearestLabel) {
                  return {
                    matched: true,
                    targetIsLabel,
                    hasEnclosingLabel: true,
                    enclosingLabelIsLeaf: nearestLabel === leaf,
                  };
                }
                if (firstInteractive && firstInteractive !== target) {
                  return {
                    matched: true,
                    targetIsLabel,
                    hasActionableOwner: true,
                    actionableOwnerIsLeaf: firstInteractive === leaf,
                  };
                }
                return { matched: true, targetIsLabel };
              }
              if (nearestLabel === null && cur.tagName && cur.tagName.toLowerCase() === 'label') {
                if (!firstInteractive || labelOwnsNode(cur, firstInteractive)) {
                  nearestLabel = cur;
                } else {
                  nearestLabel = false;
                }
              }
              if (!firstInteractive && isInteractiveStop(cur)) {
                firstInteractive = cur;
              }
              if (cur.parentNode) {
                cur = cur.parentNode;
              } else if (cur.nodeType === 11 && cur.host) {
                cur = cur.host;
              } else {
                cur = null;
                break;
              }
            }
            const containmentExhausted = Boolean(cur);
            if (containmentExhausted) {
              return { matched: false, targetIsLabel, indeterminate: true };
            }
            let labelWalkExhausted = false;
            if (${allowLabelHit ? "true" : "false"}) {
              const labelMatch = (control) => {
                let node = leaf;
                let firstInteractive = null;
                for (let i = 0; i < 64 && node; i++) {
                  if (node.tagName && node.tagName.toLowerCase() === 'label') {
                    if (firstInteractive && firstInteractive !== control) {
                      return null;
                    }
                    return labelOwnsNode(node, control) ? node : null;
                  }
                  if (!firstInteractive && isInteractiveStop(node)) {
                    firstInteractive = node;
                  }
                  node = node.parentNode || (node.nodeType === 11 ? node.host : null);
                }
                if (node) labelWalkExhausted = true;
                return null;
              };
              const isToggle =
                target.tagName &&
                target.tagName.toLowerCase() === 'input' &&
                (target.type === 'checkbox' || target.type === 'radio');
              if (isToggle) {
                const matchedLabel = labelMatch(target);
                if (matchedLabel) {
                  return {
                    matched: true,
                    targetIsLabel,
                    matchedViaCoveringLabel: true,
                    coveringLabelIsLeaf: matchedLabel === leaf,
                  };
                }
              }
            }
            if (labelWalkExhausted) {
              return { matched: false, targetIsLabel, indeterminate: true };
            }
            return { matched: false, targetIsLabel };
          }`;
}

export const JS_RECOVER_COVERING_LABEL = `function(leaf) {
                ${JS_INTERACTIVE_LABEL_STOP_HELPER}
                const target = this;
                let node = leaf;
                let firstInteractive = null;
                for (let i = 0; i < 64 && node; i++) {
                  if (node.tagName && node.tagName.toLowerCase() === 'label') {
                    if (firstInteractive && firstInteractive !== target) {
                      return null;
                    }
                    return labelOwnsNode(node, target) ? node : null;
                  }
                  if (!firstInteractive && isInteractiveStop(node)) {
                    firstInteractive = node;
                  }
                  node = node.parentNode || (node.nodeType === 11 ? node.host : null);
                }
                return null;
              }`;

export const JS_RECOVER_ENCLOSING_LABEL = `function(leaf) {
                ${JS_INTERACTIVE_LABEL_STOP_HELPER}
                const target = this;
                let cur = leaf;
                let nearestLabel = null;
                let firstInteractive = null;
                for (let i = 0; i < 128 && cur; i++) {
                  if (cur === target) return nearestLabel || null;
                  if (nearestLabel === null && cur.tagName && cur.tagName.toLowerCase() === 'label') {
                    if (!firstInteractive || labelOwnsNode(cur, firstInteractive)) {
                      nearestLabel = cur;
                    } else {
                      nearestLabel = false;
                    }
                  }
                  if (!firstInteractive && isInteractiveStop(cur)) {
                    firstInteractive = cur;
                  }
                  if (cur.parentNode) {
                    cur = cur.parentNode;
                  } else if (cur.nodeType === 11 && cur.host) {
                    cur = cur.host;
                  } else {
                    break;
                  }
                }
                return null;
              }`;

export const JS_RECOVER_ACTIONABLE_OWNER = `function(leaf) {
                ${JS_INTERACTIVE_LABEL_STOP_HELPER}
                const target = this;
                let cur = leaf;
                let firstInteractive = null;
                for (let i = 0; i < 128 && cur; i++) {
                  if (cur === target) {
                    return firstInteractive && firstInteractive !== target ? firstInteractive : null;
                  }
                  if (!firstInteractive && isInteractiveStop(cur)) {
                    firstInteractive = cur;
                  }
                  if (cur.parentNode) {
                    cur = cur.parentNode;
                  } else if (cur.nodeType === 11 && cur.host) {
                    cur = cur.host;
                  } else {
                    break;
                  }
                }
                return null;
              }`;

export const JS_ACTIVE_ELEMENT_EXPRESSION = `(() => {
          let el = document.activeElement;
          while (el && el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
          }
          return el || document.body || document.documentElement;
        })()`;

export const JS_INSPECT_REF_STATE = `function() {
            const el = this;
            if (!el || !el.isConnected) {
              return { attached: false, visible: false, enabled: false, reason: 'disconnected' };
            }
            let visible = true;
            const style = window.getComputedStyle(el);
            if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
              visible = false;
            }
            const rect = el.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0) {
              visible = false;
            }
            const ariaDisabled = el.getAttribute && el.getAttribute('aria-disabled') === 'true';
            const enabled = !el.disabled && !ariaDisabled;
            return { attached: true, visible, enabled, reason: visible ? 'ok' : 'hidden' };
          }`;

export const JS_INSPECT_FORM_CONTROL = `function(opts) {
            const skipEditableValue = Boolean(opts && opts.skipEditableValue);
            const skipValue = Boolean(opts && opts.skipValue);
            const skipLabelRedirect = Boolean(opts && opts.skipLabelRedirect);
            let el = this;
            const selfTag = el && el.tagName ? el.tagName.toLowerCase() : '';
            const shouldSkipLabelRedirect =
              skipLabelRedirect || (skipEditableValue && Boolean(el && el.isContentEditable));
            if (el && !shouldSkipLabelRedirect && selfTag !== 'input' && selfTag !== 'textarea' && selfTag !== 'select') {
              let node = el;
              for (let i = 0; i < 64 && node; i++) {
                if (node.tagName && node.tagName.toLowerCase() === 'label') {
                  const root = node.getRootNode ? node.getRootNode() : document;
                  const byFor =
                    node.htmlFor && root && root.getElementById
                      ? root.getElementById(node.htmlFor)
                      : node.htmlFor
                        ? document.getElementById(node.htmlFor)
                        : null;
                  const ctl = node.control || byFor;
                  if (ctl && ctl.tagName && ctl.tagName.toLowerCase() === 'input') {
                    const ctlType = (ctl.type || '').toLowerCase();
                    if (ctlType === 'checkbox' || ctlType === 'radio') {
                      el = ctl;
                      break;
                    }
                  }
                }
                node = node.parentNode || (node.nodeType === 11 ? node.host : null);
              }
            }
            const tagName = (el.tagName || '').toLowerCase();
            const inputType = tagName === 'input' ? (el.type || 'text').toLowerCase() : '';
            const autocomplete = el.getAttribute ? (el.getAttribute('autocomplete') || '') : '';
            let matchesDisabled = false;
            if (typeof el.matches === 'function') {
              try {
                matchesDisabled = Boolean(el.matches(':disabled'));
              } catch {
                matchesDisabled = false;
              }
            }
            const disabled = Boolean(
              el.disabled ||
              matchesDisabled ||
              (el.getAttribute && el.getAttribute('aria-disabled') === 'true')
            );
            const explicitAriaLabel =
              typeof el.getAttribute === 'function'
                ? String(el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()
                : '';
            const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
            let focusCur = el;
            let isFocused = false;
            for (let i = 0; i <= 64 && focusCur; i++) {
              const root = focusCur.getRootNode ? focusCur.getRootNode() : doc;
              const active = root && 'activeElement' in root ? root.activeElement : null;
              if (active !== focusCur) {
                isFocused = false;
                break;
              }
              if (root === doc) {
                isFocused = true;
                break;
              }
              if (root && root.nodeType === 11 && root.host) {
                focusCur = root.host;
              } else {
                break;
              }
            }
            const readOnly = Boolean(el.readOnly);
            const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null;
            const ceLower = ceAttr !== null ? ceAttr.trim().toLowerCase() : null;
            const contentEditable = Boolean(
              el.isContentEditable ||
              ceLower === '' ||
              ceLower === 'true' ||
              ceLower === 'plaintext-only'
            );
            const multiple = tagName === 'select' ? Boolean(el.multiple) : false;
            const BLOCK_TAGS = {
              p: 1,
              div: 1,
              li: 1,
              blockquote: 1,
              h1: 1,
              h2: 1,
              h3: 1,
              h4: 1,
              h5: 1,
              h6: 1,
              pre: 1,
              tr: 1,
            };
            const isBlockEl = (node) =>
              Boolean(node && node.nodeType === 1 && node.tagName && BLOCK_TAGS[node.tagName.toLowerCase()] === 1);
            const isBrEl = (node) =>
              Boolean(node && node.nodeType === 1 && node.tagName && node.tagName.toLowerCase() === 'br');
            const fallbackEditableText = (node) =>
              typeof node.innerText === 'string'
                ? node.innerText
                : (typeof node.textContent === 'string' ? node.textContent : '');
            const readEditableDom = (root) => {
              const MAX_NODES = 100000;
              const MAX_DEPTH = 256;
              if (!root.childNodes || root.childNodes.length === 0) {
                return { value: fallbackEditableText(root), overflow: false };
              }
              const makeBlockFrame = () => ({
                parts: [],
                inlineBuf: '',
                hasInline: false,
                lastWasBr: false,
              });
              const flushInlineToFrame = (frame) => {
                if (frame.hasInline) {
                  if (frame.lastWasBr && frame.inlineBuf.endsWith('\\n')) {
                    frame.inlineBuf = frame.inlineBuf.slice(0, -1);
                  }
                  frame.parts.push(frame.inlineBuf);
                  frame.inlineBuf = '';
                  frame.hasInline = false;
                  frame.lastWasBr = false;
                }
              };
              const finalizeBlockFrame = (frame) => {
                flushInlineToFrame(frame);
                return frame.parts.join('\\n');
              };
              const rootBlock = makeBlockFrame();
              const blockStack = [rootBlock];
              const workStack = [{ nodes: root.childNodes, index: 0, isBlock: false }];
              let visited = 0;

              while (workStack.length > 0) {
                const top = workStack[workStack.length - 1];
                if (top.index >= top.nodes.length) {
                  workStack.pop();
                  if (top.isBlock) {
                    const finished = blockStack.pop();
                    const text = finalizeBlockFrame(finished);
                    const parentBlock = blockStack[blockStack.length - 1];
                    parentBlock.parts.push(text);
                  }
                  continue;
                }
                const child = top.nodes[top.index++];
                if (!child) continue;
                visited += 1;
                if (visited > MAX_NODES || workStack.length > MAX_DEPTH) {
                  return { value: '', overflow: true };
                }
                const curBlock = blockStack[blockStack.length - 1];
                if (child.nodeType === 3) {
                  const txt = child.nodeValue || '';
                  if (txt.length > 0) {
                    curBlock.inlineBuf += txt;
                    curBlock.hasInline = true;
                    curBlock.lastWasBr = false;
                  }
                } else if (isBrEl(child)) {
                  curBlock.inlineBuf += '\\n';
                  curBlock.hasInline = true;
                  curBlock.lastWasBr = true;
                } else if (isBlockEl(child)) {
                  flushInlineToFrame(curBlock);
                  const childBlock = makeBlockFrame();
                  blockStack.push(childBlock);
                  if (child.childNodes && child.childNodes.length > 0) {
                    workStack.push({ nodes: child.childNodes, index: 0, isBlock: true });
                  } else {
                    const finished = blockStack.pop();
                    curBlock.parts.push(finalizeBlockFrame(finished));
                  }
                } else if (child.nodeType === 1 && child.childNodes && child.childNodes.length > 0) {
                  workStack.push({ nodes: child.childNodes, index: 0, isBlock: false });
                }
              }
              return { value: finalizeBlockFrame(rootBlock), overflow: false };
            };
            const ceRes =
              contentEditable && !skipValue && !skipEditableValue ? readEditableDom(el) : null;
            const value = skipValue
              ? ''
              : tagName === 'input' || tagName === 'textarea' || tagName === 'select'
                ? (typeof el.value === 'string' ? el.value : '')
                : contentEditable
                  ? (ceRes ? ceRes.value : '')
                  : (typeof el.value === 'string' ? el.value : '');
            const out = {
              tagName,
              inputType,
              autocomplete,
              disabled,
              readOnly,
              contentEditable,
              multiple,
              value,
              isFocused,
            };
            if (explicitAriaLabel) {
              out.explicitAriaLabel = explicitAriaLabel;
            }
            if (ceRes && ceRes.overflow) {
              out.editableOverflow = true;
            }
            if (tagName === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
              out.checked = Boolean(el.checked);
            }
            if (tagName === 'select' && !skipValue) {
              out.selectedIndex = typeof el.selectedIndex === 'number' ? el.selectedIndex : -1;
              out.options = Array.from(el.options || []).map((opt, index) => ({
                index,
                value: String(opt.value ?? ''),
                text: String(opt.text !== undefined ? opt.text : (opt.textContent ?? '')),
                disabled: Boolean(opt.disabled),
                groupDisabled: Boolean(opt.parentElement && opt.parentElement.tagName && opt.parentElement.tagName.toLowerCase() === 'optgroup' && opt.parentElement.disabled),
              }));
            }
            return out;
          }`;

export const JS_DOCUMENT_SCROLL_EXPRESSION = `(() => {
            const el = document.scrollingElement || document.documentElement;
            return {
              scrollLeft: el ? (el.scrollLeft || 0) : 0,
              scrollTop: el ? (el.scrollTop || 0) : 0,
              maxScrollLeft: el ? Math.max(0, el.scrollWidth - el.clientWidth) : 0,
              maxScrollTop: el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0,
            };
          })()`;

export const JS_FIND_SCROLLABLE_CONTAINER = `function() {
            const docRoot = document.scrollingElement || document.documentElement;
            let node = this;
            for (let i = 0; i < 64 && node; i++) {
              if (node === docRoot || node === document.documentElement || node === document.body) {
                break;
              }
              if (node.nodeType === 1) {
                const style = window.getComputedStyle(node);
                const overflowY = style ? style.overflowY : '';
                const overflowX = style ? style.overflowX : '';
                const maxScrollLeft = Math.max(0, node.scrollWidth - node.clientWidth);
                const maxScrollTop = Math.max(0, node.scrollHeight - node.clientHeight);
                const scrollable =
                  (maxScrollTop > 0 && (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay')) ||
                  (maxScrollLeft > 0 && (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay'));
                if (scrollable) {
                  return node;
                }
              }
              node = node.parentNode || (node.nodeType === 11 ? node.host : null);
            }
            return null;
          }`;

export const JS_READ_CONTAINER_SCROLL = `function() {
                  return {
                    scrollLeft: this.scrollLeft || 0,
                    scrollTop: this.scrollTop || 0,
                    maxScrollLeft: Math.max(0, this.scrollWidth - this.clientWidth),
                    maxScrollTop: Math.max(0, this.scrollHeight - this.clientHeight),
                  };
                }`;

export const JS_READ_FALLBACK_SCROLL = `function() {
            const el = this;
            return {
              scrollLeft: el ? (el.scrollLeft || 0) : 0,
              scrollTop: el ? (el.scrollTop || 0) : 0,
              maxScrollLeft: el ? Math.max(0, el.scrollWidth - el.clientWidth) : 0,
              maxScrollTop: el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0,
            };
          }`;

export const JS_VERIFY_FULL_SELECTION_OWNED = `function(expectedLabel, denySensitive) {
            const el = this;
            if (!el) return false;
            // Walk up open ShadowRoot boundaries to verify focus ownership.
            const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
            let cur = el;
            let ownsFocus = false;
            for (let i = 0; i <= 64 && cur; i++) {
              const root = cur.getRootNode ? cur.getRootNode() : doc;
              const active = root && 'activeElement' in root ? root.activeElement : null;
              if (active !== cur) {
                ownsFocus = false;
                break;
              }
              if (root === doc) {
                ownsFocus = true;
                break;
              }
              if (root && root.nodeType === 11 && root.host) {
                cur = root.host;
              } else {
                break;
              }
            }
            if (!ownsFocus) return false;
            const tag = (el.tagName || '').toLowerCase();
            if (denySensitive) {
              const ac =
                typeof el.getAttribute === 'function'
                  ? String(el.getAttribute('autocomplete') || '').toLowerCase().trim()
                  : '';
              let sensAc = false;
              if (ac) {
                const tokens = ac.split(/\\s+/);
                for (let k = 0; k < tokens.length; k++) {
                  const tok = tokens[k];
                  if (
                    tok === 'current-password' ||
                    tok === 'new-password' ||
                    tok === 'one-time-code' ||
                    tok.startsWith('cc-')
                  ) {
                    sensAc = true;
                    break;
                  }
                }
              }
              const isSens =
                (tag === 'input' && (String(el.type || '').toLowerCase() === 'password' || sensAc)) ||
                ((tag === 'textarea' || tag === 'select') && sensAc);
              if (isSens) return 'became_sensitive';
            }
            if (expectedLabel) {
              const rawAria =
                typeof el.getAttribute === 'function'
                  ? String(el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim()
                  : '';
              const curAria = rawAria.length > 0 ? rawAria : undefined;
              if (typeof expectedLabel.initial === 'string') {
                if (curAria !== expectedLabel.initial) return 'label_changed';
              } else if (curAria !== undefined) {
                if (
                  typeof expectedLabel.approvedLabel === 'string' &&
                  (curAria.length > 128 || curAria !== expectedLabel.approvedLabel)
                ) {
                  return 'label_changed';
                }
              }
            }
            if (tag === 'input' || tag === 'textarea') {
              if (typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
                const len = typeof el.value === 'string' ? el.value.length : 0;
                return el.selectionStart === 0 && el.selectionEnd === len;
              }
              // Non-selectionStart inputs (email, number, date, time, etc.):
              // focus is owned by this control; reject only if a selection lies outside it.
              const sel = window.getSelection ? window.getSelection() : null;
              if (sel && sel.rangeCount > 0 && !sel.isCollapsed) {
                const range = sel.getRangeAt(0);
                if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
                  return false;
                }
              }
              return true;
            }
            const ceAttr = el.getAttribute ? el.getAttribute('contenteditable') : null;
            const ceLower = ceAttr !== null ? ceAttr.trim().toLowerCase() : null;
            const editable =
              el.isContentEditable ||
              ceLower === '' ||
              ceLower === 'true' ||
              ceLower === 'plaintext-only';
            if (editable) {
              const sel = window.getSelection();
              if (!sel || sel.rangeCount === 0) return false;
              const range = sel.getRangeAt(0);
              if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
                return false;
              }
              const rawText = el.textContent || '';
              if (rawText.length === 0) return true;
              const beforeRange = document.createRange();
              beforeRange.setStart(el, 0);
              beforeRange.setEnd(range.startContainer, range.startOffset);
              const afterRange = document.createRange();
              afterRange.setStart(range.endContainer, range.endOffset);
              afterRange.setEnd(el, el.childNodes.length);
              const ws = (window.getComputedStyle(el)?.whiteSpace || '').toLowerCase();
              const preserveWs = ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces';
              if (preserveWs || rawText.trim().length === 0) {
                return (
                  (preserveWs ? !range.collapsed : true) &&
                  beforeRange.toString().length === 0 &&
                  afterRange.toString().length === 0
                );
              }
              return (
                !range.collapsed &&
                beforeRange.toString().trim().length === 0 &&
                afterRange.toString().trim().length === 0
              );
            }
            return false;
          }`;
