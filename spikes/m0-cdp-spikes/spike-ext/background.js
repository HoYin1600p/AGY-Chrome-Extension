// Throwaway MV3 Service Worker verifying M0 CDP feasibility spikes.
// Strict CSP safe: zero eval, zero new Function, zero dynamic import, zero fetch.

const SESSION_KEY = 'agy_m0_spike_session';
const LAST_REPORT_KEY = 'agy_m0_spike_last_report';
const ORIGIN_RE = /^http:\/\/127\.0\.0\.1:\d+$/;

const MANUAL_EXTENSION_FRAME_CHECK = {
  id: 'password_manager_iframe_attach_block',
  status: 'manual',
  reason: 'Automated CfT profiles do not ship third-party password manager extensions.',
  procedure: [
    'Install a password manager or extension that injects a chrome-extension:// iframe into login forms.',
    'Open a page containing that extension iframe and run chrome.debugger.attach({ tabId }, "1.3").',
    'Record whether Chrome rejects attach or emits an extension-frame error (maps to ATTACH_BLOCKED_BY_EXTENSION_FRAME).',
  ],
};

// Simulated in-memory state cleared during the simulated reconciliation spike.
let inMemoryState = {
  attachedTabId: null,
  expectedUrl: null,
  generation: null,
};

let autoRunInFlight = false;
const handledAutoStartUrls = new Set();

function withTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(fn, timeoutMs, intervalMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastValue = null;
  while (Date.now() < deadline) {
    lastValue = await fn();
    if (lastValue) {
      return lastValue;
    }
    await sleep(intervalMs);
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`);
}

function waitForTabComplete(tabId, expectedPrefix, timeoutMs = 15000) {
  let onUpdated;
  let onRemoved;
  const cleanup = () => {
    if (onUpdated) chrome.tabs.onUpdated.removeListener(onUpdated);
    if (onRemoved) chrome.tabs.onRemoved.removeListener(onRemoved);
  };

  return withTimeout(
    new Promise((resolve, reject) => {
      onRemoved = (removedTabId) => {
        if (removedTabId === tabId) {
          reject(new Error(`Tab ${tabId} closed while loading ${expectedPrefix}`));
        }
      };

      onUpdated = (updatedTabId, changeInfo, tab) => {
        if (updatedTabId !== tabId) {
          return;
        }
        const url = tab?.url || '';
        if (changeInfo.status === 'complete' && (!expectedPrefix || url.startsWith(expectedPrefix))) {
          resolve(tab);
        }
      };

      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);

      chrome.tabs.get(tabId).then((tab) => {
        const url = tab?.url || '';
        if (tab?.status === 'complete' && (!expectedPrefix || url.startsWith(expectedPrefix))) {
          resolve(tab);
        }
      }).catch(reject);
    }),
    timeoutMs,
    `Tab load (${expectedPrefix})`
  ).finally(cleanup);
}

async function navigateAndWait(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  await waitForTabComplete(tabId, url, 15000);
}

async function safeDetach(tabId) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Already detached or tab closed.
  }
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function waitForOopifSession(tabId, originB, observedSessions, timeoutMs = 10000) {
  const existing = observedSessions.find(
    (entry) => entry.type === 'iframe' && entry.url.startsWith(originB)
  );
  if (existing) {
    return Promise.resolve(existing);
  }

  let onEvent;
  const cleanup = () => {
    if (onEvent) {
      chrome.debugger.onEvent.removeListener(onEvent);
    }
  };

  return withTimeout(
    new Promise((resolve) => {
      onEvent = (source, method, params) => {
        if (source.tabId !== tabId || method !== 'Target.attachedToTarget') {
          return;
        }
        const info = params?.targetInfo;
        if (info?.type === 'iframe' && typeof info.url === 'string' && info.url.startsWith(originB)) {
          resolve({
            sessionId: params.sessionId,
            targetId: info.targetId,
            type: info.type,
            url: info.url,
          });
        }
      };
      chrome.debugger.onEvent.addListener(onEvent);
    }),
    timeoutMs,
    `OOPIF attach (${originB})`
  ).finally(cleanup);
}

function mapQuadPoint(quad, u, v) {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = quad;
  return {
    x: (1 - u) * (1 - v) * x0 + u * (1 - v) * x1 + u * v * x2 + (1 - u) * v * x3,
    y: (1 - u) * (1 - v) * y0 + u * (1 - v) * y1 + u * v * y2 + (1 - u) * v * y3,
  };
}

/**
 * Spike 1: Attach CDP 1.3, enable flattened Target.setAutoAttach for iframes,
 * assert non-empty sessionId, route commands via { tabId, sessionId }, and
 * dispatch a trusted Input.dispatchMouseEvent mapped through the transformed/zoomed
 * iframe content quad to verify isTrusted === true inside the OOPIF.
 */
async function runOopifSpike(tabId, originA, originB) {
  const observedSessions = [];
  const onEvent = (source, method, params) => {
    if (source.tabId === tabId && method === 'Target.attachedToTarget') {
      const info = params?.targetInfo;
      observedSessions.push({
        sessionId: params?.sessionId || '',
        targetId: info?.targetId || '',
        type: info?.type || '',
        url: info?.url || '',
      });
    }
  };

  chrome.debugger.onEvent.addListener(onEvent);
  try {
    const targetUrl = `${originA}/oopif.html`;
    await navigateAndWait(tabId, targetUrl);
    await chrome.debugger.attach({ tabId }, '1.3');

    await chrome.debugger.sendCommand(
      { tabId },
      'Target.setAutoAttach',
      {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: 'iframe', exclude: false }],
      }
    );

    const oopif = await waitForOopifSession(tabId, originB, observedSessions, 5000);
    if (typeof oopif.sessionId !== 'string' || oopif.sessionId.trim().length === 0) {
      throw new Error('OOPIF Target.attachedToTarget returned an empty sessionId');
    }
    const childTarget = { tabId, sessionId: oopif.sessionId };

    // Wait for child frame DOM readiness via the flattened OOPIF session.
    const childInfo = await pollUntil(
      async () => {
        const evalRes = await chrome.debugger.sendCommand(childTarget, 'Runtime.evaluate', {
          expression: `(() => {
            const btn = document.getElementById('oopif-btn');
            if (!btn) return null;
            return {
              origin: location.origin,
              hasBtn: true,
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
            };
          })()`,
          returnByValue: true,
        });
        return evalRes?.result?.value || null;
      },
      5000,
      50,
      'OOPIF button readiness'
    );

    if (childInfo.origin !== originB || !childInfo.hasBtn) {
      throw new Error(`Unexpected OOPIF eval result: ${JSON.stringify(childInfo)}`);
    }

    // Scroll the button into view inside the OOPIF FIRST (scrollIntoView can propagate across frame boundaries).
    await chrome.debugger.sendCommand(childTarget, 'Runtime.evaluate', {
      expression: `new Promise((resolve) => {
        const btn = document.getElementById('oopif-btn');
        btn.scrollIntoView({ block: 'center', inline: 'center' });
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })`,
      awaitPromise: true,
      returnByValue: true,
    });

    // THEN scroll the iframe into view on the parent page and settle layout for two animation frames.
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
      expression: `new Promise((resolve) => {
        document.getElementById("oopif-frame").scrollIntoView({ block: "center", inline: "center" });
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      })`,
      awaitPromise: true,
      returnByValue: true,
    });

    // Read-only measurement of iframe content quad in root viewport coordinates.
    const rootDoc = await chrome.debugger.sendCommand({ tabId }, 'DOM.getDocument', { depth: 1 });
    const frameNode = await chrome.debugger.sendCommand({ tabId }, 'DOM.querySelector', {
      nodeId: rootDoc.root.nodeId,
      selector: '#oopif-frame',
    });
    const frameBox = await chrome.debugger.sendCommand({ tabId }, 'DOM.getBoxModel', {
      nodeId: frameNode.nodeId,
    });
    const frameQuad = frameBox?.model?.content;
    if (!Array.isArray(frameQuad) || frameQuad.length !== 8) {
      throw new Error('Failed to retrieve iframe content quad via DOM.getBoxModel');
    }

    // Read-only measurement of button center normalized within the OOPIF viewport (NO scrollIntoView here!).
    const btnRectRes = await chrome.debugger.sendCommand(childTarget, 'Runtime.evaluate', {
      expression: `(() => {
        const btn = document.getElementById('oopif-btn');
        const r = btn.getBoundingClientRect();
        return {
          u: (r.left + r.width / 2) / window.innerWidth,
          v: (r.top + r.height / 2) / window.innerHeight,
          left: r.left,
          top: r.top,
          width: r.width,
          height: r.height,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        };
      })()`,
      returnByValue: true,
    });
    const btnRect = btnRectRes?.result?.value;
    if (!btnRect || !Number.isFinite(btnRect.u) || !Number.isFinite(btnRect.v)) {
      throw new Error(`Invalid OOPIF button rect: ${JSON.stringify(btnRect)}`);
    }

    const targetPoint = mapQuadPoint(frameQuad, btnRect.u, btnRect.v);

    // Dispatch a genuine trusted mouse click sequence on the root tab session.
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: targetPoint.x,
      y: targetPoint.y,
    });
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: targetPoint.x,
      y: targetPoint.y,
      button: 'left',
      clickCount: 1,
    });
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: targetPoint.x,
      y: targetPoint.y,
      button: 'left',
      clickCount: 1,
    });

    // Condition-based wait for cross-origin postMessage confirming isTrusted === true.
    let clickMsg = null;
    try {
      clickMsg = await pollUntil(
        async () => {
          const parentCheck = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
            expression: 'window.__spikeState?.messages || []',
            returnByValue: true,
          });
          const messages = Array.isArray(parentCheck?.result?.value) ? parentCheck.result.value : [];
          return messages.find((m) => m?.originMatches === true && m?.data?.kind === 'oopif-click') || null;
        },
        3000,
        40,
        'Parent postMessage for trusted OOPIF click'
      );
    } catch (err) {
      const childState = await chrome.debugger.sendCommand(childTarget, 'Runtime.evaluate', {
        expression: 'window.__frameState',
        returnByValue: true,
      }).catch(() => null);
      const parentCheck = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression: `({
          scrollX,
          scrollY,
          hitId: document.elementFromPoint(${targetPoint.x}, ${targetPoint.y})?.id || null,
          hitClass: document.elementFromPoint(${targetPoint.x}, ${targetPoint.y})?.className || null,
          messages: window.__spikeState?.messages || [],
        })`,
        returnByValue: true,
      }).catch(() => null);
      return {
        id: 'oopif_flattened_session',
        status: 'fail',
        error: err instanceof Error ? err.message : String(err),
        detail: {
          frameQuad,
          btnRect,
          targetPoint,
          childState: childState?.result?.value || null,
          parentState: parentCheck?.result?.value || null,
        },
      };
    }

    const trustedClick = clickMsg?.data?.isTrusted === true;
    return {
      id: 'oopif_flattened_session',
      status: trustedClick ? 'pass' : 'fail',
      detail: {
        sessionIdPresent: true,
        childOrigin: childInfo.origin,
        observedSessionCount: observedSessions.length,
        parentReceivedClickMessage: true,
        isTrusted: trustedClick,
        viewportTarget: {
          x: Math.round(targetPoint.x * 10) / 10,
          y: Math.round(targetPoint.y * 10) / 10,
        },
        clickCoordsInFrame: {
          clientX: clickMsg.data.clientX,
          clientY: clickMsg.data.clientY,
        },
      },
    };
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
    await safeDetach(tabId);
  }
}

/**
 * Spike 2: Two-lane dialog handling.
 * - Asserts Page.handleJavaScriptDialog return promise (never swallows errors).
 * - Tests alert (accept: true), confirm (accept: false), prompt (accept: true + text).
 * - Tests a dialog triggered from inside the cross-origin OOPIF, dismissed on root session.
 */
async function runDialogsSpike(tabId, originA, originB) {
  const seenDialogs = [];
  const handleErrors = [];
  let pendingResponse = null;
  let pendingHandlePromise = null;
  let observedOopif = null;

  const onEvent = (source, method, params) => {
    if (source.tabId !== tabId) {
      return;
    }
    if (method === 'Target.attachedToTarget') {
      const info = params?.targetInfo;
      if (info?.type === 'iframe' && typeof info.url === 'string' && info.url.startsWith(originB)) {
        observedOopif = {
          sessionId: params.sessionId,
          url: info.url,
        };
      }
      return;
    }
    if (method !== 'Page.javascriptDialogOpening') {
      return;
    }

    const entry = {
      type: params?.type || '',
      message: params?.message || '',
      sessionId: source.sessionId || null,
    };
    seenDialogs.push(entry);

    if (pendingResponse) {
      const response = pendingResponse;
      pendingResponse = null;
      // Always respond on the root tab session (no sessionId) to prevent deadlock.
      pendingHandlePromise = chrome.debugger
        .sendCommand({ tabId }, 'Page.handleJavaScriptDialog', response)
        .then(() => ({ ok: true }))
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          handleErrors.push({ dialog: entry, error: message });
          return { ok: false, error: message };
        });
    }
  };

  chrome.debugger.onEvent.addListener(onEvent);
  try {
    await navigateAndWait(tabId, `${originA}/dialogs.html`);
    await chrome.debugger.attach({ tabId }, '1.3');
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable');

    const cases = [
      {
        btnId: 'btn-alert',
        response: { accept: true },
        expectedResult: 'alert:ok',
      },
      {
        btnId: 'btn-confirm',
        response: { accept: false },
        expectedResult: 'confirm:false',
      },
      {
        btnId: 'btn-prompt',
        response: { accept: true, promptText: 'agy-spike' },
        expectedResult: 'prompt:agy-spike',
      },
    ];

    const results = [];
    for (const item of cases) {
      pendingResponse = item.response;
      pendingHandlePromise = null;

      const evalOut = await withTimeout(
        chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
          expression: `document.getElementById(${JSON.stringify(item.btnId)}).click(); document.getElementById("dialog-result").textContent;`,
          userGesture: true,
          returnByValue: true,
        }),
        8000,
        `Dialog action (${item.btnId})`
      );

      if (!pendingHandlePromise) {
        throw new Error(`No Page.javascriptDialogOpening observed for ${item.btnId}`);
      }
      const handleOutcome = await withTimeout(pendingHandlePromise, 5000, `handleJavaScriptDialog (${item.btnId})`);
      if (!handleOutcome.ok) {
        throw new Error(`Page.handleJavaScriptDialog failed for ${item.btnId}: ${handleOutcome.error}`);
      }

      const actual = evalOut?.result?.value || '';
      results.push({
        btnId: item.btnId,
        expected: item.expectedResult,
        actual,
        ok: actual === item.expectedResult,
        handledOk: handleOutcome.ok,
      });
    }

    // Sub-case 4: Dialog triggered from inside cross-origin OOPIF, dismissed on root session.
    await navigateAndWait(tabId, `${originA}/oopif.html`);
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
    await chrome.debugger.sendCommand(
      { tabId },
      'Target.setAutoAttach',
      {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
        filter: [{ type: 'iframe', exclude: false }],
      }
    );

    const oopif = await pollUntil(
      () => observedOopif,
      5000,
      40,
      `OOPIF attach for dialog test (${originB})`
    );
    const childTarget = { tabId, sessionId: oopif.sessionId };
    await chrome.debugger.sendCommand(childTarget, 'Page.enable');

    pendingResponse = { accept: true };
    pendingHandlePromise = null;

    const oopifEval = await withTimeout(
      chrome.debugger.sendCommand(childTarget, 'Runtime.evaluate', {
        expression: 'document.getElementById("oopif-alert-btn").click(); window.__frameState?.lastDialogResult || "";',
        userGesture: true,
        returnByValue: true,
      }),
      8000,
      'OOPIF dialog action'
    );

    if (!pendingHandlePromise) {
      throw new Error('No Page.javascriptDialogOpening observed for OOPIF alert');
    }
    const oopifHandleOutcome = await withTimeout(pendingHandlePromise, 5000, 'handleJavaScriptDialog (oopif)');
    if (!oopifHandleOutcome.ok) {
      throw new Error(`Page.handleJavaScriptDialog failed for OOPIF alert: ${oopifHandleOutcome.error}`);
    }

    const oopifActual = oopifEval?.result?.value || '';
    results.push({
      btnId: 'oopif-alert-btn',
      expected: 'alert-closed',
      actual: oopifActual,
      ok: oopifActual === 'alert-closed',
      handledOk: oopifHandleOutcome.ok,
    });

    const allOk =
      handleErrors.length === 0 &&
      results.every((r) => r.ok && r.handledOk) &&
      seenDialogs.length === results.length;

    return {
      id: 'two_lane_dialogs',
      status: allOk ? 'pass' : 'fail',
      detail: {
        seenDialogs,
        results,
        handleErrors,
      },
    };
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
    await safeDetach(tabId);
  }
}

/**
 * Spike 3: Worker-side createImageBitmap + OffscreenCanvas.convertToBlob
 * on a screenshot captured directly from CDP Page.captureScreenshot, then
 * re-decode the output JPEG to verify dimensions and non-blank pixel content.
 */
async function runOffscreenCanvasSpike(tabId, originA) {
  let sourceBitmap = null;
  let decodedJpegBitmap = null;
  try {
    await navigateAndWait(tabId, `${originA}/canvas-check.html`);
    await chrome.debugger.attach({ tabId }, '1.3');

    const shot = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', {
      format: 'png',
    });
    const base64 = shot?.data;
    if (!base64) {
      throw new Error('Page.captureScreenshot returned empty data');
    }

    const pngBytes = base64ToUint8Array(base64);
    const pngBlob = new Blob([pngBytes], { type: 'image/png' });
    sourceBitmap = await createImageBitmap(pngBlob);
    const width = Math.max(1, Math.round(sourceBitmap.width / 2));
    const height = Math.max(1, Math.round(sourceBitmap.height / 2));

    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('OffscreenCanvas 2D context unavailable in Service Worker');
    }
    ctx.drawImage(sourceBitmap, 0, 0, width, height);
    sourceBitmap.close();
    sourceBitmap = null;

    const jpegBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
    const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());
    const hasJpegMagic =
      jpegBytes.length >= 3 &&
      jpegBytes[0] === 0xff &&
      jpegBytes[1] === 0xd8 &&
      jpegBytes[2] === 0xff;

    // Re-decode the produced JPEG and verify dimensions + non-blank pixel variance.
    decodedJpegBitmap = await createImageBitmap(jpegBlob);
    const dimensionsMatch = decodedJpegBitmap.width === width && decodedJpegBitmap.height === height;

    const inspectCanvas = new OffscreenCanvas(decodedJpegBitmap.width, decodedJpegBitmap.height);
    const inspectCtx = inspectCanvas.getContext('2d');
    if (!inspectCtx) {
      throw new Error('OffscreenCanvas 2D context unavailable for JPEG verification');
    }
    inspectCtx.drawImage(decodedJpegBitmap, 0, 0);
    const { data } = inspectCtx.getImageData(0, 0, decodedJpegBitmap.width, decodedJpegBitmap.height);

    let minLum = 255;
    let maxLum = 0;
    const quantizedColors = new Set();
    const stride = Math.max(1, Math.floor((data.length / 4) / 2000)) * 4;
    for (let i = 0; i < data.length; i += stride) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const lum = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
      if (lum < minLum) minLum = lum;
      if (lum > maxLum) maxLum = lum;
      quantizedColors.add(`${r >> 5}:${g >> 5}:${b >> 5}`);
    }
    const luminanceRange = maxLum - minLum;
    const nonBlank = luminanceRange > 40 && quantizedColors.size >= 4;

    const ok =
      jpegBlob.type === 'image/jpeg' &&
      jpegBytes.length > 0 &&
      hasJpegMagic &&
      dimensionsMatch &&
      nonBlank;

    return {
      id: 'worker_offscreen_canvas',
      status: ok ? 'pass' : 'fail',
      detail: {
        source: 'Page.captureScreenshot',
        pngBytes: pngBytes.length,
        jpegBytes: jpegBytes.length,
        jpegType: jpegBlob.type,
        resizedWidth: width,
        resizedHeight: height,
        decodedWidth: decodedJpegBitmap.width,
        decodedHeight: decodedJpegBitmap.height,
        dimensionsMatch,
        hasJpegMagic,
        luminanceRange,
        sampledDistinctColors: quantizedColors.size,
        nonBlank,
      },
    };
  } finally {
    if (sourceBitmap) sourceBitmap.close();
    if (decodedJpegBitmap) decodedJpegBitmap.close();
    await safeDetach(tabId);
  }
}

/**
 * Spike 4 (simulated): Persist active debug session in chrome.storage.session,
 * wipe simulated in-memory SW state, reconcile against chrome.debugger.getTargets()
 * requiring type === 'page' and exact URL match, then issue a post-reconcile
 * Runtime.evaluate through the restored attachment to prove commandability.
 * Note: Real MV3 Service Worker stop/wake is verified manually / in M1.
 */
async function runSwReconcileSpike(tabId, originA) {
  try {
    const targetUrl = `${originA}/canvas-check.html`;
    await navigateAndWait(tabId, targetUrl);
    await chrome.debugger.attach({ tabId }, '1.3');

    const persisted = {
      attachedTabId: tabId,
      expectedUrl: targetUrl,
      generation: '1',
      updatedAt: Date.now(),
    };
    inMemoryState = { ...persisted };
    await chrome.storage.session.set({ [SESSION_KEY]: persisted });

    // Simulate MV3 Service Worker in-memory state wipe.
    inMemoryState = {
      attachedTabId: null,
      expectedUrl: null,
      generation: null,
    };

    const restoredWrap = await chrome.storage.session.get(SESSION_KEY);
    const restored = restoredWrap?.[SESSION_KEY] || null;
    const targets = await chrome.debugger.getTargets();
    const matched = targets.find(
      (t) =>
        t.type === 'page' &&
        t.tabId === restored?.attachedTabId &&
        t.attached === true
    );

    const exactUrlMatch = Boolean(matched && restored && matched.url === restored.expectedUrl);
    let postReconcileEval = null;
    let commandable = false;

    if (matched && exactUrlMatch) {
      inMemoryState = {
        attachedTabId: matched.tabId,
        expectedUrl: restored.expectedUrl,
        generation: restored.generation,
      };
      const evalRes = await chrome.debugger.sendCommand(
        { tabId: matched.tabId },
        'Runtime.evaluate',
        {
          expression: '({ href: location.href, readyState: document.readyState })',
          returnByValue: true,
        }
      );
      postReconcileEval = evalRes?.result?.value || null;
      commandable = postReconcileEval?.href === targetUrl && postReconcileEval?.readyState === 'complete';
    }

    const ok = Boolean(restored && matched && exactUrlMatch && commandable);
    return {
      id: 'sw_state_reconciliation_simulated',
      status: ok ? 'pass' : 'fail',
      note: 'Simulated in-memory wipe only; real MV3 worker stop/wake is verified manually / in M1.',
      detail: {
        restoredFromStorage: Boolean(restored),
        totalDebuggerTargets: targets.length,
        matchedAttachedPageTarget: Boolean(matched),
        exactUrlMatch,
        postReconcileCommandable: commandable,
        postReconcileHref: postReconcileEval?.href || null,
      },
    };
  } finally {
    await chrome.storage.session.remove(SESSION_KEY);
    await safeDetach(tabId);
  }
}

async function runOneSpike(id, fn) {
  const startedAt = Date.now();
  try {
    const outcome = await fn();
    return {
      ...outcome,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      id,
      status: 'fail',
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - startedAt,
    };
  }
}

async function runAllSpikes(originA, originB, runId) {
  if (!ORIGIN_RE.test(originA) || !ORIGIN_RE.test(originB)) {
    throw new Error(`Invalid fixture origins: originA=${originA}, originB=${originB}`);
  }

  const workTab = await chrome.tabs.create({ url: `${originA}/health`, active: true });
  const tabId = workTab.id;
  if (typeof tabId !== 'number') {
    throw new Error('Failed to create spike work tab');
  }

  const results = [];
  try {
    results.push(await runOneSpike('oopif_flattened_session', () => runOopifSpike(tabId, originA, originB)));
    results.push(await runOneSpike('two_lane_dialogs', () => runDialogsSpike(tabId, originA, originB)));
    results.push(await runOneSpike('worker_offscreen_canvas', () => runOffscreenCanvasSpike(tabId, originA)));
    results.push(await runOneSpike('sw_state_reconciliation_simulated', () => runSwReconcileSpike(tabId, originA)));
  } finally {
    await safeDetach(tabId);
    try {
      await chrome.tabs.remove(tabId);
    } catch {
      // Ignore if already closed.
    }
  }

  const allPassed = results.every((r) => r.status === 'pass');
  const report = {
    ok: allPassed,
    runId: runId || 'manual',
    timestamp: new Date().toISOString(),
    originA,
    originB,
    userAgent: navigator.userAgent,
    spikes: results,
    manualChecks: [MANUAL_EXTENSION_FRAME_CHECK],
  };

  await chrome.storage.session.set({ [LAST_REPORT_KEY]: report });
  return report;
}

async function postReportViaHostTab(tabId, report) {
  await chrome.scripting.executeScript({
    target: { tabId },
    args: [report],
    func: async (payload) => {
      const statusEl = document.getElementById('status');
      const reportEl = document.getElementById('report');
      if (reportEl) {
        reportEl.textContent = JSON.stringify(payload, null, 2);
      }
      if (statusEl) {
        statusEl.textContent = payload.ok ? 'All automated spikes passed.' : 'One or more spikes failed.';
      }
      await fetch('/__spike_report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    },
  });
}

async function handleAutoStartTab(tabId, urlString) {
  if (autoRunInFlight) {
    return;
  }
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return;
  }
  if (parsed.pathname !== '/__spike_start' || parsed.searchParams.get('autorun') !== '1') {
    return;
  }

  const originA = parsed.searchParams.get('originA') || parsed.origin;
  const originB = parsed.searchParams.get('originB') || '';
  const runId = parsed.searchParams.get('runId') || '';
  if (!ORIGIN_RE.test(originA) || !ORIGIN_RE.test(originB) || !runId) {
    return;
  }

  if (handledAutoStartUrls.has(urlString)) {
    return;
  }
  handledAutoStartUrls.add(urlString);
  autoRunInFlight = true;
  try {
    const report = await runAllSpikes(originA, originB, runId);
    await postReportViaHostTab(tabId, report);
  } catch (err) {
    const fallbackReport = {
      ok: false,
      runId,
      timestamp: new Date().toISOString(),
      originA,
      originB,
      error: err instanceof Error ? err.message : String(err),
      spikes: [],
      manualChecks: [MANUAL_EXTENSION_FRAME_CHECK],
    };
    try {
      await postReportViaHostTab(tabId, fallbackReport);
    } catch {
      // Nothing else to do if runner tab was closed.
    }
  } finally {
    autoRunInFlight = false;
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab?.url) {
    handleAutoStartTab(tabId, tab.url);
  }
});

// Handle cold-start race where the launch tab completes before onUpdated registers.
chrome.tabs.query({ url: 'http://127.0.0.1/*' }).then((tabs) => {
  for (const tab of tabs) {
    if (typeof tab.id === 'number' && tab.status === 'complete' && tab.url) {
      handleAutoStartTab(tab.id, tab.url);
    }
  }
}).catch(() => {
  // Ignore transient query errors during startup.
});

chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('status.html') });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'get-last-report') {
    chrome.storage.session.get(LAST_REPORT_KEY).then((data) => {
      sendResponse({
        ok: true,
        report: data?.[LAST_REPORT_KEY] || null,
        manualChecks: [MANUAL_EXTENSION_FRAME_CHECK],
      });
    });
    return true;
  }

  if (message?.type === 'run-spikes') {
    const originA = typeof message.originA === 'string' ? message.originA.trim() : '';
    const originB = typeof message.originB === 'string' ? message.originB.trim() : '';
    runAllSpikes(originA, originB, 'manual')
      .then((report) => sendResponse({ ok: true, report }))
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return true;
  }

  return false;
});
