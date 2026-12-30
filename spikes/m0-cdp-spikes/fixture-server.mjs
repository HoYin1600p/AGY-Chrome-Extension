import http from 'node:http';
import { URL } from 'node:url';
import { pathToFileURL } from 'node:url';

const MAX_REPORT_BYTES = 1024 * 1024;

function sendHtml(res, html, statusCode = 200, extraHeaders = {}) {
  const body = Buffer.from(html, 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function sendJson(res, payload, statusCode = 200) {
  const body = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderIndexPage(originA, originB) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M0 CDP Fixture Server</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; line-height: 1.5; max-width: 780px; }
    code { background: #f2f4f7; padding: 2px 6px; border-radius: 4px; }
    ul { padding-left: 20px; }
  </style>
</head>
<body>
  <h1>M0 CDP Fixture Server</h1>
  <p>Origin A: <code>${escapeHtml(originA)}</code><br />Origin B: <code>${escapeHtml(originB)}</code></p>
  <ul>
    <li><a href="${escapeHtml(originA)}/oopif.html">/oopif.html</a> (originA embedding cross-origin originB iframe)</li>
    <li><a href="${escapeHtml(originB)}/frame.html">/frame.html</a> (originB child iframe page)</li>
    <li><a href="${escapeHtml(originA)}/dialogs.html">/dialogs.html</a> (alert, confirm, prompt, beforeunload)</li>
    <li><a href="${escapeHtml(originA)}/shadow-and-forms.html">/shadow-and-forms.html</a> (open/closed Shadow DOM, hidden file input, controlled input)</li>
    <li><a href="${escapeHtml(originA)}/canvas-check.html">/canvas-check.html</a> (high-contrast screenshot target for OffscreenCanvas)</li>
    <li><a href="${escapeHtml(originA)}/__spike_start">/__spike_start</a> (extension runner handshake page)</li>
    <li><a href="${escapeHtml(originA)}/health">/health</a> (JSON health check)</li>
  </ul>
</body>
</html>`;
}

function renderOopifPage(originA, originB) {
  const frameUrl = `${originB}/frame.html?parent=${encodeURIComponent(originA)}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>OOPIF Fixture (Origin A)</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; }
    .scroll-box {
      width: 680px;
      height: 360px;
      overflow: auto;
      border: 2px solid #334155;
      padding: 16px;
      background: #f8fafc;
    }
    .spacer { height: 120px; display: flex; align-items: center; color: #475569; }
    .transform-wrap {
      transform: translate(12px, 8px) rotate(0.5deg) scale(1.01);
      transform-origin: top left;
      border: 2px dashed #0284c7;
      padding: 12px;
      background: #e0f2fe;
    }
    .zoom-wrap {
      zoom: 1.1;
      border: 2px dotted #7c3aed;
      padding: 10px;
      background: #f5f3ff;
    }
    iframe {
      width: 460px;
      height: 260px;
      border: 2px solid #0f172a;
      background: #ffffff;
      display: block;
    }
    pre {
      background: #0f172a;
      color: #e2e8f0;
      padding: 12px;
      border-radius: 6px;
      overflow: auto;
      max-height: 220px;
    }
  </style>
</head>
<body>
  <h1>OOPIF Fixture (Origin A)</h1>
  <p>Parent origin: <code id="parent-origin">${escapeHtml(originA)}</code> | Expected frame origin: <code id="expected-frame-origin">${escapeHtml(originB)}</code></p>

  <div id="scroll-container" class="scroll-box">
    <div class="spacer">Scrolled container header spacer</div>
    <div id="transform-wrapper" class="transform-wrap">
      <div id="zoom-wrapper" class="zoom-wrap">
        <iframe
          id="oopif-frame"
          title="Cross-origin OOPIF target"
          src="${escapeHtml(frameUrl)}"
        ></iframe>
      </div>
    </div>
    <div class="spacer">Scrolled container footer spacer</div>
  </div>

  <h2>Parent Received Messages</h2>
  <pre id="event-log">[]</pre>

  <script>
    (() => {
      const expectedOrigin = ${JSON.stringify(originB)};
      const state = {
        origin: window.location.origin,
        expectedFrameOrigin: expectedOrigin,
        messages: [],
      };
      window.__spikeState = state;
      const logEl = document.getElementById('event-log');

      window.addEventListener('message', (event) => {
        const entry = {
          origin: event.origin,
          originMatches: event.origin === expectedOrigin,
          data: event.data,
          receivedAt: Date.now(),
        };
        state.messages.push(entry);
        logEl.textContent = JSON.stringify(state.messages, null, 2);
      });
    })();
  </script>
</body>
</html>`;
}

function renderFramePage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>OOPIF Child Frame (Origin B)</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 12px; font-size: 14px; }
    .row { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; flex-wrap: wrap; }
    button { padding: 6px 10px; cursor: pointer; }
    input { padding: 5px 8px; }
    pre {
      background: #f1f5f9;
      padding: 8px;
      border-radius: 4px;
      margin: 8px 0 0;
      font-size: 12px;
      max-height: 110px;
      overflow: auto;
    }
  </style>
</head>
<body>
  <strong>Child Frame (Origin B)</strong>
  <div class="row">
    <button id="oopif-btn" type="button">Target Button</button>
    <button id="nested-inc-btn" type="button">Counter: <span id="nested-counter">0</span></button>
    <button id="oopif-alert-btn" type="button">Trigger Frame Dialog</button>
  </div>
  <div class="row">
    <label for="oopif-input">Frame Input:</label>
    <input id="oopif-input" type="text" placeholder="type here" />
  </div>
  <pre id="frame-log">{}</pre>

  <script>
    (() => {
      const params = new URLSearchParams(window.location.search);
      const rawParent = params.get('parent') || '';
      const targetOrigin = /^http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(rawParent) ? rawParent : '*';
      const state = {
        origin: window.location.origin,
        clicks: 0,
        nestedCounter: 0,
        lastClick: null,
        inputEvents: [],
        lastDialogResult: null,
      };
      window.__frameState = state;

      const logEl = document.getElementById('frame-log');
      const counterEl = document.getElementById('nested-counter');

      function render(eventPayload) {
        logEl.textContent = JSON.stringify(state, null, 2);
        if (eventPayload && window.parent && window.parent !== window) {
          window.parent.postMessage(eventPayload, targetOrigin);
        }
      }

      document.getElementById('oopif-btn').addEventListener('click', (event) => {
        state.clicks += 1;
        state.nestedCounter += 1;
        counterEl.textContent = String(state.nestedCounter);
        state.lastClick = {
          isTrusted: event.isTrusted,
          clientX: event.clientX,
          clientY: event.clientY,
          screenX: event.screenX,
          screenY: event.screenY,
          clicks: state.clicks,
        };
        render({ kind: 'oopif-click', ...state.lastClick });
      });

      document.getElementById('nested-inc-btn').addEventListener('click', (event) => {
        state.nestedCounter += 1;
        counterEl.textContent = String(state.nestedCounter);
        render({
          kind: 'oopif-counter',
          nestedCounter: state.nestedCounter,
          isTrusted: event.isTrusted,
        });
      });

      document.getElementById('oopif-alert-btn').addEventListener('click', () => {
        alert('oopif-frame-dialog');
        state.lastDialogResult = 'alert-closed';
        render({ kind: 'oopif-dialog', result: state.lastDialogResult });
      });

      const inputEl = document.getElementById('oopif-input');
      inputEl.addEventListener('input', (event) => {
        state.inputEvents.push({
          type: 'input',
          value: inputEl.value,
          isTrusted: event.isTrusted,
        });
        render({ kind: 'oopif-input', value: inputEl.value, isTrusted: event.isTrusted });
      });

      render({ kind: 'oopif-ready', origin: window.location.origin });
    })();
  </script>
</body>
</html>`;
}

function renderDialogsPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Dialogs Fixture</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; line-height: 1.5; }
    .controls { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 16px; }
    button { padding: 8px 14px; cursor: pointer; }
    pre { background: #0f172a; color: #e2e8f0; padding: 12px; border-radius: 6px; }
  </style>
</head>
<body>
  <h1>Dialogs Fixture</h1>
  <div class="controls">
    <button id="btn-alert" type="button">Trigger Alert</button>
    <button id="btn-confirm" type="button">Trigger Confirm</button>
    <button id="btn-prompt" type="button">Trigger Prompt</button>
    <button id="btn-arm-beforeunload" type="button">Arm beforeunload</button>
    <button id="btn-disarm-beforeunload" type="button">Disarm beforeunload</button>
    <a id="link-leave" href="/canvas-check.html">Navigate Away</a>
  </div>
  <p>Last result: <strong id="dialog-result">none</strong></p>
  <p>beforeunload armed: <strong id="beforeunload-status">false</strong></p>
  <pre id="event-log">[]</pre>

  <script>
    (() => {
      const state = {
        beforeUnloadArmed: false,
        lastResult: null,
        history: [],
      };
      window.__dialogState = state;

      const resultEl = document.getElementById('dialog-result');
      const buStatusEl = document.getElementById('beforeunload-status');
      const logEl = document.getElementById('event-log');

      function record(kind, result) {
        state.lastResult = { kind, result };
        state.history.push({ kind, result, at: Date.now() });
        resultEl.textContent = kind + ':' + String(result);
        logEl.textContent = JSON.stringify(state.history, null, 2);
      }

      document.getElementById('btn-alert').addEventListener('click', () => {
        alert('spike-alert');
        record('alert', 'ok');
      });

      document.getElementById('btn-confirm').addEventListener('click', () => {
        const accepted = confirm('spike-confirm');
        record('confirm', accepted);
      });

      document.getElementById('btn-prompt').addEventListener('click', () => {
        const value = prompt('spike-prompt', 'default-value');
        record('prompt', value);
      });

      window.addEventListener('beforeunload', (event) => {
        if (!state.beforeUnloadArmed) {
          return;
        }
        event.preventDefault();
        event.returnValue = '';
      });

      document.getElementById('btn-arm-beforeunload').addEventListener('click', () => {
        state.beforeUnloadArmed = true;
        buStatusEl.textContent = 'true';
        record('beforeunload', 'armed');
      });

      document.getElementById('btn-disarm-beforeunload').addEventListener('click', () => {
        state.beforeUnloadArmed = false;
        buStatusEl.textContent = 'false';
        record('beforeunload', 'disarmed');
      });
    })();
  </script>
</body>
</html>`;
}

function renderShadowAndFormsPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Shadow DOM & Forms Fixture</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; line-height: 1.5; max-width: 820px; }
    section { border: 1px solid #cbd5e1; border-radius: 6px; padding: 14px; margin-bottom: 14px; }
    .visually-hidden {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }
    .file-label {
      display: inline-block;
      padding: 6px 12px;
      border: 1px solid #334155;
      border-radius: 4px;
      cursor: pointer;
      background: #f8fafc;
    }
    pre { background: #0f172a; color: #e2e8f0; padding: 10px; border-radius: 6px; overflow: auto; }
  </style>
</head>
<body>
  <h1>Shadow DOM &amp; Forms Fixture</h1>

  <section>
    <h2>1. Open Shadow DOM Host</h2>
    <div id="open-shadow-host"></div>
  </section>

  <section>
    <h2>2. Closed Shadow DOM Host</h2>
    <div id="closed-shadow-host"></div>
  </section>

  <section>
    <h2>3. Visually-Hidden File Input</h2>
    <label class="file-label" for="hidden-file-input">Choose Files</label>
    <input id="hidden-file-input" class="visually-hidden" type="file" multiple />
    <p>Selected files: <span id="file-summary">none</span></p>
  </section>

  <section>
    <h2>4. React-Style Controlled Input</h2>
    <label for="controlled-input">Controlled value:</label>
    <input id="controlled-input" type="text" value="" />
    <p>Canonical state: <code id="controlled-state">""</code></p>
    <pre id="controlled-log">{}</pre>
  </section>

  <script>
    (() => {
      const state = {
        openShadow: { clicks: 0, value: '', lastTrusted: null },
        closedShadow: { clicks: 0, value: '', lastTrusted: null },
        files: [],
        controlled: {
          canonicalValue: '',
          beforeinputCount: 0,
          inputCount: 0,
          changeCount: 0,
          lastBeforeInputTrusted: null,
          lastInputTrusted: null,
          lastChangeTrusted: null,
          lastInputType: null,
          lastData: null,
        },
      };
      window.__formState = state;

      // Open Shadow DOM
      const openHost = document.getElementById('open-shadow-host');
      const openRoot = openHost.attachShadow({ mode: 'open' });
      openRoot.innerHTML =
        '<button id="open-shadow-btn" type="button">Open Shadow Button</button> ' +
        '<input id="open-shadow-input" type="text" placeholder="open shadow input" /> ' +
        '<span id="open-shadow-status">clicks=0</span>';
      const openStatus = openRoot.getElementById('open-shadow-status');
      openRoot.getElementById('open-shadow-btn').addEventListener('click', (event) => {
        state.openShadow.clicks += 1;
        state.openShadow.lastTrusted = event.isTrusted;
        openStatus.textContent = 'clicks=' + state.openShadow.clicks + ' trusted=' + event.isTrusted;
      });
      openRoot.getElementById('open-shadow-input').addEventListener('input', (event) => {
        state.openShadow.value = event.target.value;
        state.openShadow.lastTrusted = event.isTrusted;
      });

      // Closed Shadow DOM
      const closedHost = document.getElementById('closed-shadow-host');
      const closedRoot = closedHost.attachShadow({ mode: 'closed' });
      closedRoot.innerHTML =
        '<button id="closed-shadow-btn" type="button">Closed Shadow Button</button> ' +
        '<input id="closed-shadow-input" type="text" placeholder="closed shadow input" /> ' +
        '<span id="closed-shadow-status">clicks=0</span>';
      const closedStatus = closedRoot.getElementById('closed-shadow-status');
      closedRoot.getElementById('closed-shadow-btn').addEventListener('click', (event) => {
        state.closedShadow.clicks += 1;
        state.closedShadow.lastTrusted = event.isTrusted;
        closedHost.dataset.clicks = String(state.closedShadow.clicks);
        closedHost.dataset.lastTrusted = String(event.isTrusted);
        closedStatus.textContent = 'clicks=' + state.closedShadow.clicks + ' trusted=' + event.isTrusted;
      });
      closedRoot.getElementById('closed-shadow-input').addEventListener('input', (event) => {
        state.closedShadow.value = event.target.value;
        state.closedShadow.lastTrusted = event.isTrusted;
        closedHost.dataset.value = event.target.value;
      });

      // Hidden file input
      const fileInput = document.getElementById('hidden-file-input');
      const fileSummary = document.getElementById('file-summary');
      fileInput.addEventListener('change', () => {
        state.files = Array.from(fileInput.files || []).map((f) => ({
          name: f.name,
          size: f.size,
          type: f.type,
        }));
        fileSummary.textContent = state.files.length
          ? state.files.map((f) => f.name + ' (' + f.size + 'B)').join(', ')
          : 'none';
      });

      // React-style controlled input (tracks beforeinput/input/change and guards canonical state)
      const controlledInput = document.getElementById('controlled-input');
      const controlledStateEl = document.getElementById('controlled-state');
      const controlledLogEl = document.getElementById('controlled-log');
      const nativeValueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;

      function syncControlled() {
        controlledStateEl.textContent = JSON.stringify(state.controlled.canonicalValue);
        controlledLogEl.textContent = JSON.stringify(state.controlled, null, 2);
      }

      controlledInput.addEventListener('beforeinput', (event) => {
        state.controlled.beforeinputCount += 1;
        state.controlled.lastBeforeInputTrusted = event.isTrusted;
        state.controlled.lastInputType = event.inputType || null;
        state.controlled.lastData = event.data ?? null;
        syncControlled();
      });

      controlledInput.addEventListener('input', (event) => {
        state.controlled.inputCount += 1;
        state.controlled.lastInputTrusted = event.isTrusted;
        state.controlled.canonicalValue = controlledInput.value;
        nativeValueSetter.call(controlledInput, state.controlled.canonicalValue);
        syncControlled();
      });

      controlledInput.addEventListener('change', (event) => {
        state.controlled.changeCount += 1;
        state.controlled.lastChangeTrusted = event.isTrusted;
        syncControlled();
      });

      syncControlled();
    })();
  </script>
</body>
</html>`;
}

function renderCanvasCheckPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Canvas Check Fixture</title>
  <style>
    html, body { margin: 0; padding: 0; background: #0f172a; color: #f8fafc; font-family: system-ui, sans-serif; }
    .grid {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      width: 640px;
      height: 360px;
      margin: 24px;
      border: 4px solid #ffffff;
    }
    .cell { display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 20px; }
    .c1 { background: #ef4444; }
    .c2 { background: #f59e0b; color: #0f172a; }
    .c3 { background: #10b981; color: #0f172a; }
    .c4 { background: #3b82f6; }
    .c5 { background: #8b5cf6; }
    .c6 { background: #ec4899; }
    .c7 { background: #06b6d4; color: #0f172a; }
    .c8 { background: #f8fafc; color: #0f172a; }
    .caption { margin: 0 24px 24px; font-size: 14px; color: #cbd5e1; }
  </style>
</head>
<body>
  <div class="grid" id="canvas-pattern">
    <div class="cell c1">A1</div>
    <div class="cell c2">B1</div>
    <div class="cell c3">C1</div>
    <div class="cell c4">D1</div>
    <div class="cell c5">A2</div>
    <div class="cell c6">B2</div>
    <div class="cell c7">C2</div>
    <div class="cell c8">D2</div>
  </div>
  <p class="caption">Deterministic target for MV3 Service Worker createImageBitmap + OffscreenCanvas.convertToBlob verification.</p>
</body>
</html>`;
}

function renderSpikeStartPage(originA, originB) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M0 CDP Spike Runner</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; line-height: 1.5; max-width: 780px; }
    pre { background: #0f172a; color: #e2e8f0; padding: 12px; border-radius: 6px; overflow: auto; }
  </style>
</head>
<body>
  <h1>M0 CDP Spike Runner</h1>
  <p id="status">Waiting for spike-ext Service Worker...</p>
  <p>Origin A: <code>${escapeHtml(originA)}</code> | Origin B: <code>${escapeHtml(originB)}</code></p>
  <pre id="report">pending</pre>
</body>
</html>`;
}

function renderM3ActionsPage(originA) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M3 Actions Fixture</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; line-height: 1.4; }
    section { border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px 14px; margin-bottom: 12px; }
    .row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin: 6px 0; }
    button { padding: 6px 12px; cursor: pointer; }
    .occluded-wrap { position: relative; display: inline-block; width: 180px; height: 40px; }
    #occluded-btn { width: 180px; height: 40px; }
    #occlusion-overlay {
      position: absolute;
      inset: 0;
      background: rgba(239, 68, 68, 0.72);
      color: #ffffff;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 10;
      cursor: not-allowed;
    }
    .styled-check-wrap { position: relative; display: inline-block; width: 150px; height: 32px; }
    #form-checkbox { position: absolute; left: 4px; top: 8px; width: 16px; height: 16px; z-index: 1; }
    #form-checkbox-label {
      position: absolute;
      inset: 0;
      background: #dbeafe;
      border: 1px solid #2563eb;
      border-radius: 4px;
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 2;
      cursor: pointer;
    }
    #hover-target {
      display: inline-block;
      padding: 8px 16px;
      border: 2px solid #0284c7;
      border-radius: 6px;
      background: #e0f2fe;
    }
    .drag-arena { display: flex; gap: 24px; align-items: center; margin-top: 6px; }
    .drag-box {
      width: 110px;
      height: 54px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: 6px;
      font-weight: 600;
      user-select: none;
    }
    #drag-source { background: #fde68a; border: 2px solid #d97706; cursor: grab; }
    #drag-target { background: #bbf7d0; border: 2px dashed #16a34a; }
    #html5-drag-source { background: #ddd6fe; border: 2px solid #7c3aed; cursor: grab; }
    #html5-drag-target { background: #fbcfe8; border: 2px dashed #db2777; }
    #inner-scroll {
      width: 420px;
      height: 180px;
      overflow: auto;
      border: 2px solid #334155;
      background: #f8fafc;
      padding: 8px;
    }
    #inner-scroll-content { width: 900px; height: 900px; background: linear-gradient(135deg, #f1f5f9 0%, #bae6fd 100%); }
    .tall-spacer { height: 2200px; background: linear-gradient(180deg, #ffffff 0%, #e2e8f0 100%); margin-top: 12px; padding: 12px; }
  </style>
</head>
<body>
  <h1>M3 Actions Fixture</h1>

  <section id="sec-click">
    <h2>Click &amp; Occlusion</h2>
    <div class="row">
      <button id="trusted-click-btn" type="button">Trusted Click</button>
      <span id="click-status">clicks=0 trusted=none</span>
      <div class="occluded-wrap">
        <button id="occluded-btn" type="button">Occluded Target</button>
        <div id="occlusion-overlay">Overlay</div>
      </div>
      <span id="occluded-status">occluded-clicks=0 overlay-clicks=0</span>
      <button id="post-cancel-btn" type="button">Post Cancel Button</button>
      <span id="post-cancel-status">post-cancel-clicks=0</span>
    </div>
  </section>

  <section id="sec-type">
    <h2>Type &amp; Press Key</h2>
    <form id="type-form">
      <div class="row">
        <label for="type-input">Type Input:</label>
        <input id="type-input" type="text" value="initial-text" />
        <button id="type-submit-btn" type="submit">Submit Type</button>
        <span id="type-status">submits=0 key=none value=initial-text</span>
      </div>
    </form>
  </section>

  <section id="sec-form">
    <h2>Full Form</h2>
    <form id="full-form">
      <div class="row">
        <label for="form-text">Name:</label>
        <input id="form-text" type="text" value="" />
        <label for="form-select">Choice:</label>
        <select id="form-select">
          <option value="a" selected>Alpha</option>
          <option value="b">Bravo</option>
          <option value="c">Charlie</option>
        </select>
        <span class="styled-check-wrap">
          <input id="form-checkbox" type="checkbox" />
          <label id="form-checkbox-label" for="form-checkbox">Agree Terms</label>
        </span>
        <label><input id="form-radio-1" type="radio" name="grp" value="opt1" checked /> Opt 1</label>
        <label><input id="form-radio-2" type="radio" name="grp" value="opt2" /> Opt 2</label>
        <button id="form-submit" type="submit">Submit Form</button>
      </div>
    </form>
    <p id="form-status">select=a input=0 change=0 inputTrusted=none changeTrusted=none checked=false radio=opt1 submitted=0</p>
  </section>

  <section id="sec-pointer">
    <h2>Pointer, Drag &amp; HTML5 DnD</h2>
    <div class="row">
      <div id="hover-target" role="button" tabindex="0" aria-label="Hover Target">Hover Target</div>
      <span id="hover-status">hovered=false count=0</span>
    </div>
    <div class="drag-arena">
      <div id="drag-source" class="drag-box" role="button" tabindex="0" aria-label="Drag Source">Drag Source</div>
      <div id="drag-target" class="drag-box" role="button" tabindex="0" aria-label="Drag Target">Drag Target</div>
      <span id="drag-status">down=0 moves=0 up=0 dropped=false active=false</span>
    </div>
    <div class="drag-arena">
      <div id="html5-drag-source" class="drag-box" role="button" tabindex="0" aria-label="HTML5 Source" draggable="true">HTML5 Source</div>
      <div id="html5-drag-target" class="drag-box" role="button" tabindex="0" aria-label="HTML5 Target">HTML5 Target</div>
      <span id="html5-status">dragstart=0 dragover=0 drop=0 data=none</span>
    </div>
  </section>

  <section id="sec-wait">
    <h2>Slow Fetch &amp; Dynamic Wait Triggers</h2>
    <div class="row">
      <button id="btn-slow-fetch" type="button">Slow Fetch</button>
      <span id="slow-status">slow-done=0</span>
      <button id="btn-reveal-delayed" type="button">Reveal Delayed</button>
      <span id="delayed-slot"></span>
      <button id="btn-hide-target" type="button">Hide Target</button>
      <button id="btn-detach-target" type="button">Detach Target</button>
      <button id="btn-inc-counter" type="button">Inc Counter</button>
      <div id="wait-target" role="status" aria-label="Wait Target Visible">Wait Target Visible</div>
      <span id="multi-counter">counter=0</span>
      <a id="link-large-text" href="${escapeHtml(originA)}/m3-large-text.html">Large Text</a>
    </div>
  </section>

  <section id="sec-scroll">
    <h2>Scrollable Container &amp; Viewport</h2>
    <p id="scroll-readout">winX=0 winY=0 boxX=0 boxY=0</p>
    <div id="inner-scroll" role="region" tabindex="0" aria-label="Inner scrollable container">
      <div id="inner-scroll-content">
        <p style="padding:12px;margin:0;">Inner scrollable container</p>
      </div>
    </div>
  </section>

  <section id="sec-extra-inputs">
    <h2>Extra ClearFirst Inputs, Nested Button &amp; Moving Slider</h2>
    <div class="row">
      <label for="form-email">Email Input:</label>
      <input id="form-email" type="email" value="old@example.com" />
      <label for="form-number">Number Input:</label>
      <input id="form-number" type="number" value="12" />
      <div id="m3-shadow-host"></div>
      <div id="m3-contenteditable" contenteditable="true" role="textbox" aria-label="Editable Div" style="min-width:120px;border:1px solid #64748b;padding:4px 8px;">old-editable</div>
      <div id="bare-ce" contenteditable role="textbox" aria-label="Bare Editable" style="min-width:100px;border:1px solid #64748b;padding:4px 8px;">bare-old</div>
      <div id="multi-ce" contenteditable="true" role="textbox" aria-label="Multi Paragraph Editable" style="min-width:140px;border:1px solid #64748b;padding:4px 8px;"><p>First para</p><p>Second para</p></div>
      <div id="prewrap-ce" contenteditable="true" role="textbox" aria-label="Prewrap Editable" style="min-width:120px;border:1px solid #64748b;padding:4px 8px;white-space:pre-wrap;">  line one
line two  </div>
    </div>
    <p id="extra-inputs-status">email=old@example.com num=12 shadow=shadow-old ce=old-editable bare=bare-old multi=First paraSecond para prewrap=line one line two</p>
    <div class="row">
      <button id="nested-btn" type="button"><span>Save</span></button>
      <span id="nested-btn-status">nested-key=none</span>
      <div id="slider-track" style="position:relative;width:240px;height:40px;background:#e2e8f0;border:2px solid #475569;border-radius:6px;">
        <div id="slider-thumb" role="slider" tabindex="0" aria-label="Slider Thumb" style="position:absolute;left:4px;top:4px;width:36px;height:32px;background:#0284c7;color:#fff;border-radius:4px;display:flex;align-items:center;justify-content:center;cursor:grab;user-select:none;">T</div>
        <div id="slider-end" role="region" aria-label="Slider End" style="position:absolute;right:4px;top:4px;width:36px;height:32px;border:2px dashed #16a34a;border-radius:4px;box-sizing:border-box;"></div>
      </div>
      <span id="slider-status">slider-moved=false slider-dropped=false</span>
    </div>
  </section>

  <div class="tall-spacer">Tall viewport bottom spacer</div>

  <script>
    (() => {
      let clicks = 0;
      let occludedClicks = 0;
      let overlayClicks = 0;
      let postCancelClicks = 0;
      let typeSubmits = 0;
      let lastKey = 'none';
      let selectInputCount = 0;
      let selectChangeCount = 0;
      let selectInputTrusted = 'none';
      let selectChangeTrusted = 'none';
      let formSubmitted = 0;
      let hoverCount = 0;
      let dragDown = 0;
      let dragMoves = 0;
      let dragUp = 0;
      let dragActive = false;
      let dragDropped = false;
      let h5Start = 0;
      let h5Over = 0;
      let h5Drop = 0;
      let h5Data = 'none';
      let slowDone = 0;
      let multiCounter = 0;

      const clickStatus = document.getElementById('click-status');
      const occludedStatus = document.getElementById('occluded-status');
      const postCancelStatus = document.getElementById('post-cancel-status');
      const typeInput = document.getElementById('type-input');
      const typeStatus = document.getElementById('type-status');
      const formText = document.getElementById('form-text');
      const formSelect = document.getElementById('form-select');
      const formCheckbox = document.getElementById('form-checkbox');
      const formRadio1 = document.getElementById('form-radio-1');
      const formRadio2 = document.getElementById('form-radio-2');
      const formStatus = document.getElementById('form-status');
      const hoverStatus = document.getElementById('hover-status');
      const dragStatus = document.getElementById('drag-status');
      const h5Status = document.getElementById('html5-status');
      const scrollBox = document.getElementById('inner-scroll');
      const scrollReadout = document.getElementById('scroll-readout');

      function updateTypeStatus() {
        typeStatus.textContent =
          'submits=' + typeSubmits + ' key=' + lastKey + ' value=' + typeInput.value;
      }

      function updateFormStatus() {
        const radio = formRadio2.checked ? 'opt2' : (formRadio1.checked ? 'opt1' : 'none');
        formStatus.textContent =
          'text=' + formText.value +
          ' select=' + formSelect.value +
          ' input=' + selectInputCount +
          ' change=' + selectChangeCount +
          ' inputTrusted=' + selectInputTrusted +
          ' changeTrusted=' + selectChangeTrusted +
          ' checked=' + String(formCheckbox.checked) +
          ' radio=' + radio +
          ' submitted=' + formSubmitted;
      }

      function updateDragStatus() {
        dragStatus.textContent =
          'down=' + dragDown +
          ' moves=' + dragMoves +
          ' up=' + dragUp +
          ' dropped=' + String(dragDropped) +
          ' active=' + String(dragActive);
      }

      function updateScrollReadout() {
        scrollReadout.textContent =
          'winX=' + Math.round(window.scrollX) +
          ' winY=' + Math.round(window.scrollY) +
          ' boxX=' + Math.round(scrollBox.scrollLeft) +
          ' boxY=' + Math.round(scrollBox.scrollTop);
      }

      document.getElementById('trusted-click-btn').addEventListener('click', (e) => {
        clicks += 1;
        clickStatus.textContent = 'clicks=' + clicks + ' trusted=' + String(e.isTrusted);
      });

      document.getElementById('occluded-btn').addEventListener('click', () => {
        occludedClicks += 1;
        occludedStatus.textContent = 'occluded-clicks=' + occludedClicks + ' overlay-clicks=' + overlayClicks;
      });

      document.getElementById('occlusion-overlay').addEventListener('click', () => {
        overlayClicks += 1;
        occludedStatus.textContent = 'occluded-clicks=' + occludedClicks + ' overlay-clicks=' + overlayClicks;
      });

      document.getElementById('post-cancel-btn').addEventListener('click', () => {
        postCancelClicks += 1;
        postCancelStatus.textContent = 'post-cancel-clicks=' + postCancelClicks;
      });

      typeInput.addEventListener('keydown', (e) => {
        lastKey = e.key;
        updateTypeStatus();
      });
      typeInput.addEventListener('input', updateTypeStatus);
      document.getElementById('type-form').addEventListener('submit', (e) => {
        e.preventDefault();
        typeSubmits += 1;
        updateTypeStatus();
      });

      formText.addEventListener('input', updateFormStatus);
      formSelect.addEventListener('input', (e) => {
        selectInputCount += 1;
        selectInputTrusted = String(e.isTrusted);
        updateFormStatus();
      });
      formSelect.addEventListener('change', (e) => {
        selectChangeCount += 1;
        selectChangeTrusted = String(e.isTrusted);
        updateFormStatus();
      });
      formCheckbox.addEventListener('change', updateFormStatus);
      formRadio1.addEventListener('change', updateFormStatus);
      formRadio2.addEventListener('change', updateFormStatus);
      document.getElementById('full-form').addEventListener('submit', (e) => {
        e.preventDefault();
        formSubmitted += 1;
        updateFormStatus();
      });

      document.getElementById('hover-target').addEventListener('mouseenter', () => {
        hoverCount += 1;
        hoverStatus.textContent = 'hovered=true count=' + hoverCount;
      });

      let dragAttempt = 0;
      let activeDragAttempt = 0;
      function sendDragBeacon(kind, attemptId) {
        try {
          fetch(
            '/m3-drag-event?kind=' + encodeURIComponent(kind) +
              '&attempt=' + encodeURIComponent(String(attemptId)) +
              '&active=' + String(dragActive) +
              '&dropped=' + String(dragDropped),
            {
              method: 'POST',
              keepalive: true,
            },
          ).catch(() => {});
        } catch {}
      }

      const dragSource = document.getElementById('drag-source');
      const dragTarget = document.getElementById('drag-target');
      dragSource.addEventListener('mousedown', () => {
        dragAttempt += 1;
        activeDragAttempt = dragAttempt;
        dragDropped = false;
        dragDown += 1;
        dragActive = true;
        updateDragStatus();
        sendDragBeacon('mousedown', activeDragAttempt);
      });
      window.addEventListener('mousemove', () => {
        if (dragActive) {
          dragMoves += 1;
          updateDragStatus();
          if (dragMoves === 1) {
            sendDragBeacon('mousemove', activeDragAttempt);
          }
        }
      });
      dragTarget.addEventListener('mouseup', () => {
        if (dragActive) {
          dragDropped = true;
          sendDragBeacon('drop', activeDragAttempt);
        }
      });
      window.addEventListener('mouseup', () => {
        const curAttempt = activeDragAttempt;
        activeDragAttempt = 0;
        dragUp += 1;
        dragActive = false;
        updateDragStatus();
        if (curAttempt > 0) {
          sendDragBeacon('mouseup', curAttempt);
        }
      });

      const h5Source = document.getElementById('html5-drag-source');
      const h5Target = document.getElementById('html5-drag-target');
      function updateH5Status() {
        h5Status.textContent =
          'dragstart=' + h5Start +
          ' dragover=' + h5Over +
          ' drop=' + h5Drop +
          ' data=' + h5Data;
      }
      h5Source.addEventListener('dragstart', (e) => {
        h5Start += 1;
        if (e.dataTransfer) {
          e.dataTransfer.setData('text/plain', 'drag-payload-ok');
        }
        updateH5Status();
      });
      h5Target.addEventListener('dragover', (e) => {
        e.preventDefault();
        h5Over += 1;
        updateH5Status();
      });
      h5Target.addEventListener('drop', (e) => {
        e.preventDefault();
        h5Drop += 1;
        h5Data = (e.dataTransfer && e.dataTransfer.getData('text/plain')) || 'empty';
        updateH5Status();
      });

      document.getElementById('btn-slow-fetch').addEventListener('click', async () => {
        const res = await fetch('/m3-slow?ms=400');
        await res.json();
        slowDone += 1;
        document.getElementById('slow-status').textContent = 'slow-done=' + slowDone;
      });
      if (new URLSearchParams(window.location.search).get('slowLoad') === '1') {
        fetch('/m3-slow?ms=400').then((r) => r.json()).then(() => {
          slowDone += 1;
          document.getElementById('slow-status').textContent = 'slow-done=' + slowDone;
        }).catch(() => {});
      }

      const emailInput = document.getElementById('form-email');
      const numberInput = document.getElementById('form-number');
      const ceDiv = document.getElementById('m3-contenteditable');
      const bareCeDiv = document.getElementById('bare-ce');
      const multiCeDiv = document.getElementById('multi-ce');
      const prewrapCeDiv = document.getElementById('prewrap-ce');
      const extraStatus = document.getElementById('extra-inputs-status');
      const shadowHost = document.getElementById('m3-shadow-host');
      const shadowRoot = shadowHost.attachShadow({ mode: 'open' });
      shadowRoot.innerHTML = '<input id="m3-shadow-input" type="text" value="shadow-old" aria-label="Shadow Clear Input" />';
      const shadowInput = shadowRoot.getElementById('m3-shadow-input');
      function updateExtraStatus() {
        extraStatus.textContent =
          'email=' + emailInput.value +
          ' num=' + numberInput.value +
          ' shadow=' + shadowInput.value +
          ' ce=' + (ceDiv.textContent || '').trim() +
          ' bare=' + (bareCeDiv.textContent || '').trim() +
          ' multi=' + (multiCeDiv.textContent || '').trim() +
          ' multi-html=' + JSON.stringify(multiCeDiv.innerHTML || '') +
          ' multi-lines=' + JSON.stringify(Array.from(multiCeDiv.children).map((el) => el.textContent || '')) +
          ' prewrap-json=' + JSON.stringify(prewrapCeDiv.textContent || '');
      }
      emailInput.addEventListener('input', updateExtraStatus);
      numberInput.addEventListener('input', updateExtraStatus);
      shadowInput.addEventListener('input', updateExtraStatus);
      ceDiv.addEventListener('input', updateExtraStatus);
      bareCeDiv.addEventListener('input', updateExtraStatus);
      multiCeDiv.addEventListener('input', updateExtraStatus);
      prewrapCeDiv.addEventListener('input', updateExtraStatus);
      updateExtraStatus();

      const nestedBtn = document.getElementById('nested-btn');
      const nestedBtnStatus = document.getElementById('nested-btn-status');
      nestedBtn.addEventListener('keydown', (e) => {
        nestedBtnStatus.textContent = 'nested-key=' + e.key;
      });

      const sliderTrack = document.getElementById('slider-track');
      const sliderThumb = document.getElementById('slider-thumb');
      const sliderStatus = document.getElementById('slider-status');
      let sliderDragging = false;
      let sliderMoved = false;
      let sliderDropped = false;
      function updateSliderStatus() {
        sliderStatus.textContent =
          'slider-moved=' + String(sliderMoved) + ' slider-dropped=' + String(sliderDropped);
      }
      sliderThumb.addEventListener('mousedown', (e) => {
        e.preventDefault();
        sliderDragging = true;
      });
      window.addEventListener('mousemove', (e) => {
        if (!sliderDragging) return;
        const rect = sliderTrack.getBoundingClientRect();
        const maxLeft = Math.max(0, rect.width - sliderThumb.offsetWidth - 8);
        const nextLeft = Math.max(4, Math.min(maxLeft + 4, e.clientX - rect.left - sliderThumb.offsetWidth / 2));
        sliderThumb.style.left = Math.round(nextLeft) + 'px';
        sliderMoved = true;
        updateSliderStatus();
      });
      window.addEventListener('mouseup', () => {
        if (!sliderDragging) return;
        sliderDragging = false;
        const leftPx = Number.parseFloat(sliderThumb.style.left || '4');
        if (leftPx > 120) {
          sliderDropped = true;
        }
        updateSliderStatus();
      });
      document.getElementById('btn-reveal-delayed').addEventListener('click', () => {
        const slot = document.getElementById('delayed-slot');
        slot.textContent = '';
        setTimeout(() => {
          slot.textContent = 'DYNAMIC_READY';
        }, 350);
      });
      document.getElementById('btn-hide-target').addEventListener('click', () => {
        const target = document.getElementById('wait-target');
        if (target) target.style.display = 'none';
      });
      document.getElementById('btn-detach-target').addEventListener('click', () => {
        const target = document.getElementById('wait-target');
        if (target) target.remove();
      });
      document.getElementById('btn-inc-counter').addEventListener('click', () => {
        multiCounter += 1;
        document.getElementById('multi-counter').textContent = 'counter=' + multiCounter;
      });

      window.addEventListener('scroll', updateScrollReadout, { passive: true });
      scrollBox.addEventListener('scroll', updateScrollReadout, { passive: true });
      updateFormStatus();
      updateTypeStatus();
      updateDragStatus();
      updateH5Status();
      updateScrollReadout();
    })();
  </script>
</body>
</html>`;
}

function renderM3DialogsPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M3 Dialogs Fixture</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; line-height: 1.5; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
    button { padding: 8px 12px; cursor: pointer; }
    input { padding: 6px 8px; }
  </style>
</head>
<body>
  <h1>M3 Dialogs Fixture</h1>
  <div class="row">
    <button id="btn-decisive-confirm" type="button">Decisive Confirm</button>
    <button id="btn-mousedown-confirm" type="button">Mousedown Confirm</button>
    <button id="btn-chained-dialog" type="button">Chained Confirm Alert</button>
    <button id="btn-oversized-alert" type="button">Oversized Alert</button>
    <button id="btn-prompt-dialog" type="button">Prompt Dialog</button>
    <button id="btn-delayed-alert" type="button">Delayed Alert</button>
    <button id="btn-arm-bu" type="button">Arm BeforeUnload</button>
    <button id="btn-disarm-bu" type="button">Disarm BeforeUnload</button>
  </div>
  <div class="row">
    <label for="input-alert-trigger">Alert On Input:</label>
    <input id="input-alert-trigger" type="text" placeholder="type or blur" />
    <label for="input-blur-trigger">Alert On Blur:</label>
    <input id="input-blur-trigger" type="text" value="blur-me" />
  </div>
  <p id="m3-dialog-status">result=none beforeunload=false</p>

  <script>
    (() => {
      let buArmed = false;
      const status = document.getElementById('m3-dialog-status');
      const setStatus = (text) => {
        status.textContent = text + ' beforeunload=' + String(buArmed);
      };

      document.getElementById('btn-decisive-confirm').addEventListener('click', () => {
        const ok = confirm('Proceed?');
        setStatus('confirm=' + String(ok));
      });

      document.getElementById('btn-mousedown-confirm').addEventListener('mousedown', () => {
        const ok = confirm('Mousedown confirm?');
        setStatus('mousedown-confirm=' + String(ok));
      });

      document.getElementById('btn-chained-dialog').addEventListener('click', () => {
        const step1 = confirm('Step 1?');
        if (step1) {
          alert('Step 2!');
          setStatus('chained=accepted-both');
        } else {
          setStatus('chained=dismissed-step1');
        }
      });

      document.getElementById('btn-oversized-alert').addEventListener('click', () => {
        alert('X'.repeat(11000) + '_END');
        setStatus('oversized=closed');
      });

      document.getElementById('btn-prompt-dialog').addEventListener('click', () => {
        const val = prompt('Enter secret?', 'default-secret-prompt');
        setStatus('prompt=' + String(val));
      });

      document.getElementById('btn-delayed-alert').addEventListener('click', () => {
        setTimeout(() => {
          alert('Delayed modal');
          setStatus('delayed=closed');
        }, 300);
      });

      document.getElementById('input-alert-trigger').addEventListener('input', () => {
        alert('Input triggered alert');
        setStatus('input-alert=closed');
      });

      document.getElementById('input-blur-trigger').addEventListener('blur', () => {
        alert('Blur triggered alert');
        setStatus('blur-alert=closed');
      });

      document.getElementById('btn-arm-bu').addEventListener('click', () => {
        buArmed = true;
        setStatus('result=armed');
      });

      document.getElementById('btn-disarm-bu').addEventListener('click', () => {
        buArmed = false;
        setStatus('result=disarmed');
      });

      window.addEventListener('beforeunload', (e) => {
        if (!buArmed) return;
        e.preventDefault();
        e.returnValue = '';
      });
    })();
  </script>
</body>
</html>`;
}

function renderM3OopifPage(originA, originB) {
  const childUrl = `${originB}/m3-oopif-child.html?parent=${encodeURIComponent(originA)}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M3 OOPIF Host (Origin A)</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; }
    iframe { width: 520px; height: 220px; border: 2px solid #0f172a; display: block; margin-top: 12px; }
  </style>
</head>
<body>
  <h1>M3 OOPIF Host</h1>
  <div>
    <button id="root-oopif-btn" type="button">Root Click Button</button>
    <span id="root-oopif-status">root-clicks=0 trusted=none</span>
  </div>
  <iframe id="m3-oopif-frame" title="M3 Cross-origin OOPIF" src="${escapeHtml(childUrl)}"></iframe>
  <script>
    (() => {
      let clicks = 0;
      const status = document.getElementById('root-oopif-status');
      document.getElementById('root-oopif-btn').addEventListener('click', (e) => {
        clicks += 1;
        status.textContent = 'root-clicks=' + clicks + ' trusted=' + String(e.isTrusted);
      });
    })();
  </script>
</body>
</html>`;
}

function renderM3OopifChildPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M3 OOPIF Child (Origin B)</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 12px; font-size: 14px; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 8px; }
    button { padding: 6px 10px; cursor: pointer; }
    input { padding: 5px 8px; }
  </style>
</head>
<body>
  <strong>M3 Child Frame (Origin B)</strong>
  <div class="row">
    <button id="child-btn" type="button">Child Action Button</button>
    <button id="child-pushstate-btn" type="button">Child PushState</button>
  </div>
  <div class="row">
    <label for="child-input">Child Input:</label>
    <input id="child-input" type="text" placeholder="type in oopif" />
  </div>
  <p id="child-status">child-clicks=0 trusted=none push=0 val=</p>
  <script>
    (() => {
      let clicks = 0;
      let trusted = 'none';
      let pushes = 0;
      const input = document.getElementById('child-input');
      const status = document.getElementById('child-status');
      const render = () => {
        status.textContent =
          'child-clicks=' + clicks +
          ' trusted=' + trusted +
          ' push=' + pushes +
          ' path=' + window.location.pathname +
          ' val=' + input.value;
      };
      document.getElementById('child-btn').addEventListener('click', (e) => {
        clicks += 1;
        trusted = String(e.isTrusted);
        render();
      });
      document.getElementById('child-pushstate-btn').addEventListener('click', () => {
        pushes += 1;
        history.pushState({ n: pushes }, '', '/m3-oopif-child-spa-' + pushes);
        render();
      });
      input.addEventListener('input', render);
      render();
    })();
  </script>
</body>
</html>`;
}

function renderM3IframeAlertPage(originB) {
  const childUrl = `${originB}/m3-oopif-child.html`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M3 Iframe On-Load Alert Fixture</title>
</head>
<body>
  <h1>Iframe Alert Root</h1>
  <iframe id="alert-child-frame" title="Allowed child iframe" src="${escapeHtml(childUrl)}" style="width:420px;height:140px;border:1px solid #0f172a;"></iframe>
  <button id="iframe-alert-btn" type="button">Post Alert Button</button>
  <script>
    window.addEventListener('load', () => {
      setTimeout(() => { alert('onload-iframe-alert'); }, 250);
    });
  </script>
</body>
</html>`;
}

function renderM3BfcachePage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M3 BFCache Fixture</title>
</head>
<body>
  <h1>M3 BFCache Page</h1>
  <p id="bfcache-status">persisted=pending count=0</p>
  <p><a id="bf-next" href="/m3-large-text.html">Next Page</a></p>
  <script>
    (() => {
      let count = 0;
      const el = document.getElementById('bfcache-status');
      window.addEventListener('pageshow', (event) => {
        count += 1;
        el.textContent = 'persisted=' + String(event.persisted) + ' count=' + count;
      });
    })();
  </script>
</body>
</html>`;
}

function renderM3LargeTextPage() {
  const chunk = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ';
  const repeated = chunk.repeat(620); // ~78 KiB
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>M3 Large Text Fixture</title>
</head>
<body>
  <h1>M3 Large Text Page</h1>
  <p id="large-body">${repeated}</p>
  <p id="large-end">LARGE_TEXT_SENTINEL_END</p>
  <script>
    window.addEventListener('load', () => {
      const id = new URLSearchParams(location.search).get('loadBeacon');
      if (id) {
        fetch('/m3-load-beacon?id=' + encodeURIComponent(id), { keepalive: true }).catch(() => {});
      }
    });
  </script>
</body>
</html>`;
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`Request body exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function listenOnEphemeralPort(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to obtain TCP port from HTTP server'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/**
 * Starts two isolated HTTP servers on 127.0.0.1 ephemeral ports (originA and originB)
 * so cross-origin iframes run as genuine Out-Of-Process Iframes (OOPIFs).
 */
export async function startFixtureServer() {
  let originA = '';
  let originB = '';
  let lastReport = null;
  let expectedRunId = null;
  let closed = false;
  const reportWaiters = new Set();
  const dragEvents = [];
  const dragWaiters = new Set();
  const loadBeacons = new Set();
  const loadBeaconWaiters = new Set();
  let currentDragRunId = 0;
  let nextDragEventSeq = 0;

  const routes = [
    '/health',
    '/oopif.html',
    '/frame.html',
    '/dialogs.html',
    '/shadow-and-forms.html',
    '/canvas-check.html',
    '/__spike_start',
    '/m3-actions.html',
    '/m3-dialogs.html',
    '/m3-oopif.html',
    '/m3-oopif-child.html',
    '/m3-iframe-alert.html',
    '/m3-bfcache.html',
    '/m3-large-text.html',
    '/m3-slow',
    '/m3-drag-event',
    '/m3-load-beacon',
  ];

  function createHandler(role) {
    return async (req, res) => {
      const base = role === 'originA' ? originA : originB;
      const reqUrl = new URL(req.url || '/', base || 'http://127.0.0.1');
      const pathname = reqUrl.pathname;

      if (pathname === '/__spike_report') {
        if (role !== 'originA') {
          sendJson(res, { ok: false, error: 'Report endpoint is only accepted on originA' }, 403);
          return;
        }
        if (req.method === 'POST') {
          try {
            const raw = await readBody(req, MAX_REPORT_BYTES);
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              sendJson(res, { ok: false, error: 'Report payload must be a JSON object' }, 400);
              return;
            }
            if (expectedRunId !== null && parsed.runId !== expectedRunId) {
              sendJson(res, { ok: false, error: 'Report runId missing or mismatched' }, 400);
              return;
            }
            lastReport = parsed;
            for (const waiter of Array.from(reportWaiters)) {
              waiter.resolve(parsed);
            }
            reportWaiters.clear();
            sendJson(res, { ok: true });
          } catch (err) {
            sendJson(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
          }
          return;
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          sendJson(res, { ok: true, hasReport: lastReport !== null, report: lastReport });
          return;
        }
        sendJson(res, { ok: false, error: 'Method not allowed' }, 405);
        return;
      }

      if (pathname === '/m3-load-beacon') {
        const id = reqUrl.searchParams.get('id') || '';
        if (id) {
          loadBeacons.add(id);
          for (const waiter of Array.from(loadBeaconWaiters)) {
            if (waiter.id === id) {
              loadBeaconWaiters.delete(waiter);
              waiter.resolve(id);
            }
          }
        }
        sendJson(res, { ok: true, id });
        return;
      }

      if (pathname === '/m3-drag-event') {
        const parseStrictBool = (v) => (v === 'true' ? true : v === 'false' ? false : null);
        const kind = reqUrl.searchParams.get('kind') || 'unknown';
        const attempt = Number.parseInt(reqUrl.searchParams.get('attempt') || '0', 10) || 0;
        nextDragEventSeq += 1;
        const evt = {
          seq: nextDragEventSeq,
          runId: currentDragRunId,
          attempt,
          kind,
          active: parseStrictBool(reqUrl.searchParams.get('active')),
          dropped: parseStrictBool(reqUrl.searchParams.get('dropped')),
          at: Date.now(),
        };
        dragEvents.push(evt);
        for (const waiter of Array.from(dragWaiters)) {
          const runMatch = waiter.runId === undefined || waiter.runId === evt.runId;
          const attemptMatch = waiter.attempt === undefined || waiter.attempt === evt.attempt;
          if (waiter.kind === kind && runMatch && attemptMatch) {
            dragWaiters.delete(waiter);
            waiter.resolve(evt);
          }
        }
        sendJson(res, { ok: true, event: evt });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, { ok: false, error: 'Method not allowed' }, 405);
        return;
      }

      if (pathname === '/health') {
        sendJson(res, { ok: true, role, origin: base, originA, originB, routes });
        return;
      }
      if (pathname === '/') {
        sendHtml(res, renderIndexPage(originA, originB));
        return;
      }
      if (pathname === '/oopif.html') {
        sendHtml(res, renderOopifPage(originA, originB), 200, {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Origin-Agent-Cluster': '?1',
        });
        return;
      }
      if (pathname === '/frame.html') {
        sendHtml(res, renderFramePage(), 200, {
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'Origin-Agent-Cluster': '?1',
        });
        return;
      }
      if (pathname === '/dialogs.html') {
        sendHtml(res, renderDialogsPage());
        return;
      }
      if (pathname === '/shadow-and-forms.html') {
        sendHtml(res, renderShadowAndFormsPage());
        return;
      }
      if (pathname === '/canvas-check.html') {
        sendHtml(res, renderCanvasCheckPage());
        return;
      }
      if (pathname === '/__spike_start') {
        sendHtml(res, renderSpikeStartPage(originA, originB));
        return;
      }
      if (pathname === '/m3-actions.html') {
        sendHtml(res, renderM3ActionsPage(originA));
        return;
      }
      if (pathname === '/m3-dialogs.html') {
        sendHtml(res, renderM3DialogsPage());
        return;
      }
      if (pathname === '/m3-oopif.html') {
        sendHtml(res, renderM3OopifPage(originA, originB), 200, {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Origin-Agent-Cluster': '?1',
        });
        return;
      }
      if (pathname === '/m3-oopif-child.html') {
        sendHtml(res, renderM3OopifChildPage(), 200, {
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'Origin-Agent-Cluster': '?1',
        });
        return;
      }
      if (pathname === '/m3-iframe-alert.html') {
        sendHtml(res, renderM3IframeAlertPage(originB), 200, {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
          'Origin-Agent-Cluster': '?1',
        });
        return;
      }
      if (pathname === '/m3-bfcache.html') {
        // Intentionally omit Cache-Control: no-store so Chromium uses BFCache on back().
        const body = Buffer.from(renderM3BfcachePage(), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(body.byteLength),
          'Cache-Control': 'public, max-age=60',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(body);
        return;
      }
      if (pathname === '/m3-large-text.html') {
        sendHtml(res, renderM3LargeTextPage());
        return;
      }
      if (pathname === '/m3-slow') {
        const rawMs = Number.parseInt(reqUrl.searchParams.get('ms') || '400', 10);
        const waitMs = Number.isFinite(rawMs) ? Math.max(0, Math.min(5000, rawMs)) : 400;
        setTimeout(() => {
          sendJson(res, { ok: true, waitedMs: waitMs });
        }, waitMs);
        return;
      }

      sendJson(res, { ok: false, error: `Not found: ${pathname}` }, 404);
    };
  }

  const serverA = http.createServer(createHandler('originA'));
  const serverB = http.createServer(createHandler('originB'));

  const [portA, portB] = await Promise.all([
    listenOnEphemeralPort(serverA),
    listenOnEphemeralPort(serverB),
  ]);

  originA = `http://127.0.0.1:${portA}`;
  originB = `http://127.0.0.1:${portB}`;

  function waitForReport(timeoutMs, signal) {
    if (closed) {
      return Promise.reject(new Error('Fixture server closed'));
    }
    if (lastReport !== null) {
      return Promise.resolve(lastReport);
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('Wait for /__spike_report cancelled'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        reportWaiters.delete(waiter);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => fail(new Error('Wait for /__spike_report cancelled'));

      const timer = setTimeout(
        () => fail(new Error(`Timed out after ${timeoutMs}ms waiting for /__spike_report`)),
        timeoutMs
      );

      const waiter = {
        resolve(report) {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(report);
        },
        cancel: fail,
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      reportWaiters.add(waiter);
    });
  }

  async function close() {
    closed = true;
    for (const waiter of Array.from(reportWaiters)) {
      waiter.cancel(new Error('Fixture server closed'));
    }
    reportWaiters.clear();
    for (const waiter of Array.from(dragWaiters)) {
      waiter.cancel(new Error('Fixture server closed'));
    }
    dragWaiters.clear();
    for (const waiter of Array.from(loadBeaconWaiters)) {
      waiter.cancel(new Error('Fixture server closed'));
    }
    loadBeaconWaiters.clear();
    await Promise.all([closeServer(serverA), closeServer(serverB)]);
  }

  function waitForLoadBeacon(id, timeoutMs = 5_000) {
    if (loadBeacons.has(id)) {
      return Promise.resolve(id);
    }
    if (closed) {
      return Promise.reject(new Error('Fixture server closed'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        loadBeaconWaiters.delete(waiter);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for load beacon "${id}"`));
      }, timeoutMs);
      const waiter = {
        id,
        resolve(val) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        },
        cancel(err) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      };
      loadBeaconWaiters.add(waiter);
    });
  }

  function waitForDragEvent(kind, timeoutMs = 5_000, runId = currentDragRunId, attempt = undefined) {
    const existing = dragEvents.find(
      (e) =>
        e.kind === kind &&
        (runId === undefined || e.runId === runId) &&
        (attempt === undefined || e.attempt === attempt),
    );
    if (existing) {
      return Promise.resolve(existing);
    }
    if (closed) {
      return Promise.reject(new Error('Fixture server closed'));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        dragWaiters.delete(waiter);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for drag event "${kind}" (runId=${String(runId)}, attempt=${String(attempt)})`));
      }, timeoutMs);
      const waiter = {
        kind,
        runId,
        attempt,
        resolve(evt) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(evt);
        },
        cancel(err) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      };
      dragWaiters.add(waiter);
    });
  }

  return {
    originA,
    originB,
    portA,
    portB,
    routes,
    resetDragEvents: () => {
      currentDragRunId += 1;
      dragEvents.length = 0;
      return currentDragRunId;
    },
    getDragEvents: (runId, attempt) =>
      dragEvents.filter(
        (e) =>
          (runId === undefined || e.runId === runId) &&
          (attempt === undefined || e.attempt === attempt),
      ),
    waitForDragEvent,
    waitForLoadBeacon,
    setExpectedRunId: (runId) => {
      expectedRunId = runId;
    },
    getLastReport: () => lastReport,
    resetReport: () => {
      lastReport = null;
    },
    waitForReport,
    close,
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const fixture = await startFixtureServer();
  console.log(JSON.stringify({
    status: 'listening',
    originA: fixture.originA,
    originB: fixture.originB,
    routes: fixture.routes,
  }));

  const shutdown = async () => {
    await fixture.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
