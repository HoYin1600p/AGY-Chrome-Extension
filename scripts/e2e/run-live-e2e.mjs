import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { startFixtureServer } from '../../spikes/m0-cdp-spikes/fixture-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const NMH_HOST_NAME = 'io.github.hoyin1600p.agy_chrome';
const EXPECTED_M4_TOOLS = [
  'browser_status',
  'browser_tab_list',
  'browser_tab_open',
  'browser_tab_claim',
  'browser_tab_release',
  'browser_snapshot',
  'browser_read_text',
  'browser_screenshot',
  'browser_navigate',
  'browser_click',
  'browser_type',
  'browser_press_key',
  'browser_fill_form',
  'browser_pointer',
  'browser_scroll',
  'browser_dialog',
  'browser_wait',
  'browser_console',
  'browser_network',
  'browser_downloads',
  'browser_eval',
  'browser_request_human',
  'browser_upload_files',
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parseArgs(argv) {
  const opts = {
    headed: false,
    binary: process.env.AGY_CHROME_BIN?.trim() || null,
    extensionDist: path.join(REPO_ROOT, 'extension', 'dist'),
    timeoutMs: 35_000,
    reconnectTimeoutMs: 40_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--headed') {
      opts.headed = true;
    } else if (arg === '--binary' && argv[i + 1]) {
      opts.binary = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--extension-dist' && argv[i + 1]) {
      opts.extensionDist = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        opts.timeoutMs = parsed;
      }
      i += 1;
    } else if (arg === '--reconnect-timeout-ms' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        opts.reconnectTimeoutMs = parsed;
      }
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log(
    [
      'Usage: node scripts/e2e/run-live-e2e.mjs [options]',
      '',
      'Options:',
      '  --headed                     Run browser visibly instead of --headless=new',
      '  --binary <path>              Path to agy-chrome binary (or set AGY_CHROME_BIN)',
      '  --extension-dist <path>      Path to built MV3 extension dist (default: extension/dist)',
      '  --timeout-ms <ms>            Timeout for startup/polling assertions (default: 35000)',
      '  --reconnect-timeout-ms <ms>  Timeout for native-host reconnect (default: 40000)',
    ].join('\n'),
  );
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isHeadlessShellName(name) {
  const lower = name.toLowerCase();
  return lower.includes('headless-shell') || lower.includes('headless_shell');
}

function findOnPath(names) {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  for (const name of names) {
    const res = spawnSync(cmd, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (res.status === 0 && res.stdout) {
      const firstLine = res.stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
      if (
        firstLine &&
        isFile(firstLine.trim()) &&
        !isHeadlessShellName(path.basename(firstLine.trim()))
      ) {
        return firstLine.trim();
      }
    }
  }
  return null;
}

function scanChildExecutables(rootDir, maxDepth, targetNames) {
  if (!rootDir || !fs.existsSync(rootDir)) {
    return null;
  }
  const lowerTargets = new Set(targetNames.map((n) => n.toLowerCase()));
  const queue = [{ dir: rootDir, depth: 0 }];

  while (queue.length > 0) {
    const { dir, depth } = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (isHeadlessShellName(entry.name)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isFile() && lowerTargets.has(entry.name.toLowerCase())) {
        return fullPath;
      }
      if (entry.isDirectory() && depth < maxDepth) {
        queue.push({ dir: fullPath, depth: depth + 1 });
      }
    }
  }
  return null;
}

function discoverBrowserBinary() {
  const envBin = process.env.AGY_CFT_BIN?.trim();
  if (envBin) {
    if (!isFile(envBin)) {
      return {
        binary: null,
        source: 'AGY_CFT_BIN',
        error: `AGY_CFT_BIN is set to a missing file: ${envBin}`,
        brandedChromeFound: false,
      };
    }
    if (isHeadlessShellName(path.basename(envBin))) {
      return {
        binary: null,
        source: 'AGY_CFT_BIN',
        error:
          'AGY_CFT_BIN points to chrome-headless-shell, which does not support full MV3 extensions. Use Chrome for Testing, Chromium, or Brave.',
        brandedChromeFound: false,
      };
    }
    return { binary: envBin, source: 'AGY_CFT_BIN', brandedChromeFound: false };
  }

  const pathCandidates =
    process.platform === 'win32'
      ? ['chromium.exe', 'brave.exe']
      : ['chromium', 'chromium-browser', 'brave', 'brave-browser'];
  const fromPath = findOnPath(pathCandidates);
  if (fromPath) {
    return { binary: fromPath, source: 'PATH', brandedChromeFound: false };
  }

  const home = os.homedir();
  const exeNames =
    process.platform === 'win32'
      ? ['chrome.exe', 'brave.exe']
      : ['chrome', 'chromium', 'Google Chrome for Testing', 'Brave Browser'];

  const cacheRoots = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.PROGRAMFILES || '';
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] || '';
    cacheRoots.push(
      path.join(home, '.cache', 'puppeteer', 'chrome'),
      path.join(localAppData, 'ms-playwright'),
      path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application'),
      path.join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application'),
      path.join(programFilesX86, 'BraveSoftware', 'Brave-Browser', 'Application'),
    );
  } else if (process.platform === 'darwin') {
    cacheRoots.push(
      path.join(home, '.cache', 'puppeteer', 'chrome'),
      path.join(home, 'Library', 'Caches', 'ms-playwright'),
      '/Applications/Chromium.app/Contents/MacOS',
      '/Applications/Brave Browser.app/Contents/MacOS',
    );
  } else {
    cacheRoots.push(
      path.join(home, '.cache', 'puppeteer', 'chrome'),
      path.join(home, '.cache', 'ms-playwright'),
      '/usr/lib/chromium',
      '/usr/lib/chromium-browser',
      '/opt/brave.com/brave',
    );
  }

  for (const root of cacheRoots) {
    // Depth 5 covers macOS bundle layout: <cache>/<version>/<arch>/<App>.app/Contents/MacOS/<bin>.
    const found = scanChildExecutables(root, 5, exeNames);
    if (found) {
      return { binary: found, source: 'cache', brandedChromeFound: false };
    }
  }

  let brandedChromeFound = false;
  if (process.platform === 'win32') {
    const programFiles = process.env.PROGRAMFILES || '';
    const programFilesX86 = process.env['PROGRAMFILES(X86)'] || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    brandedChromeFound = [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ].some(isFile);
  } else if (process.platform === 'darwin') {
    brandedChromeFound = isFile('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    brandedChromeFound = Boolean(findOnPath(['google-chrome', 'google-chrome-stable']));
  }

  return { binary: null, source: null, brandedChromeFound };
}

function inferBrowserKind(browserBinary) {
  const lower = browserBinary.toLowerCase();
  if (lower.includes('brave')) {
    return 'brave';
  }
  if (lower.includes('chromium')) {
    return 'chromium';
  }
  return 'chrome-for-testing';
}

function windowsRegistrySubkeyFor(browserKind) {
  if (browserKind === 'brave') {
    return `Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NMH_HOST_NAME}`;
  }
  if (browserKind === 'chromium') {
    return `Software\\Chromium\\NativeMessagingHosts\\${NMH_HOST_NAME}`;
  }
  return `Software\\Google\\Chrome\\NativeMessagingHosts\\${NMH_HOST_NAME}`;
}

function manifestPathFor(userDataDir, browserKind) {
  const dir = path.join(userDataDir, 'NativeMessagingHosts');
  if (process.platform === 'win32') {
    const ns =
      browserKind === 'brave'
        ? 'brave'
        : browserKind === 'chromium'
          ? 'chromium'
          : 'google_chrome';
    return path.join(dir, `${NMH_HOST_NAME}.${ns}.json`);
  }
  return path.join(dir, `${NMH_HOST_NAME}.json`);
}

function resolveAgyBinary(explicitPath) {
  if (explicitPath) {
    assert(isFile(explicitPath), `Specified agy-chrome binary not found: ${explicitPath}`);
    return explicitPath;
  }
  const exe = process.platform === 'win32' ? 'agy-chrome.exe' : 'agy-chrome';
  const candidates = [
    path.join(REPO_ROOT, 'target', 'debug', exe),
    path.join(REPO_ROOT, 'target', 'release', exe),
  ];
  for (const candidate of candidates) {
    if (isFile(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not find ${exe} in target/debug or target/release. Build it with 'cargo build -p agy-chrome' or pass --binary / AGY_CHROME_BIN.`,
  );
}

function queryWindowsRegistryKeyExists(browserKind) {
  const subkey = windowsRegistrySubkeyFor(browserKind);
  const fullKey = `HKCU\\${subkey}`;
  const res = spawnSync('reg.exe', ['query', fullKey], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`Failed to probe Windows registry key ${fullKey}: ${res.error.message}`);
  }
  return { exists: res.status === 0, fullKey };
}

function assertNoPreexistingNmhRegistration(browserKind, userDataDir) {
  const manifestPath = manifestPathFor(userDataDir, browserKind);
  if (fs.existsSync(manifestPath)) {
    throw new Error(`Refusing to overwrite pre-existing NMH manifest: ${manifestPath}`);
  }
  if (process.platform === 'win32') {
    const { exists, fullKey } = queryWindowsRegistryKeyExists(browserKind);
    if (exists) {
      throw new Error(
        `Refusing to overwrite pre-existing Windows NMH registry key: ${fullKey}. Remove it first or run in a clean environment.`,
      );
    }
  }
}

function verifyNmhUninstalled(agyBinary, browserKind, userDataDir) {
  const res = runCliJson(agyBinary, [
    'uninstall',
    '--browser',
    browserKind,
    '--user-data-dir',
    userDataDir,
    '--json',
  ]);
  if (res.status !== 0) {
    throw new Error(
      `agy-chrome uninstall failed (status=${res.status}): ${res.stderr || res.stdout}`,
    );
  }
  const manifestPath = manifestPathFor(userDataDir, browserKind);
  if (fs.existsSync(manifestPath)) {
    throw new Error(`Temporary NMH manifest still exists after uninstall: ${manifestPath}`);
  }
  if (process.platform === 'win32') {
    const { exists, fullKey } = queryWindowsRegistryKeyExists(browserKind);
    if (exists) {
      throw new Error(`Temporary Windows NMH registry key still exists after uninstall: ${fullKey}`);
    }
  }
}

function createEphemeralExtensionCopy(sourceDistDir, destDir) {
  const manifestSrc = path.join(sourceDistDir, 'manifest.json');
  assert(
    isFile(manifestSrc),
    `Built extension manifest not found at ${manifestSrc}. Run 'npm run ext:build' first.`,
  );

  fs.cpSync(sourceDistDir, destDir, { recursive: true });

  // Generate an ephemeral RSA-2048 public key strictly in memory (never write any .pem file).
  const { publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });

  const digest = crypto.createHash('sha256').update(publicKey).digest().subarray(0, 16);
  let extensionId = '';
  for (const byte of digest) {
    extensionId += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    extensionId += String.fromCharCode(97 + (byte & 0x0f));
  }
  assert(/^[a-p]{32}$/.test(extensionId), `Computed invalid extension ID: ${extensionId}`);

  const manifestDest = path.join(destDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestDest, 'utf8'));
  manifest.key = publicKey.toString('base64');
  fs.writeFileSync(manifestDest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return { extensionId, extensionDir: destDir };
}

function startColorServer() {
  const colorHtml = (title, bg) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>` +
    `<style>html,body{margin:0;padding:0;width:100vw;height:100vh;overflow:hidden;background:${bg};}</style>` +
    `</head><body></body></html>`;

  const scrollSomHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Scroll SoM Fixture</title>` +
    `<style>` +
    `html,body{margin:0;padding:0;background:#ffffff;font-family:system-ui,sans-serif;}` +
    `.canvas{position:relative;width:100%;height:2600px;background:#ffffff;}` +
    `#som-target{position:absolute;left:40px;top:40px;width:220px;height:64px;background:#ffffff;color:#111111;border:0;font-size:16px;padding:0;}` +
    `#bottom-anchor{position:absolute;left:0;top:1400px;width:100%;height:1200px;background:#0000ff;}` +
    `#scrolled-label{position:absolute;left:20px;top:60px;width:220px;height:80px;line-height:80px;text-align:center;background:#0000ff;color:#ffffff;font-size:14px;font-weight:700;}` +
    `</style></head>` +
    `<body><div class="canvas">` +
    `<button id="som-target" type="button" aria-label="SoM Target Button">SoM Target Button</button>` +
    `<div id="bottom-anchor"><span id="scrolled-label">SCROLLED_BAND_LABEL</span></div>` +
    `</div></body></html>`;

  const srcdocAndSensitiveHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Srcdoc and Sensitive Fixture</title></head>` +
    `<body>` +
    `<h1>Srcdoc and Sensitive</h1>` +
    `<iframe id="benign-srcdoc" title="Benign srcdoc" srcdoc="<p>Benign srcdoc frame</p>"></iframe>` +
    `<div><label for="cc-input">Card:</label><input id="cc-input" type="text" autocomplete="cc-number" value="4111222233334444" /></div>` +
    `<div><label for="pw-input">Password:</label><input id="pw-input" type="password" value="s3cr3t" /></div>` +
    `<div id="sensitive-shadow-host"></div>` +
    `<script>` +
    `(() => {` +
    `  const host = document.getElementById('sensitive-shadow-host');` +
    `  const root = host.attachShadow({ mode: 'open' });` +
    `  root.innerHTML = '<button id="vis-shadow-btn" type="button">Visible Shadow Btn</button>' +` +
    `    '<button id="hid-shadow-btn" type="button" style="display:none">Hidden Shadow Btn</button>';` +
    `})();` +
    `</script></body></html>`;

  const alertHangHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Alert Hang Fixture</title></head>` +
    `<body><h1>Alert Hang Tab</h1>` +
    `<script>window.addEventListener('load',()=>{setTimeout(()=>{alert('e2e-hang-alert');},300);});</script>` +
    `</body></html>`;

  const redirectPageHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Redirect Source</title></head>` +
    `<body><button id="redir-btn" type="button">Redirect Source Button</button>` +
    `<script>window.addEventListener('load',()=>{setTimeout(()=>{window.location.href='/redirect-dest';},2500);});</script>` +
    `</body></html>`;

  const redirectDestHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Redirect Destination</title></head>` +
    `<body><main><h1>REDIRECT_DEST_READY</h1></main></body></html>`;

  const churnIframeHtml = (childOrigin) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Churn Iframe Root</title></head>` +
    `<body><h1>Churn Root Stable</h1>` +
    `<iframe id="stable-oopif" title="Stable isolated OOPIF" src="${childOrigin}/churn-step?n=0&amp;static=1"></iframe>` +
    `<div id="churn-slot"></div>` +
    `<script>` +
    `(() => {` +
    `  const childOrigin = ${JSON.stringify(childOrigin)};` +
    `  const slot = document.getElementById('churn-slot');` +
    `  let step = 1;` +
    `  function mount() {` +
    `    slot.textContent = '';` +
    `    const frame = document.createElement('iframe');` +
    `    frame.title = 'Churning isolated OOPIF';` +
    `    frame.src = childOrigin + '/churn-step?n=' + step;` +
    `    step = (step % 3) + 1;` +
    `    slot.appendChild(frame);` +
    `  }` +
    `  mount();` +
    `  setInterval(mount, 200);` +
    `})();` +
    `</script></body></html>`;

  const churnStepHtml = (n, isStatic) => {
    const markerPrefix = isStatic ? 'stable-oopif-oac=' : `churn-cycle-step=${n} oac=`;
    const bodyLabel = isStatic ? 'stable-oopif' : `churn-cycle-step=${n}`;
    return (
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${bodyLabel}</title></head>` +
      `<body><p>${bodyLabel}</p><p id="oac"></p><h2 id="oac-heading">${markerPrefix}pending</h2>` +
      `<script>` +
      `const label = ${JSON.stringify(markerPrefix)} + String(window.originAgentCluster);` +
      `document.getElementById('oac').textContent = label;` +
      `document.getElementById('oac-heading').textContent = label;` +
      `</script></body></html>`
    );
  };

  let churnChildOrigin = '';
  const churnStepEvents = [];
  const uploadedFiles = [];

  function parseMultipartUpload(contentType, rawBuf) {
    const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
    if (!match) return [];
    const boundary = `--${match[1] || match[2]}`;
    const boundaryBuf = Buffer.from(boundary, 'utf8');
    const headerSep = Buffer.from('\r\n\r\n', 'utf8');
    const crlf = Buffer.from('\r\n', 'utf8');
    const files = [];
    let pos = rawBuf.indexOf(boundaryBuf);
    while (pos !== -1) {
      let partStart = pos + boundaryBuf.length;
      if (rawBuf.subarray(partStart, partStart + 2).toString('utf8') === '--') {
        break;
      }
      if (rawBuf.subarray(partStart, partStart + 2).equals(crlf)) {
        partStart += 2;
      }
      const nextPos = rawBuf.indexOf(boundaryBuf, partStart);
      if (nextPos === -1) break;
      const headEnd = rawBuf.indexOf(headerSep, partStart);
      if (headEnd !== -1 && headEnd < nextPos) {
        const headerStr = rawBuf.subarray(partStart, headEnd).toString('utf8');
        let bodyEnd = nextPos;
        if (bodyEnd >= 2 && rawBuf.subarray(bodyEnd - 2, bodyEnd).equals(crlf)) {
          bodyEnd -= 2;
        }
        const fnMatch = /filename="([^"]*)"/i.exec(headerStr);
        if (fnMatch) {
          const data = rawBuf.subarray(headEnd + 4, bodyEnd);
          files.push({
            filename: fnMatch[1],
            byteLength: data.byteLength,
            bytesBase64: data.toString('base64'),
          });
        }
      }
      pos = nextPos;
    }
    return files;
  }

  const m4ConsoleHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Console Fixture</title></head>` +
    `<body><h1>M4 Console Fixture</h1>` +
    `<button id="log-after-restart" type="button">Log After Restart</button>` +
    `<div id="console-status">ready</div>` +
    `<script>` +
    `console.log('BOOT_TOKEN Bearer my-super-secret-jwt-token-12345');` +
    `console.warn('WARN_OK seq_probe');` +
    `console.error('ERR_OK apiKey=sk_live_abcdefghijklmno');` +
    `document.getElementById('log-after-restart').addEventListener('click', () => {` +
    `  console.log('AFTER_SW_RESTART_MARKER');` +
    `  document.getElementById('console-status').textContent = 'logged-after-restart';` +
    `});` +
    `</script></body></html>`;

  const m4NetworkHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Network Fixture</title></head>` +
    `<body><h1>M4 Network Fixture</h1>` +
    `<button id="refetch-btn" type="button">Refetch API</button>` +
    `<div id="net-status">pending</div>` +
    `<script>` +
    `async function doFetch(tag) {` +
    `  const res = await fetch('/m4-api/data?token=top-secret-query-999&keep=' + encodeURIComponent(tag), {` +
    `    headers: { 'Authorization': 'Bearer net-secret-12345' }` +
    `  });` +
    `  await res.text();` +
    `  document.getElementById('net-status').textContent = 'fetched-' + tag;` +
    `}` +
    `window.addEventListener('load', () => { void doFetch('initial'); });` +
    `document.getElementById('refetch-btn').addEventListener('click', () => { void doFetch('bodies_on'); });` +
    `</script></body></html>`;

  const m4EvalRootHtml = (childOrigin) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Eval Root</title></head>` +
    `<body><h1>M4 Eval Root</h1>` +
    `<div id="root-eval-marker">EVAL_ROOT_OK</div>` +
    `<iframe id="same-eval-frame" title="Same Origin Eval Frame" src="/m4-eval-same"></iframe>` +
    `<iframe id="oopif-eval-frame" title="OOPIF Eval Frame" src="${childOrigin}/m4-eval-oopif"></iframe>` +
    `</body></html>`;

  const m4EvalSameHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Eval Same</title></head>` +
    `<body><div id="same-eval-marker">EVAL_SAME_ORIGIN_OK</div><button type="button">Same Frame Btn</button></body></html>`;

  const m4EvalOopifHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Eval OOPIF</title></head>` +
    `<body><div id="oopif-eval-marker">EVAL_OOPIF_OK</div><button type="button">OOPIF Frame Btn</button></body></html>`;

  const m4UploadHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Upload Fixture</title></head>` +
    `<body><h1>M4 Upload Fixture</h1>` +
    `<form id="upload-form" method="post" action="/m4-upload-submit" enctype="multipart/form-data">` +
    `<label for="file-input">Upload File:</label>` +
    `<input id="file-input" type="file" name="upload" />` +
    `<button id="submit-btn" type="submit">Submit Upload</button>` +
    `</form>` +
    `</body></html>`;

  const m4DownloadHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Download Fixture</title></head>` +
    `<body><h1>M4 Download Fixture</h1>` +
    `<a id="dl-single" href="/m4-download-file?mode=single">Download Single Report</a> ` +
    `<a id="dl-identical" href="/m4-download-identical" referrerpolicy="no-referrer">Download Identical</a>` +
    `</body></html>`;

  const m4PolicyHtml = (childOrigin) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Policy Fixture</title>` +
    `<style>html,body{margin:0;padding:0;background:#ffffff;font-family:system-ui,sans-serif;}` +
    `#policy-frame{position:absolute;left:40px;top:120px;width:400px;height:240px;border:0;}</style></head>` +
    `<body><h1>M4 Policy Root Allowed</h1>` +
    `<button id="policy-root-btn" type="button">Policy Root Button</button>` +
    `<iframe id="policy-frame" title="Cross Origin Policy Frame" src="${childOrigin}/m4-policy-frame"></iframe>` +
    `</body></html>`;

  const m4PolicyFrameHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Policy Frame</title>` +
    `<style>html,body{margin:0;padding:0;width:100vw;height:100vh;background:#ff00ff;color:#ffffff;font-family:system-ui,sans-serif;}</style></head>` +
    `<body><button id="child-policy-btn" type="button">Blocked Child Button</button></body></html>`;

  const m4OverlayHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Overlay Fixture</title>` +
    `<style>` +
    `html,body{margin:0;padding:0;height:3200px;background:#ffffff;font-family:system-ui,sans-serif;}` +
    `#under-pill-btn{position:fixed;right:12px;bottom:12px;width:220px;height:44px;z-index:1;background:#0ea5e9;color:#ffffff;border:0;font-weight:700;}` +
    `#under-pill-status{position:fixed;left:16px;top:16px;font-size:14px;font-weight:700;}` +
    `#offscreen-pw{position:absolute;left:40px;top:2200px;width:240px;height:32px;}` +
    `#offscreen-form{position:absolute;left:40px;top:2500px;}` +
    `</style></head>` +
    `<body>` +
    `<div id="under-pill-status">under-pill-clicks=0 scrollY=0</div>` +
    `<button id="under-pill-btn" type="button">Under Pill Button</button>` +
    `<label for="offscreen-pw" style="position:absolute;left:40px;top:2178px;">Offscreen Password</label>` +
    `<input id="offscreen-pw" type="password" aria-label="Offscreen Password" />` +
    `<form id="offscreen-form">` +
    `  <input id="form-f1" type="text" aria-label="Form Field 1" />` +
    `  <input id="form-f2" type="text" aria-label="Form Field 2" />` +
    `  <input id="form-pw-3" type="password" aria-label="Form Password 3" />` +
    `</form>` +
    `<script>` +
    `let c = 0;` +
    `function update(){ document.getElementById('under-pill-status').textContent = 'under-pill-clicks=' + c + ' scrollY=' + Math.round(window.scrollY); }` +
    `document.getElementById('under-pill-btn').addEventListener('click', () => { c += 1; update(); });` +
    `window.addEventListener('scroll', update);` +
    `update();` +
    `</script></body></html>`;

  const m4HandoffHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Handoff Fixture</title></head>` +
    `<body><h1>M4 Handoff Fixture</h1>` +
    `<button id="handoff-btn" type="button">Handoff Click Target</button>` +
    `<button id="handoff-dlg-btn" type="button">Handoff Alert</button>` +
    `<div id="handoff-status">clicks=0</div>` +
    `<script>` +
    `let hc = 0;` +
    `document.getElementById('handoff-btn').addEventListener('click', () => { hc += 1; document.getElementById('handoff-status').textContent = 'clicks=' + hc; });` +
    `document.getElementById('handoff-dlg-btn').addEventListener('click', () => { alert('handoff-alert'); });` +
    `</script></body></html>`;

  const m4StrictHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 Strict Fixture</title></head>` +
    `<body><h1>M4 Strict Fixture</h1>` +
    `<button id="strict-alert-btn" type="button">Trigger Strict Alert</button>` +
    `<div id="strict-status">alert=pending</div>` +
    `<script>` +
    `document.getElementById('strict-alert-btn').addEventListener('click', () => { alert('strict-dlg'); document.getElementById('strict-status').textContent = 'alert=closed'; });` +
    `</script></body></html>`;

  const m4LiLabelHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 R11 Label Container Fixture</title>` +
    `<style>` +
    `ul{list-style:none;padding:0;margin:24px;}` +
    `li[role="option"]{display:block;width:240px;height:40px;padding:0;margin:0;}` +
    `li[role="option"] label{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;height:100%;cursor:pointer;}` +
    `</style></head>` +
    `<body><h1>M4 R11 Label Container Fixture</h1>` +
    `<ul role="listbox"><li role="option" id="opt-li"><label><input type="checkbox" id="li-label-cb"><span>List Option</span></label></li></ul>` +
    `<div id="li-label-status">checked=false trusted=false</div>` +
    `<script>` +
    `const cb = document.getElementById('li-label-cb');` +
    `const st = document.getElementById('li-label-status');` +
    `cb.addEventListener('click', (e) => { st.textContent = 'checked=' + cb.checked + ' trusted=' + e.isTrusted; });` +
    `</script></body></html>`;

  const m4R12Html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 R12 Fixture</title>` +
    `<style>` +
    `body{margin:24px;font-family:sans-serif;}` +
    `.sec{margin-bottom:18px;}` +
    `#ce-editor{width:320px;min-height:44px;border:1px solid #444;padding:8px;}` +
    `#ce-editor p{margin:0;}` +
    `#name-row{display:flex;align-items:center;gap:12px;}` +
    `#name-wrap{display:inline-block;width:180px;height:36px;border:1px solid #666;}` +
    `#name-wrap label{display:flex;align-items:center;justify-content:center;width:100%;height:100%;cursor:pointer;}` +
    `#drag-dst{width:220px;height:68px;border:2px dashed #2563eb;display:flex;align-items:center;justify-content:center;}` +
    `#drag-src{width:180px;height:48px;background:#16a34a;color:#fff;display:flex;align-items:center;justify-content:center;cursor:grab;user-select:none;}` +
    `</style></head>` +
    `<body><h1>M4 R12 Fixture</h1>` +
    `<div class="sec">` +
    `<label id="other-radio-label"><input type="radio" name="r12choice" id="other-radio" value="other"> Other: ` +
    `<input type="text" id="other-text" aria-label="Other details" placeholder="Specify"></label>` +
    `<div id="other-status">other_text= other_radio=false</div>` +
    `</div>` +
    `<div class="sec">` +
    `<div id="ce-editor" contenteditable="true" role="textbox" aria-label="Rich Editor"><p id="ce-p">Seed text</p></div>` +
    `<div id="ce-status">ce_text=Seed text ce_submits=0</div>` +
    `</div>` +
    `<div class="sec">` +
    `<div id="name-row">` +
    `<div id="name-wrap" role="region" aria-label="Name Container"><label for="txt"><span>Name Label</span></label></div>` +
    `<input id="txt" type="text" aria-label="Sibling Name Input" placeholder="Enter name">` +
    `</div>` +
    `<div id="name-status">name_val= name_focused=false</div>` +
    `</div>` +
    `<div id="top-spacer"></div>` +
    `<div id="drag-dst" role="region" aria-label="Shift Drop Target">Shift Drop Target</div>` +
    `<div id="drag-status">r12_dropped=false dst_moved=false</div>` +
    `<div id="mid-spacer"></div>` +
    `<div id="drag-src" role="button" tabindex="0" aria-label="Offscreen Drag Source">Offscreen Drag Source</div>` +
    `<div id="bottom-spacer" style="height:240px;"></div>` +
    `<script>` +
    `const otherRadio = document.getElementById('other-radio');` +
    `const otherText = document.getElementById('other-text');` +
    `const otherStatus = document.getElementById('other-status');` +
    `const syncOther = () => { otherStatus.textContent = 'other_text=' + otherText.value + ' other_radio=' + otherRadio.checked; };` +
    `otherText.addEventListener('input', syncOther);` +
    `otherRadio.addEventListener('change', syncOther);` +
    `const ce = document.getElementById('ce-editor');` +
    `const ceStatus = document.getElementById('ce-status');` +
    `let ceSubmits = 0;` +
    `const syncCe = () => { ceStatus.textContent = 'ce_text=' + (ce.textContent || '').trim() + ' ce_submits=' + ceSubmits; };` +
    `ce.addEventListener('input', syncCe);` +
    `ce.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ceSubmits += 1; syncCe(); } });` +
    `const nameInput = document.getElementById('txt');` +
    `const nameStatus = document.getElementById('name-status');` +
    `const syncName = () => { nameStatus.textContent = 'name_val=' + nameInput.value + ' name_focused=' + (document.activeElement === nameInput); };` +
    `nameInput.addEventListener('input', syncName);` +
    `nameInput.addEventListener('focus', syncName);` +
    `nameInput.addEventListener('blur', syncName);` +
    `const topSpacer = document.getElementById('top-spacer');` +
    `const midSpacer = document.getElementById('mid-spacer');` +
    `const dst = document.getElementById('drag-dst');` +
    `const src = document.getElementById('drag-src');` +
    `const dragStatus = document.getElementById('drag-status');` +
    `const desiredDstTop = Math.max(260, window.innerHeight - 180);` +
    `const curDstTop = dst.getBoundingClientRect().top;` +
    `if (desiredDstTop > curDstTop) { topSpacer.style.height = Math.round(desiredDstTop - curDstTop) + 'px'; }` +
    `const dstBottom = dst.getBoundingClientRect().bottom;` +
    `const desiredSrcTop = Math.max(window.innerHeight + 30, dstBottom + 90);` +
    `midSpacer.style.height = Math.round(Math.max(90, desiredSrcTop - dstBottom)) + 'px';` +
    `const initialDstTop = dst.getBoundingClientRect().top;` +
    `let dragging = false;` +
    `src.addEventListener('pointerdown', (e) => { dragging = true; try { src.setPointerCapture(e.pointerId); } catch {} });` +
    `window.addEventListener('pointerup', (e) => {` +
    `  if (!dragging) return;` +
    `  dragging = false;` +
    `  const r = dst.getBoundingClientRect();` +
    `  const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;` +
    `  const moved = Math.abs(r.top - initialDstTop) > 30;` +
    `  dragStatus.textContent = inside ? ('r12_dropped=true dst_moved=' + moved) : ('r12_dropped=false dst_moved=' + moved + ' x=' + Math.round(e.clientX) + ' y=' + Math.round(e.clientY) + ' top=' + Math.round(r.top) + ' initTop=' + Math.round(initialDstTop));` +
    `});` +
    `</script></body></html>`;

  const childServer = http.createServer((req, res) => {
    const parsed = new URL(req.url || '/', churnChildOrigin || 'http://127.0.0.1');
    let body;
    let contentType = 'text/html; charset=utf-8';
    let status = 200;
    let extraHeaders = {};

    if (parsed.pathname === '/churn-step') {
      const isStatic = parsed.searchParams.get('static') === '1';
      const rawN = Number.parseInt(parsed.searchParams.get('n') || '1', 10);
      const n = Number.isFinite(rawN) && rawN >= 0 && rawN <= 3 ? rawN : 1;
      if (!isStatic) {
        churnStepEvents.push(n);
      }
      body = Buffer.from(churnStepHtml(n, isStatic), 'utf8');
      extraHeaders = {
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Origin-Agent-Cluster': '?1',
      };
    } else if (parsed.pathname === '/m4-eval-oopif') {
      body = Buffer.from(m4EvalOopifHtml, 'utf8');
      extraHeaders = {
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Origin-Agent-Cluster': '?1',
      };
    } else if (parsed.pathname === '/m4-policy-frame') {
      body = Buffer.from(m4PolicyFrameHtml, 'utf8');
      extraHeaders = {
        'Cross-Origin-Resource-Policy': 'cross-origin',
      };
    } else if (parsed.pathname === '/health') {
      contentType = 'application/json; charset=utf-8';
      body = Buffer.from(JSON.stringify({ ok: true }), 'utf8');
    } else {
      status = 404;
      contentType = 'text/plain; charset=utf-8';
      body = Buffer.from('Not found', 'utf8');
    }

    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': String(body.byteLength),
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(body);
  });

  const m5SrcdocDialogHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M5 Srcdoc Dialog Fixture</title></head>` +
    `<body><h1>M5 Srcdoc Dialog Fixture</h1>` +
    `<iframe id="srcdoc-dlg-frame" title="Srcdoc Dialog Frame" srcdoc="<button id='srcdoc-alert-btn' onclick='alert(&quot;srcdoc-dlg-ok&quot;); document.body.dataset.done=1; document.body.append(&quot; SRCDOC_DONE&quot;)'>Trigger Srcdoc Alert</button>"></iframe>` +
    `</body></html>`;

  const v013InlineCompactHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>v0.1.3 Inline Compact Fixture</title></head>` +
    `<body><h1>v0.1.3 Inline Compact Fixture</h1>` +
    `<form id="inline-form">` +
    `<label for="inline-name">Inline Name</label>` +
    `<input id="inline-name" type="text" aria-label="Inline Name" />` +
    `<button id="inline-submit" type="button">Inline Submit</button>` +
    `</form>` +
    `<div id="inline-status">form=pending</div>` +
    `<button id="settle-100-btn" type="button">Trigger Settle 100ms</button>` +
    `<div id="settle-100-status">s100=idle</div>` +
    `<button id="settle-300-btn" type="button">Trigger Settle 300ms</button>` +
    `<div id="settle-300-status">s300=idle</div>` +
    `<button id="confirm-btn" type="button">Open Confirm Dialog</button>` +
    `<div id="confirm-status">confirmed=pending</div>` +
    `<div id="compact-padding">` +
    Array.from(
      { length: 40 },
      (_, i) =>
        `<button id="pad-btn-${i}" type="button" aria-label="Compact Padding Action Item Number ${i + 1}">Compact Padding Action Item Number ${i + 1}</button>`,
    ).join('') +
    `</div>` +
    `<script>` +
    `document.getElementById('inline-submit').addEventListener('click', () => {` +
    `  const val = document.getElementById('inline-name').value;` +
    `  document.getElementById('inline-status').textContent = 'form=submitted:' + val;` +
    `});` +
    `document.getElementById('settle-100-btn').addEventListener('click', () => {` +
    `  const el = document.getElementById('settle-100-status');` +
    `  el.textContent = 's100=mutating';` +
    `  setTimeout(() => { el.textContent = 's100=mid'; }, 40);` +
    `  setTimeout(() => { el.textContent = 'SETTLE_100_READY'; }, 100);` +
    `});` +
    `let settle300Timer = null;` +
    `const clearSettle300 = () => { if (settle300Timer !== null) { clearInterval(settle300Timer); settle300Timer = null; } };` +
    `window.addEventListener('pagehide', clearSettle300);` +
    `document.getElementById('settle-300-btn').addEventListener('click', () => {` +
    `  const el = document.getElementById('settle-300-status');` +
    `  clearSettle300();` +
    `  let tick = 0;` +
    `  el.textContent = 's300=start';` +
    `  settle300Timer = setInterval(() => {` +
    `    tick += 1;` +
    `    el.textContent = tick >= 6 ? 'SETTLE_300_READY_' + tick : 's300=tick_' + tick;` +
    `    if (tick >= 40) clearSettle300();` +
    `  }, 50);` +
    `});` +
    `document.getElementById('confirm-btn').addEventListener('click', () => {` +
    `  const ok = confirm('v013-inline-confirm');` +
    `  document.getElementById('confirm-status').textContent = ok ? 'confirmed=true' : 'confirmed=false';` +
    `});` +
    `</script></body></html>`;

  const v014DataFavicon =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const v014StaticTextCapHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<link rel="icon" href="${v014DataFavicon}">` +
    `<title>v0.1.4 StaticText Cap Fixture</title></head><body>` +
    `<h1>v0.1.4 StaticText Cap Fixture</h1>` +
    `<p id="verbose-copy">${'VERBOSE_TEXT_'.repeat(30)}</p>` +
    `</body></html>`;

  const v014AxModalHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<link rel="icon" href="${v014DataFavicon}">` +
    `<title>v0.1.4 AX Modal Fixture</title></head><body>` +
    `<h1>v0.1.4 AX Modal Fixture</h1>` +
    `<p id="verbose-copy">${'VERBOSE_TEXT_'.repeat(30)}</p>` +
    `<div id="modal-pad">` +
    Array.from(
      { length: 180 },
      (_, i) => `<button id="v014-pad-${i}" type="button">Padding Control Item ${i + 1}</button>`,
    ).join('') +
    `</div>` +
    `<div role="dialog" aria-modal="true" aria-label="Confirm Modal">` +
    `<button id="modal-confirm-btn" type="button">Modal Confirm Action</button>` +
    `</div>` +
    `</body></html>`;

  const v014NavOriginHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<link rel="icon" href="${v014DataFavicon}">` +
    `<title>v0.1.4 Nav Origin</title></head><body>` +
    `<h1>v0.1.4 Nav Origin</h1>` +
    `<p><a id="nav-fast-link" href="/v014-nav-dest">Go Fast Dest</a></p>` +
    `<p><button id="nav-dlg-btn" type="button">Confirm And Go</button></p>` +
    `<p><a id="nav-slow-link" href="/v014-slow-nav">Go Slow Dest</a></p>` +
    `<p><a id="nav-blocked-link" href="/m4-redirect-to-blocked">Go Blocked Dest</a></p>` +
    `<script>` +
    `document.getElementById('nav-dlg-btn').addEventListener('click', () => {` +
    `  if (confirm('Navigate to v014 dialog dest?')) window.location.href = '/v014-dlg-nav-dest';` +
    `});` +
    `</script></body></html>`;

  const v014NavDestHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<link rel="icon" href="${v014DataFavicon}">` +
    `<title>v0.1.4 Fast Nav Dest</title></head><body>` +
    `<h1>v0.1.4 Fast Nav Dest</h1><p>NAV_DEST_READY</p>` +
    `<button id="nav-dest-btn" type="button">Dest OK</button></body></html>`;

  const v014DlgNavDestHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<title>v0.1.4 Dialog Nav Dest</title></head><body>` +
    `<h1>v0.1.4 Dialog Nav Dest</h1><p>DLG_NAV_DEST_READY</p>` +
    `<button id="dlg-nav-dest-btn" type="button">Dialog Dest OK</button></body></html>`;

  const v014SlowNavHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<title>v0.1.4 Slow Nav Dest</title></head><body>` +
    `<h1>v0.1.4 Slow Nav Dest</h1><p>SLOW_NAV_READY</p></body></html>`;

  const v015CardLinkHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<title>v0.1.5 Card Link Fixture</title></head><body>` +
    `<h1>v0.1.5 Card Link Fixture</h1>` +
    `<a href="/dest"><h3>Card Heading</h3><p>Card body text</p></a>` +
    `<p id="uncovered-sibling">UNCOVERED_SIBLING_COPY</p>` +
    `</body></html>`;

  const v015ProseHtml =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<title>v0.1.5 Prose Budget Fixture</title></head><body>` +
    `<h1>v0.1.5 Prose Budget Fixture</h1>` +
    Array.from(
      { length: 70 },
      (_, i) =>
        `<p>Paragraph ${String(i + 1).padStart(2, '0')} covers readable browser prose so exact inline double escape budgeting measures ordinary text cleanly without wasting headroom.</p>`,
    ).join('') +
    `</body></html>`;

  const buildV017ColabSimHtml = ({ exhaustBudget = false } = {}) => {
    const editorValues = Array.from({ length: 6 }, (_, i) => {
      const base = `cell_${i + 1}_` + 'import torch; x = torch.randn(64, 64); '.repeat(10);
      if (i === 0) {
        // Place supplementary Unicode (UTF-16 surrogate pairs) across the 80-code-point
        // boundary (code points 79, 80, 81; UTF-16 index 80 splits the second emoji).
        return base.slice(0, 78) + '🚀🚀🚀' + base.slice(78, 344);
      }
      return base.slice(0, 350);
    });
    const padBlock = exhaustBudget
      ? `<div id="v017-budget-pad">` +
        Array.from(
          { length: 220 },
          (_, i) => `<button id="v017-pad-${i}" type="button">Primary Pad Control ${i + 1}</button>`,
        ).join('') +
        `</div>`
      : '';
    return (
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<title>v0.1.7 Colab Sim Fixture${exhaustBudget ? ' (Budget)' : ''}</title>` +
      `<style>` +
      `body{margin:16px;font-family:sans-serif;}` +
      `textarea{display:block;width:480px;height:48px;margin:4px 0;}` +
      `#backend-alert{border:2px solid #b91c1c;padding:12px;margin:12px 0;background:#fef2f2;}` +
      `#status-bar{margin-top:16px;padding:8px;border-top:1px solid #cbd5e1;}` +
      `</style></head><body>` +
      `<h1>v0.1.7 Colab Sim Fixture</h1>` +
      `<div id="toolbar">` +
      `<button id="manage-sessions-btn" type="button">Manage sessions</button> ` +
      `<button id="trigger-reflow-btn" type="button">Trigger Reflow</button> ` +
      `<button id="trigger-backend-err-btn" type="button">Trigger Backend Error</button> ` +
      `<button id="noop-status-btn" type="button">Refresh Status</button>` +
      `</div>` +
      `<div id="manage-status">sessions_modal_open=false</div>` +
      `<div id="terminate-status">SESSION_TERMINATED=false</div>` +
      `<div id="shadow-terminate-status">SHADOW_SESSION_TERMINATED=false</div>` +
      `<div id="reflow-status">reflow_count=0 reflow_start_epoch=0 reflow_end_epoch=0 reflow_duration_ms=0 manage_click_epoch=0 manage_click_after_reflow=false</div>` +
      `<div id="editors">` +
      editorValues
        .map(
          (val, i) =>
            `<textarea id="editor-${i}" aria-label="Editor content">${val}</textarea>`,
        )
        .join('') +
      `</div>` +
      `<div id="backend-alert-host"></div>` +
      padBlock +
      `<colab-sessions-modal id="sessions-modal"></colab-sessions-modal>` +
      `<div id="status-bar"><button id="runtime-chip-btn" type="button">L4 (Python 3)</button></div>` +
      `<script>` +
      `if (!customElements.get('x-icon-button')) {` +
      `  customElements.define('x-icon-button', class extends HTMLElement {});` +
      `}` +
      `const manageBtn = document.getElementById('manage-sessions-btn');` +
      `const reflowBtn = document.getElementById('trigger-reflow-btn');` +
      `const errBtn = document.getElementById('trigger-backend-err-btn');` +
      `const manageStatus = document.getElementById('manage-status');` +
      `const terminateStatus = document.getElementById('terminate-status');` +
      `const shadowTerminateStatus = document.getElementById('shadow-terminate-status');` +
      `const reflowStatus = document.getElementById('reflow-status');` +
      `const alertHost = document.getElementById('backend-alert-host');` +
      `const modalHost = document.getElementById('sessions-modal');` +
      `const shadow = modalHost.attachShadow({ mode: 'open' });` +
      `shadow.innerHTML = '<div id="shadow-root-wrap"></div>';` +
      `let populateTimer = null;` +
      `let reflowCount = 0;` +
      `let reflowStartEpoch = 0;` +
      `let reflowEndEpoch = 0;` +
      `let manageClickEpoch = 0;` +
      `let manageClickAfterReflow = false;` +
      `const syncReflowStatus = () => {` +
      `  reflowStatus.textContent =` +
      `    'reflow_count=' + reflowCount +` +
      `    ' reflow_start_epoch=' + reflowStartEpoch +` +
      `    ' reflow_end_epoch=' + reflowEndEpoch +` +
      `    ' reflow_duration_ms=' + (reflowEndEpoch >= reflowStartEpoch && reflowStartEpoch > 0 ? reflowEndEpoch - reflowStartEpoch : 0) +` +
      `    ' manage_click_epoch=' + manageClickEpoch +` +
      `    ' manage_click_after_reflow=' + manageClickAfterReflow;` +
      `};` +
      `const openSessionsModal = () => {` +
      `  if (populateTimer !== null) clearTimeout(populateTimer);` +
      `  manageStatus.textContent = 'sessions_modal_open=true';` +
      `  const wrap = shadow.getElementById('shadow-root-wrap');` +
      `  const populateSessionsModal = () => {` +
      `    wrap.innerHTML = ` +
      `      '<div role="dialog" aria-modal="true" aria-label="Active sessions">' +` +
      `      '<h2>Active sessions</h2>' +` +
      `      '<table><thead><tr><th>Notebook</th><th>Runtime</th><th>Last execution</th><th>Action</th></tr></thead>' +` +
      `      '<tbody>' +` +
      `      '<tr><td>scratchpad</td><td>GPU</td><td>2 mins ago</td>' +` +
      `      '<td><x-icon-button aria-label="Terminate scratchpad"><button id="term-btn" type="button" aria-label="">delete</button></x-icon-button></td></tr>' +` +
      `      '<tr><td>scratchpad-shadow</td><td>GPU</td><td>1 min ago</td>' +` +
      `      '<td><x-icon-button id="term-shadow-host" role="button" aria-label="Terminate scratchpad shadow"></x-icon-button></td></tr>' +` +
      `      '</tbody></table></div>';` +
      `    const termBtn = shadow.getElementById('term-btn');` +
      `    if (termBtn) {` +
      `      termBtn.addEventListener('click', () => {` +
      `        terminateStatus.textContent = 'SESSION_TERMINATED=true';` +
      `        const host = termBtn.closest('x-icon-button');` +
      `        if (host) host.replaceWith(document.createTextNode('TERMINATED'));` +
      `      });` +
      `    }` +
      `    const termShadowHost = shadow.getElementById('term-shadow-host');` +
      `    if (termShadowHost) {` +
      `      const btnShadow = termShadowHost.attachShadow({ mode: 'open' });` +
      `      btnShadow.innerHTML = '<button id="term-shadow-btn" type="button" aria-label="">delete</button>';` +
      `      const termShadowBtn = btnShadow.getElementById('term-shadow-btn');` +
      `      if (termShadowBtn) {` +
      `        termShadowBtn.addEventListener('click', () => {` +
      `          shadowTerminateStatus.textContent = 'SHADOW_SESSION_TERMINATED=true';` +
      `          termShadowHost.replaceWith(document.createTextNode('SHADOW_TERMINATED'));` +
      `        });` +
      `      }` +
      `    }` +
      `  };` +
      `  if (${exhaustBudget ? 'true' : 'false'}) {` +
      `    populateSessionsModal();` +
      `    return;` +
      `  }` +
      `  wrap.innerHTML = '<div role="dialog" aria-modal="true" aria-label="Active sessions"><h2>Active sessions</h2><p>Loading sessions…</p></div>';` +
      `  populateTimer = setTimeout(() => {` +
      `    populateTimer = null;` +
      `    populateSessionsModal();` +
      `  }, 160);` +
      `};` +
      `manageBtn.addEventListener('click', () => {` +
      `  if (reflowCount > 0) {` +
      `    manageClickEpoch = Date.now();` +
      `    manageClickAfterReflow = reflowEndEpoch > 0 && manageClickEpoch >= reflowEndEpoch;` +
      `    syncReflowStatus();` +
      `  }` +
      `  openSessionsModal();` +
      `});` +
      `reflowBtn.addEventListener('click', () => {` +
      `  reflowCount += 1;` +
      `  reflowStartEpoch = Date.now();` +
      `  reflowEndEpoch = 0;` +
      `  manageClickEpoch = 0;` +
      `  manageClickAfterReflow = false;` +
      `  manageBtn.style.display = 'none';` +
      `  syncReflowStatus();` +
      `  setTimeout(() => {` +
      `    manageBtn.style.display = '';` +
      `    reflowEndEpoch = Date.now();` +
      `    syncReflowStatus();` +
      `  }, 200);` +
      `});` +
      `errBtn.addEventListener('click', () => {` +
      `  alertHost.innerHTML = ` +
      `    '<div id="backend-alert" role="alertdialog" aria-modal="true" aria-labelledby="backend-alert-title">' +` +
      `    '<h2 id="backend-alert-title">Failed to assign a backend</h2>' +` +
      `    '<p>No backend with GPU available</p>' +` +
      `    '<button id="ba-more" type="button">More info</button> ' +` +
      `    '<button id="ba-cancel" type="button">Cancel</button> ' +` +
      `    '<button id="ba-connect" type="button">Connect</button>' +` +
      `    '</div>';` +
      `  const cancelBtn = document.getElementById('ba-cancel');` +
      `  if (cancelBtn) cancelBtn.addEventListener('click', () => { alertHost.innerHTML = ''; });` +
      `});` +
      `</script></body></html>`
    );
  };

  const buildV018ColabSlottedSimHtml = ({ fixture = 'populated' } = {}) => {
    const mode = fixture === 'delayed' || fixture === 'empty' ? fixture : 'populated';
    const fillerRows = Array.from(
      { length: 120 },
      (_, i) =>
        `<div class="v018-cell">Cell ${i + 1}: Output placeholder value for inline truncation budget check (${'x'.repeat(32)}).</div>`,
    ).join('');
    const bgShadowHosts = Array.from(
      { length: 80 },
      (_, i) => `<v018-bg-btn data-idx="${i + 1}"></v018-bg-btn>`,
    ).join('');
    return (
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<title>v0.1.8 Colab Slotted Modal Fixture (${mode})</title>` +
      `<style>` +
      `body{margin:16px;font-family:sans-serif;}` +
      `md-dialog{display:contents;}` +
      `md-dialog:not([open]){display:none;}` +
      `colab-status-bar{display:block;margin-top:16px;padding:8px;border-top:1px solid #cbd5e1;}` +
      `#v018-bg-shadow-pad{display:flex;flex-wrap:wrap;gap:4px;margin:8px 0;}` +
      `</style></head><body>` +
      `<h1>v0.1.8 Colab Slotted Modal Fixture (${mode})</h1>` +
      `<div id="v018-toolbar">` +
      `<button id="v018-manage-sessions-btn" type="button">Manage sessions</button> ` +
      `<button id="v018-trigger-reflow-btn" type="button">Trigger 360ms Reflow</button> ` +
      `<button id="v018-refresh-status-btn" type="button">Refresh Status</button>` +
      `</div>` +
      `<div id="v018-manage-status">v018_sessions_modal_open=false</div>` +
      `<div id="v018-terminate-status">V018_SESSION_TERMINATED=false</div>` +
      `<div id="v018-reflow-status">reflow_count=0 reflow_start_epoch=0 reflow_end_epoch=0 reflow_duration_ms=0 manage_click_epoch=0 manage_click_after_reflow=false</div>` +
      `<div id="v018-cells">${fillerRows}</div>` +
      `<div id="v018-bg-shadow-pad">${bgShadowHosts}</div>` +
      `<md-dialog id="sessions-dialog">` +
      `<div slot="headline">Active sessions</div>` +
      `<form slot="content"><colab-sessions-dialog id="v018-sessions-inner"></colab-sessions-dialog></form>` +
      `<div slot="actions"><button id="v018-close-btn" type="button">Close</button></div>` +
      `</md-dialog>` +
      `<colab-status-bar role="region" aria-label="Runtime status bar">` +
      `<span id="v018-runtime-state">Connected</span> ` +
      `<button id="v018-runtime-chip-btn" type="button">L4 (Python 3)</button>` +
      `</colab-status-bar>` +
      `<script>` +
      `const MODE = ${JSON.stringify(mode)};` +
      `if (!customElements.get('v018-bg-btn')) {` +
      `  customElements.define('v018-bg-btn', class extends HTMLElement {` +
      `    connectedCallback() {` +
      `      if (this.shadowRoot) return;` +
      `      const idx = this.getAttribute('data-idx') || '0';` +
      `      const sr = this.attachShadow({ mode: 'open' });` +
      `      sr.innerHTML = '<button type="button">Background Shadow Control ' + idx + '</button>';` +
      `    }` +
      `  });` +
      `}` +
      `if (!customElements.get('md-icon-button')) {` +
      `  customElements.define('md-icon-button', class extends HTMLElement {` +
      `    connectedCallback() {` +
      `      if (this.shadowRoot) return;` +
      `      const sr = this.attachShadow({ mode: 'open' });` +
      `      sr.innerHTML = '<button id="v018-trash-inner" type="button" aria-label="">delete</button>';` +
      `    }` +
      `  });` +
      `}` +
      `if (!customElements.get('md-dialog')) {` +
      `  customElements.define('md-dialog', class extends HTMLElement {` +
      `    static get observedAttributes() { return ['open']; }` +
      `    connectedCallback() {` +
      `      if (!this.shadowRoot) {` +
      `        const sr = this.attachShadow({ mode: 'open' });` +
      `        sr.innerHTML = '<dialog aria-label="Active sessions"><header><slot name="headline"></slot></header><section><slot name="content"></slot></section><footer><slot name="actions"></slot></footer></dialog>';` +
      `      }` +
      `      this._syncOpen();` +
      `    }` +
      `    attributeChangedCallback() { this._syncOpen(); }` +
      `    _syncOpen() {` +
      `      const dlg = this.shadowRoot && this.shadowRoot.querySelector('dialog');` +
      `      if (!dlg) return;` +
      `      if (this.hasAttribute('open')) dlg.setAttribute('open', '');` +
      `      else dlg.removeAttribute('open');` +
      `    }` +
      `  });` +
      `}` +
      `if (!customElements.get('colab-sessions-dialog')) {` +
      `  customElements.define('colab-sessions-dialog', class extends HTMLElement {` +
      `    connectedCallback() {` +
      `      if (!this.shadowRoot) {` +
      `        const sr = this.attachShadow({ mode: 'open' });` +
      `        sr.innerHTML = '<div id="v018-sessions-body"></div>';` +
      `      }` +
      `    }` +
      `  });` +
      `}` +
      `const mdDialog = document.getElementById('sessions-dialog');` +
      `const sessionsInner = document.getElementById('v018-sessions-inner');` +
      `const manageBtn = document.getElementById('v018-manage-sessions-btn');` +
      `const reflowBtn = document.getElementById('v018-trigger-reflow-btn');` +
      `const closeBtn = document.getElementById('v018-close-btn');` +
      `const manageStatus = document.getElementById('v018-manage-status');` +
      `const terminateStatus = document.getElementById('v018-terminate-status');` +
      `const reflowStatus = document.getElementById('v018-reflow-status');` +
      `let populateTimer = null;` +
      `let reflowCount = 0;` +
      `let reflowStartEpoch = 0;` +
      `let reflowEndEpoch = 0;` +
      `let manageClickEpoch = 0;` +
      `let manageClickAfterReflow = false;` +
      `const syncReflowStatus = () => {` +
      `  reflowStatus.textContent =` +
      `    'reflow_count=' + reflowCount +` +
      `    ' reflow_start_epoch=' + reflowStartEpoch +` +
      `    ' reflow_end_epoch=' + reflowEndEpoch +` +
      `    ' reflow_duration_ms=' + (reflowEndEpoch >= reflowStartEpoch && reflowStartEpoch > 0 ? reflowEndEpoch - reflowStartEpoch : 0) +` +
      `    ' manage_click_epoch=' + manageClickEpoch +` +
      `    ' manage_click_after_reflow=' + manageClickAfterReflow;` +
      `};` +
      `const renderPopulated = (bodyEl) => {` +
      `  bodyEl.innerHTML =` +
      `    '<table><thead><tr><th>Notebook</th><th>Runtime</th><th>Last execution</th><th>Action</th></tr></thead>' +` +
      `    '<tbody><tr><td>notebook-alpha</td><td>L4</td><td>2 mins ago</td>' +` +
      `    '<td><md-icon-button id="v018-term-host" role="button" aria-label="Terminate notebook-alpha"></md-icon-button></td></tr></tbody></table>';` +
      `  const termHost = bodyEl.querySelector('#v018-term-host');` +
      `  if (termHost) {` +
      `    const innerBtn = termHost.shadowRoot && termHost.shadowRoot.querySelector('button');` +
      `    if (innerBtn) {` +
      `      innerBtn.addEventListener('click', () => {` +
      `        terminateStatus.textContent = 'V018_SESSION_TERMINATED=true';` +
      `        termHost.replaceWith(document.createTextNode('TERMINATED'));` +
      `      });` +
      `    }` +
      `  }` +
      `};` +
      `const openSlottedModal = () => {` +
      `  if (populateTimer !== null) clearTimeout(populateTimer);` +
      `  mdDialog.setAttribute('open', '');` +
      `  manageStatus.textContent = 'v018_sessions_modal_open=true';` +
      `  const bodyEl = sessionsInner.shadowRoot && sessionsInner.shadowRoot.getElementById('v018-sessions-body');` +
      `  if (!bodyEl) return;` +
      `  if (MODE === 'empty') {` +
      `    bodyEl.innerHTML = '<p>No active sessions.</p>';` +
      `    return;` +
      `  }` +
      `  if (MODE === 'delayed') {` +
      `    bodyEl.innerHTML = '<p>Loading sessions…</p>';` +
      `    populateTimer = setTimeout(() => {` +
      `      populateTimer = null;` +
      `      renderPopulated(bodyEl);` +
      `    }, 160);` +
      `    return;` +
      `  }` +
      `  renderPopulated(bodyEl);` +
      `};` +
      `manageBtn.addEventListener('click', () => {` +
      `  if (reflowCount > 0) {` +
      `    manageClickEpoch = Date.now();` +
      `    manageClickAfterReflow = reflowEndEpoch > 0 && manageClickEpoch >= reflowEndEpoch;` +
      `    syncReflowStatus();` +
      `  }` +
      `  openSlottedModal();` +
      `});` +
      `closeBtn.addEventListener('click', () => {` +
      `  if (populateTimer !== null) { clearTimeout(populateTimer); populateTimer = null; }` +
      `  mdDialog.removeAttribute('open');` +
      `  manageStatus.textContent = 'v018_sessions_modal_open=false';` +
      `});` +
      `reflowBtn.addEventListener('click', () => {` +
      `  reflowCount += 1;` +
      `  reflowStartEpoch = Date.now();` +
      `  reflowEndEpoch = 0;` +
      `  manageClickEpoch = 0;` +
      `  manageClickAfterReflow = false;` +
      `  manageBtn.style.display = 'none';` +
      `  syncReflowStatus();` +
      `  setTimeout(() => {` +
      `    manageBtn.style.display = '';` +
      `    reflowEndEpoch = Date.now();` +
      `    syncReflowStatus();` +
      `  }, 360);` +
      `});` +
      `</script></body></html>`
    );
  };

  const m4R14Html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>M4 R14 Fixture</title>` +
    `<style>` +
    `body{margin:24px;font-family:sans-serif;}` +
    `#scroll-link-list{width:320px;height:180px;overflow-y:auto;border:1px solid #444;padding:8px;}` +
    `#scroll-link-list a{display:block;padding:18px 12px;margin:4px 0;background:#f3f4f6;color:#1d4ed8;text-decoration:none;border-radius:4px;}` +
    `</style></head>` +
    `<body><h1>M4 R14 Fixture</h1>` +
    `<div id="scroll-link-list" role="region" aria-label="Scrollable Links List">` +
    Array.from({ length: 16 }, (_, i) => `<a href="/m4-r14-navigated" data-idx="${i}">Link item ${i + 1}</a>`).join('') +
    `</div>` +
    `<div id="r14-status">scroll_top=0 link_clicks=0</div>` +
    `<div style="margin-top:16px;"><button id="follow-btn" type="button">Following</button> <span id="follow-status">followed=true clicks=0 pre_click=none</span></div>` +
    `<script>` +
    `const list = document.getElementById('scroll-link-list');` +
    `const st = document.getElementById('r14-status');` +
    `let linkClicks = 0;` +
    `const sync = () => { st.textContent = 'scroll_top=' + Math.round(list.scrollTop) + ' link_clicks=' + linkClicks; };` +
    `list.addEventListener('scroll', sync);` +
    `list.addEventListener('click', (e) => { if (e.target && e.target.closest('a')) { linkClicks += 1; sync(); } });` +
    `const followBtn = document.getElementById('follow-btn');` +
    `const followStatus = document.getElementById('follow-status');` +
    `let followed = true; let followClicks = 0; let lastPreClickLabel = 'none';` +
    `const setHoverUnfollow = () => { if (followed) followBtn.textContent = 'Unfollow'; };` +
    `followBtn.addEventListener('mouseenter', setHoverUnfollow);` +
    `followBtn.addEventListener('mousemove', setHoverUnfollow);` +
    `followBtn.addEventListener('click', () => { lastPreClickLabel = followBtn.textContent || ''; followed = !followed; followClicks += 1; followBtn.textContent = followed ? 'Following' : 'Follow'; followStatus.textContent = 'followed=' + followed + ' clicks=' + followClicks + ' pre_click=' + lastPreClickLabel; });` +
    `</script></body></html>`;

  const server = http.createServer((req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    let body;
    let contentType = 'text/html; charset=utf-8';
    let status = 200;
    let extraHeaders = {};

    if (reqPath === '/m4-upload-submit' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        const files = parseMultipartUpload(req.headers['content-type'] || '', rawBuf);
        uploadedFiles.push(...files);
        const summary =
          files.map((f) => `UPLOAD_OK filename=${f.filename} bytes=${f.byteLength}`).join('\n') ||
          'UPLOAD_EMPTY';
        const out = Buffer.from(
          `<!doctype html><html><head><meta charset="utf-8"><title>Upload Done</title></head><body><pre>${summary}</pre></body></html>`,
          'utf8',
        );
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(out.byteLength),
          'Cache-Control': 'no-store',
        });
        res.end(out);
      });
      return;
    }

    if (reqPath === '/m4-redirect-to-blocked') {
      res.writeHead(302, {
        Location: `${churnChildOrigin}/m4-policy-frame`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    if (reqPath === '/red') {
      body = Buffer.from(colorHtml('RED Tab', '#dc2626'), 'utf8');
    } else if (reqPath === '/green') {
      body = Buffer.from(colorHtml('GREEN Tab', '#00ff00'), 'utf8');
    } else if (reqPath === '/scroll-som') {
      body = Buffer.from(scrollSomHtml, 'utf8');
    } else if (reqPath === '/srcdoc-and-sensitive') {
      body = Buffer.from(srcdocAndSensitiveHtml, 'utf8');
    } else if (reqPath === '/alert-hang') {
      body = Buffer.from(alertHangHtml, 'utf8');
    } else if (reqPath === '/redirect-page') {
      body = Buffer.from(redirectPageHtml, 'utf8');
    } else if (reqPath === '/redirect-dest') {
      body = Buffer.from(redirectDestHtml, 'utf8');
    } else if (reqPath === '/churn-iframe.html') {
      body = Buffer.from(churnIframeHtml(churnChildOrigin), 'utf8');
      extraHeaders = {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Origin-Agent-Cluster': '?1',
      };
    } else if (reqPath === '/m4-console') {
      body = Buffer.from(m4ConsoleHtml, 'utf8');
    } else if (reqPath === '/m4-network') {
      body = Buffer.from(m4NetworkHtml, 'utf8');
    } else if (reqPath === '/m4-api/data') {
      contentType = 'application/json; charset=utf-8';
      body = Buffer.from(
        JSON.stringify({ ok: true, marker: 'NET_BODY_MARKER_42', secret: 'json-secret-value-777' }),
        'utf8',
      );
    } else if (reqPath === '/m4-eval') {
      body = Buffer.from(m4EvalRootHtml(churnChildOrigin), 'utf8');
    } else if (reqPath === '/m4-eval-same') {
      body = Buffer.from(m4EvalSameHtml, 'utf8');
    } else if (reqPath === '/m4-upload') {
      body = Buffer.from(m4UploadHtml, 'utf8');
    } else if (reqPath === '/m4-download') {
      body = Buffer.from(m4DownloadHtml, 'utf8');
    } else if (reqPath === '/m4-download-file') {
      contentType = 'text/plain; charset=utf-8';
      body = Buffer.from('AGY E2E Download Report Content\n', 'utf8');
      extraHeaders = { 'Content-Disposition': 'attachment; filename="e2e-report.txt"' };
    } else if (reqPath === '/m4-download-identical') {
      contentType = 'application/octet-stream';
      body = Buffer.from('IDENTICAL_CONCURRENT_DOWNLOAD_PAYLOAD_0123456789\n', 'utf8');
      extraHeaders = { 'Content-Disposition': 'attachment; filename="same-name.bin"' };
    } else if (reqPath === '/m4-policy') {
      body = Buffer.from(m4PolicyHtml(churnChildOrigin), 'utf8');
    } else if (reqPath === '/m4-overlay') {
      body = Buffer.from(m4OverlayHtml, 'utf8');
    } else if (reqPath === '/m4-handoff') {
      body = Buffer.from(m4HandoffHtml, 'utf8');
    } else if (reqPath === '/m4-strict') {
      body = Buffer.from(m4StrictHtml, 'utf8');
    } else if (reqPath === '/m4-li-label') {
      body = Buffer.from(m4LiLabelHtml, 'utf8');
    } else if (reqPath === '/m4-r12') {
      body = Buffer.from(m4R12Html, 'utf8');
    } else if (reqPath === '/m4-r14') {
      body = Buffer.from(m4R14Html, 'utf8');
    } else if (reqPath === '/m5-srcdoc-dialog') {
      body = Buffer.from(m5SrcdocDialogHtml, 'utf8');
    } else if (reqPath === '/v013-inline-compact') {
      body = Buffer.from(v013InlineCompactHtml, 'utf8');
    } else if (reqPath === '/v014-static-text-cap') {
      body = Buffer.from(v014StaticTextCapHtml, 'utf8');
    } else if (reqPath === '/v014-ax-modal') {
      body = Buffer.from(v014AxModalHtml, 'utf8');
    } else if (reqPath === '/v014-nav-origin') {
      body = Buffer.from(v014NavOriginHtml, 'utf8');
    } else if (reqPath === '/v014-nav-dest') {
      body = Buffer.from(v014NavDestHtml, 'utf8');
    } else if (reqPath === '/v014-dlg-nav-dest') {
      body = Buffer.from(v014DlgNavDestHtml, 'utf8');
    } else if (reqPath === '/v014-slow-nav') {
      const slowBody = Buffer.from(v014SlowNavHtml, 'utf8');
      const timer = setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(slowBody.byteLength),
          'Cache-Control': 'no-store',
        });
        res.end(slowBody);
      }, 2500);
      res.on('close', () => clearTimeout(timer));
      return;
    } else if (reqPath === '/v015-card-link') {
      body = Buffer.from(v015CardLinkHtml, 'utf8');
    } else if (reqPath === '/v015-prose') {
      body = Buffer.from(v015ProseHtml, 'utf8');
    } else if (reqPath === '/v017-colab-sim') {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const exhaustBudget = reqUrl.searchParams.get('mode') === 'budget';
      body = Buffer.from(buildV017ColabSimHtml({ exhaustBudget }), 'utf8');
    } else if (reqPath === '/v018-colab-slotted-sim') {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const fixture = reqUrl.searchParams.get('fixture') || 'populated';
      body = Buffer.from(buildV018ColabSlottedSimHtml({ fixture }), 'utf8');
    } else if (reqPath === '/health') {
      contentType = 'application/json; charset=utf-8';
      body = Buffer.from(JSON.stringify({ ok: true }), 'utf8');
    } else {
      status = 404;
      contentType = 'text/plain; charset=utf-8';
      body = Buffer.from('Not found', 'utf8');
    }

    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': String(body.byteLength),
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(body);
  });

  const listen = (srv, label) =>
    new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error(`Failed to bind ${label}`));
          return;
        }
        resolve(addr.port);
      });
    });

  const closeSrv = (srv) => new Promise((done) => srv.close(() => done()));

  return listen(server, 'color fixture server').then(async (mainPort) => {
    let childPort;
    try {
      childPort = await listen(childServer, 'churn child fixture server');
    } catch (err) {
      await closeSrv(server);
      throw err;
    }
    churnChildOrigin = `http://127.0.0.1:${childPort}`;
    return {
      origin: `http://127.0.0.1:${mainPort}`,
      churnChildOrigin,
      getChurnEventCount: () => churnStepEvents.length,
      getUploadedFiles: () => uploadedFiles.slice(),
      clearUploadedFiles: () => { uploadedFiles.length = 0; },
      getChurnStatsSince: (startIndex) => {
        const slice = churnStepEvents.slice(startIndex);
        return {
          total: churnStepEvents.length,
          deltaHits: slice.length,
          intervalDistinctSteps: new Set(slice).size,
        };
      },
      close: () => Promise.all([closeSrv(server), closeSrv(childServer)]),
    };
  });
}

function runCliJson(binary, args) {
  const res = spawnSync(binary, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`Failed to execute ${binary} ${args.join(' ')}: ${res.error.message}`);
  }
  const stdout = (res.stdout || '').trim();
  const stderr = (res.stderr || '').trim();
  let parsed = null;
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = null;
    }
  }
  return { status: res.status ?? 1, stdout, stderr, json: parsed };
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

async function killProcessTree(child, label = 'process') {
  if (!child) {
    return;
  }
  if (child.__spawnError) {
    throw new Error(`${label} encountered spawn error: ${child.__spawnError.message}`);
  }
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (!child.pid) {
    throw new Error(`${label} has no PID and has not exited`);
  }

  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error) {
      throw new Error(`taskkill failed to spawn for ${label} (pid=${child.pid}): ${res.error.message}`);
    }
    const combined = `${res.stderr || ''} ${res.stdout || ''}`.trim();
    const alreadyGone =
      res.status === 128 || /not found|no running instance|cannot find/i.test(combined);
    if (res.status !== 0 && !alreadyGone) {
      throw new Error(
        `taskkill failed for ${label} (pid=${child.pid}, status=${String(res.status)}): ${combined}`,
      );
    }
    const exited = await waitForChildExit(child, 3_000);
    if (!exited) {
      throw new Error(`${label} (pid=${child.pid}) did not exit after taskkill`);
    }
    return;
  }

  const signalGroup = (sig) => {
    try {
      process.kill(-child.pid, sig);
      return true;
    } catch (err) {
      if (err && err.code === 'ESRCH') {
        return false;
      }
      throw new Error(`Failed to send ${sig} to ${label} group -${child.pid}: ${err.message}`);
    }
  };

  signalGroup('SIGTERM');
  let exited = await waitForChildExit(child, 3_000);
  if (!exited) {
    signalGroup('SIGKILL');
    exited = await waitForChildExit(child, 2_000);
  }
  if (!exited) {
    throw new Error(`${label} (group=-${child.pid}) refused to exit after SIGTERM and SIGKILL`);
  }
}

function killPidForce(pid) {
  if (process.platform === 'win32') {
    const res = spawnSync('taskkill', ['/pid', String(pid), '/F'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.status !== 0) {
      throw new Error(`taskkill failed for pid ${pid}: ${(res.stderr || res.stdout || '').trim()}`);
    }
    return;
  }
  process.kill(pid, 'SIGKILL');
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngBase64(base64) {
  const buf = Buffer.from(base64, 'base64');
  assert(buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE), 'Invalid PNG signature');

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    assert(dataEnd + 4 <= buf.length, `Truncated PNG chunk ${type}`);
    const chunkData = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      interlace = chunkData[12];
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  assert(width > 0 && height > 0, `Invalid PNG dimensions ${width}x${height}`);
  assert(bitDepth === 8, `Unsupported PNG bitDepth ${bitDepth}`);
  assert(interlace === 0, `Unsupported interlaced PNG (${interlace})`);
  assert(colorType === 2 || colorType === 6, `Unsupported PNG colorType ${colorType}`);

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  assert(raw.length === height * (stride + 1), `Unexpected inflated PNG byte length ${raw.length}`);

  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    const prevOut = (y - 1) * stride;

    for (let x = 0; x < stride; x += 1) {
      const val = raw[rowIn + x];
      const left = x >= bpp ? pixels[rowOut + x - bpp] : 0;
      const up = y > 0 ? pixels[prevOut + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[prevOut + x - bpp] : 0;
      let recon;
      if (filter === 0) {
        recon = val;
      } else if (filter === 1) {
        recon = (val + left) & 0xff;
      } else if (filter === 2) {
        recon = (val + up) & 0xff;
      } else if (filter === 3) {
        recon = (val + Math.floor((left + up) / 2)) & 0xff;
      } else if (filter === 4) {
        recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
      } else {
        throw new Error(`Unsupported PNG filter type ${filter}`);
      }
      pixels[rowOut + x] = recon;
    }
  }

  return { width, height, channels: bpp, data: pixels };
}

function getPixelRgb(png, x, y) {
  const cx = Math.max(0, Math.min(png.width - 1, Math.floor(x)));
  const cy = Math.max(0, Math.min(png.height - 1, Math.floor(y)));
  const idx = (cy * png.width + cx) * png.channels;
  return {
    r: png.data[idx],
    g: png.data[idx + 1],
    b: png.data[idx + 2],
  };
}

function computeDiffPixelCountInRegion(pngA, pngB, region, channelThreshold = 10) {
  assert(
    pngA.width === pngB.width && pngA.height === pngB.height,
    `PNG dimensions differ: ${pngA.width}x${pngA.height} vs ${pngB.width}x${pngB.height}`,
  );
  const x0 = Math.max(0, Math.floor(region.x));
  const y0 = Math.max(0, Math.floor(region.y));
  const x1 = Math.min(pngA.width, Math.ceil(region.x + region.width));
  const y1 = Math.min(pngA.height, Math.ceil(region.y + region.height));
  let diff = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const a = getPixelRgb(pngA, x, y);
      const b = getPixelRgb(pngB, x, y);
      if (
        Math.abs(a.r - b.r) > channelThreshold ||
        Math.abs(a.g - b.g) > channelThreshold ||
        Math.abs(a.b - b.b) > channelThreshold
      ) {
        diff += 1;
      }
    }
  }
  return diff;
}

class McpStdioClient {
  constructor(binary, runtimeDir, label) {
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = [];
    this.closed = false;

    this.proc = spawn(binary, ['mcp', '--runtime-dir', runtimeDir], {
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.on('error', (err) => {
      this.proc.__spawnError = err;
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`[${this.label}] MCP spawn error: ${err.message}`));
      }
      this.pending.clear();
    });

    this.proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) {
          this.stderrLines.push(line);
          if (this.stderrLines.length > 50) {
            this.stderrLines.shift();
          }
        }
      }
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(
            new Error(`[${this.label}] JSON-RPC error: ${JSON.stringify(msg.error)}`),
          );
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    this.proc.once('exit', (code, signal) => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(
            `[${this.label}] MCP process exited unexpectedly (code=${String(code)}, signal=${String(signal)}). stderr=${this.stderrLines.join(' | ')}`,
          ),
        );
      }
      this.pending.clear();
    });
  }

  requestCancellable(method, params = {}, timeoutMs = 20_000) {
    if (this.closed) {
      return {
        id: null,
        promise: Promise.reject(new Error(`[${this.label}] MCP client is already closed`)),
        cancel: () => {},
      };
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });

    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `[${this.label}] Timed out after ${timeoutMs}ms waiting for ${method} (id=${id})`,
          ),
        );
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${payload}\n`, 'utf8');
    });

    const cancel = (reason = 'cancelled') => {
      if (!this.pending.has(id) || this.closed) {
        return;
      }
      this.notify('notifications/cancelled', { requestId: id, reason });
    };

    return { id, promise, cancel };
  }

  request(method, params = {}, timeoutMs = 20_000) {
    return this.requestCancellable(method, params, timeoutMs).promise;
  }

  notify(method, params = {}) {
    if (this.closed) return;
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    this.proc.stdin.write(`${payload}\n`, 'utf8');
  }

  async initialize() {
    const res = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: `agy-live-e2e-${this.label}`, version: '0.1.0' },
    });
    this.notify('notifications/initialized', {});
    return res;
  }

  async listTools() {
    const res = await this.request('tools/list', {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  parseToolResult(res) {
    const content = Array.isArray(res?.content) ? res.content : [];
    const textBlock = content.find((c) => c?.type === 'text' && typeof c.text === 'string');
    const imageBlock = content.find((c) => c?.type === 'image' && typeof c.data === 'string');
    let json = null;
    if (textBlock) {
      try {
        json = JSON.parse(textBlock.text);
      } catch {
        json = null;
      }
    }
    return {
      isError: res?.isError === true,
      content,
      text: textBlock?.text ?? '',
      json,
      imageBlock: imageBlock ?? null,
      raw: res,
    };
  }

  callToolCancellable(name, args = {}, timeoutMs = 25_000) {
    const req = this.requestCancellable('tools/call', { name, arguments: args }, timeoutMs);
    return {
      id: req.id,
      promise: req.promise.then((res) => this.parseToolResult(res)),
      cancel: req.cancel,
    };
  }

  async callTool(name, args = {}, timeoutMs = 25_000) {
    const res = await this.request('tools/call', { name, arguments: args }, timeoutMs);
    return this.parseToolResult(res);
  }

  async callToolOk(name, args = {}, timeoutMs = 25_000) {
    const out = await this.callTool(name, args, timeoutMs);
    assert(
      !out.isError,
      `Tool ${name} returned error: ${out.text || JSON.stringify(out.raw)}`,
    );
    return out;
  }

  async callToolExpectError(name, args = {}, expectedCode, timeoutMs = 25_000) {
    const out = await this.callTool(name, args, timeoutMs);
    assert(out.isError, `Expected tool ${name} to fail with ${expectedCode}, got success: ${out.text}`);
    assert(
      out.text.includes(expectedCode),
      `Expected tool ${name} error to contain ${expectedCode}, got: ${out.text}`,
    );
    return out;
  }

  async close() {
    if (this.closed) {
      if (this.proc.__spawnError) {
        throw new Error(`[${this.label}] MCP spawn error: ${this.proc.__spawnError.message}`);
      }
      return;
    }
    this.closed = true;
    try {
      this.rl.close();
      this.proc.stdin.end();
    } catch {
      // Ignore stream close errors.
    }
    const exited = await waitForChildExit(this.proc, 3_000);
    if (!exited) {
      await killProcessTree(this.proc, `mcp-${this.label}`);
    }
  }
}

async function pollForProfiles(agyBinary, runtimeDir, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = runCliJson(agyBinary, ['profiles', '--runtime-dir', runtimeDir, '--json']);
    if (res.status === 0 && res.json && Array.isArray(res.json.profiles)) {
      last = res.json.profiles;
      const match = res.json.profiles.find(predicate);
      if (match) {
        return match;
      }
    }
    await sleep(250);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}. Last profiles: ${JSON.stringify(last)}`,
  );
}

async function waitForOopifSnapshot(mcp, tabId, session, originA, originB, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastSnap = null;
  while (Date.now() < deadline) {
    const out = await mcp.callToolOk('browser_snapshot', { tabId, session });
    lastSnap = out.json;
    const refs = Array.isArray(lastSnap?.refs) ? lastSnap.refs : [];
    const hasA = refs.some((r) => r?.origin === originA);
    const hasB = refs.some((r) => r?.origin === originB);
    if (hasA && hasB) {
      return lastSnap;
    }
    await sleep(300);
  }
  throw new Error(
    `Timed out waiting for OOPIF snapshot containing refs from both ${originA} and ${originB}. Last snapshot: ${JSON.stringify(lastSnap)}`,
  );
}

function parseRefNumber(refStr) {
  assert(typeof refStr === 'string' && /^@e\d+$/.test(refStr), `Invalid element ref format: ${String(refStr)}`);
  return Number.parseInt(refStr.slice(2), 10);
}

function targetFromRef(snap, refObj) {
  assert(refObj?.ref, `Expected valid ref object, got ${JSON.stringify(refObj)}`);
  assert(snap?.attachmentGeneration, `Snapshot missing attachmentGeneration`);
  return {
    type: 'ref',
    ref: refObj.ref,
    expectedAttachmentGeneration: snap.attachmentGeneration,
    ...(snap.documentGeneration ? { expectedDocumentGeneration: snap.documentGeneration } : {}),
    ...(refObj.frameId ? { frameId: refObj.frameId } : {}),
  };
}

function findRefByName(snap, needle, { origin, role } = {}) {
  const lower = needle.toLowerCase();
  const refs = Array.isArray(snap?.refs) ? snap.refs : [];
  return refs.find((r) => {
    const name = (r?.name?.content || '').toLowerCase();
    if (!name.includes(lower)) return false;
    if (origin && r?.origin !== origin) return false;
    if (role && (r?.role || '').toLowerCase() !== role.toLowerCase()) return false;
    return true;
  });
}

function findCompactRefByName(snap, needle, { role } = {}) {
  const lower = needle.toLowerCase();
  const text = typeof snap?.content?.content === 'string' ? snap.content.content : '';
  const lineRe = /^\s*\[(@e\d+)\]\s+([A-Za-z0-9_-]+)(?:\s+"((?:\\.|[^"\\])*)")?/;
  for (const line of text.split(/\r?\n/)) {
    const match = lineRe.exec(line);
    if (!match) continue;
    const ref = match[1];
    const entryRole = match[2];
    let name = '';
    if (match[3] !== undefined) {
      try {
        name = JSON.parse(`"${match[3]}"`);
      } catch {
        name = match[3];
      }
    }
    if (role && entryRole.toLowerCase() !== role.toLowerCase()) continue;
    if (!name.toLowerCase().includes(lower)) continue;
    return {
      ref,
      role: entryRole,
      name,
      expectedAttachmentGeneration: snap?.attachmentGeneration,
      expectedDocumentGeneration: snap?.documentGeneration,
    };
  }
  return undefined;
}

async function readPageText(mcp, tabId, session, frameId) {
  const args = frameId ? { tabId, session, frameId } : { tabId, session };
  const out = await mcp.callToolOk('browser_read_text', args);
  return out.json?.content?.content || '';
}

async function pollForRef(mcp, tabId, session, matcher, timeoutMs = 15_000, label = 'matching ref') {
  const deadline = Date.now() + timeoutMs;
  let lastSnap = null;
  while (Date.now() < deadline) {
    const out = await mcp.callToolOk('browser_snapshot', { tabId, session });
    lastSnap = out.json;
    const refObj = matcher(lastSnap);
    if (refObj) {
      return { snap: lastSnap, ref: refObj };
    }
    await sleep(250);
  }
  throw new Error(
    `Timed out waiting for ${label}. Last refs: ${JSON.stringify(lastSnap?.refs?.slice(0, 20))}`,
  );
}

async function pollForText(mcp, tabId, session, needle, timeoutMs = 10_000, frameId) {
  const deadline = Date.now() + timeoutMs;
  let lastText = '';
  while (Date.now() < deadline) {
    lastText = await readPageText(mcp, tabId, session, frameId);
    if (lastText.includes(needle)) {
      return lastText;
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for text ${JSON.stringify(needle)}. Last text: ${lastText.slice(0, 500)}`);
}

async function waitForRedirectDest(mcp, tabId, session, expectedOrigin, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  let lastOut = null;
  while (Date.now() < deadline) {
    const out = await mcp.callTool('browser_read_text', { tabId, session });
    if (!out.isError) {
      lastOut = out;
      if (
        out.json?.content?.origin === expectedOrigin &&
        (out.json?.content?.content || '').includes('REDIRECT_DEST_READY')
      ) {
        return out.json;
      }
    }
    await sleep(250);
  }
  throw new Error(
    `Timed out waiting for page-initiated redirect to /redirect-dest. Last read: ${lastOut?.text ?? 'none'}`,
  );
}

class CdpPipeClient {
  constructor(proc) {
    this.proc = proc;
    this.writeStream = proc.stdio[3];
    this.readStream = proc.stdio[4];
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.closed = false;

    this.readStream.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let idx;
      while ((idx = this.buffer.indexOf('\0')) !== -1) {
        const raw = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (!raw) continue;
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`CDP pipe error: ${JSON.stringify(msg.error)}`));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    this.readStream.once('close', () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP pipe closed'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 15_000) {
    if (this.closed) {
      return Promise.reject(new Error(`CDP pipe closed before ${method}`));
    }
    const id = this.nextId;
    this.nextId += 1;
    const payload = JSON.stringify({
      id,
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP pipe timeout after ${timeoutMs}ms for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.writeStream.write(`${payload}\0`, 'utf8');
    });
  }

  async initDiscovery() {
    await this.send('Target.setDiscoverTargets', { discover: true, filter: [{}] });
  }

  async getTargets() {
    const res = await this.send('Target.getTargets', { filter: [{}] });
    return Array.isArray(res?.targetInfos) ? res.targetInfos : [];
  }

  async waitForTarget(predicate, timeoutMs = 10_000, label = 'CDP target') {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const targets = await this.getTargets();
      const found = targets.find(predicate);
      if (found) return found;
      await sleep(150);
    }
    const last = await this.getTargets().catch(() => []);
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for ${label}. Targets: ${JSON.stringify(last.map((t) => ({ type: t.type, url: t.url })))}`,
    );
  }

  async attach(targetId) {
    const res = await this.send('Target.attachToTarget', { targetId, flatten: true });
    assert(res?.sessionId, `Failed to attach to target ${targetId}`);
    return res.sessionId;
  }

  async detach(sessionId) {
    await this.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }

  async evaluate(sessionId, expression, awaitPromise = true) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise, returnByValue: true },
      sessionId,
    );
    if (res?.exceptionDetails) {
      throw new Error(`CDP eval exception: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res?.result?.value;
  }

  async clickPoint(sessionId, x, y) {
    await this.send(
      'Input.dispatchMouseEvent',
      { type: 'mousePressed', x, y, button: 'left', clickCount: 1 },
      sessionId,
    );
    await this.send(
      'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 },
      sessionId,
    );
  }

  async clickButtonByText(sessionId, textSubstring, timeoutMs = 8_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rect = await this.evaluate(
        sessionId,
        `(() => {
          const btns = Array.from(document.querySelectorAll('button'));
          const b = btns.find((el) => !el.disabled && (el.textContent || '').trim().includes(${JSON.stringify(textSubstring)}));
          if (!b) return null;
          b.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = b.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: (b.textContent || '').trim() };
        })()`,
        false,
      );
      if (rect) {
        await this.clickPoint(sessionId, rect.x, rect.y);
        return rect;
      }
      await sleep(150);
    }
    throw new Error(`Timed out waiting for enabled button containing ${JSON.stringify(textSubstring)}`);
  }

  async setFieldByLabel(sessionId, labelSubstring, value) {
    const pt = await this.evaluate(
      sessionId,
      `(() => {
        const labels = Array.from(document.querySelectorAll('label'));
        const lbl = labels.find((el) => (el.textContent || '').includes(${JSON.stringify(labelSubstring)}));
        if (!lbl) return null;
        const field = lbl.querySelector('input, textarea, select');
        if (!field) return null;
        field.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = field.getBoundingClientRect();
        return { tag: field.tagName.toLowerCase(), type: (field.type || '').toLowerCase(), x: r.left + r.width / 2, y: r.top + r.height / 2, checked: Boolean(field.checked) };
      })()`,
      false,
    );
    assert(pt, `Form field with label ${JSON.stringify(labelSubstring)} not found`);
    if (pt.tag === 'input' && pt.type === 'checkbox') {
      if (pt.checked !== Boolean(value)) {
        await this.clickPoint(sessionId, pt.x, pt.y);
      }
      return;
    }
    if (pt.tag === 'select') {
      const ok = await this.evaluate(
        sessionId,
        `(() => {
          const labels = Array.from(document.querySelectorAll('label'));
          const lbl = labels.find((el) => (el.textContent || '').includes(${JSON.stringify(labelSubstring)}));
          const sel = lbl?.querySelector('select');
          if (!sel) return false;
          sel.value = ${JSON.stringify(String(value))};
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          return sel.value === ${JSON.stringify(String(value))};
        })()`,
        false,
      );
      assert(ok, `Failed to set select ${JSON.stringify(labelSubstring)} to ${JSON.stringify(value)}`);
      return;
    }
    await this.clickPoint(sessionId, pt.x, pt.y);
    await this.evaluate(
      sessionId,
      `(() => {
        const labels = Array.from(document.querySelectorAll('label'));
        const lbl = labels.find((el) => (el.textContent || '').includes(${JSON.stringify(labelSubstring)}));
        const field = lbl?.querySelector('input, textarea');
        if (!field) return false;
        const proto = field.tagName.toLowerCase() === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(field, ${JSON.stringify(String(value))});
        else field.value = ${JSON.stringify(String(value))};
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
      false,
    );
  }

  async openPopupAndSidePanel(extensionId) {
    const swTarget = await this.waitForTarget(
      (t) => t.type === 'service_worker' && t.url.includes(extensionId),
      15_000,
      'extension service worker',
    );
    const swSid = await this.attach(swTarget.targetId);
    try {
      const openRes = await this.evaluate(
        swSid,
        `chrome.action.openPopup().then(() => 'ok', (e) => 'err:' + String(e))`,
        true,
      );
      // Popup may already be open if called twice.
      let popupTarget = (await this.getTargets()).find((t) =>
        t.url.includes(`chrome-extension://${extensionId}/popup.html`),
      );
      if (!popupTarget) {
        assert(openRes === 'ok', `chrome.action.openPopup() failed: ${String(openRes)}`);
        popupTarget = await this.waitForTarget(
          (t) => t.url.includes(`chrome-extension://${extensionId}/popup.html`),
          10_000,
          'extension popup.html target',
        );
      }
      const existingSp = (await this.getTargets()).find((t) =>
        t.url.includes(`chrome-extension://${extensionId}/sidepanel.html`),
      );
      if (!existingSp) {
        const popupSid = await this.attach(popupTarget.targetId);
        try {
          // Wait briefly so Popup caches windowId from chrome.windows.getCurrent().
          await sleep(300);
          await this.clickButtonByText(popupSid, 'Open Side Panel', 6_000);
        } finally {
          await this.detach(popupSid);
        }
      }
      const spTarget = await this.waitForTarget(
        (t) => t.url.includes(`chrome-extension://${extensionId}/sidepanel.html`),
        10_000,
        'extension sidepanel.html target',
      );
      return { swTarget, popupTarget, spTarget };
    } finally {
      await this.detach(swSid);
    }
  }

  async openSidePanelSession(extensionId) {
    const { spTarget } = await this.openPopupAndSidePanel(extensionId);
    return this.attach(spTarget.targetId);
  }

  async openPopupSession(extensionId) {
    const swTarget = await this.waitForTarget(
      (t) => t.type === 'service_worker' && t.url.includes(extensionId),
      15_000,
      'extension service worker',
    );
    const swSid = await this.attach(swTarget.targetId);
    try {
      await this.evaluate(
        swSid,
        `chrome.action.openPopup().then(() => 'ok', (e) => 'err:' + String(e))`,
        true,
      );
    } finally {
      await this.detach(swSid);
    }
    const popupTarget = await this.waitForTarget(
      (t) => t.url.includes(`chrome-extension://${extensionId}/popup.html`),
      10_000,
      'extension popup.html target',
    );
    return this.attach(popupTarget.targetId);
  }

  async forceSwRestart(extensionId, mcp, timeoutMs = 30_000) {
    const before = await mcp.callToolOk('browser_status', {});
    const beforeInstanceId = before.json?.instanceId;
    assert(
      typeof beforeInstanceId === 'string' && beforeInstanceId.length > 0,
      `browser_status missing instanceId before SW restart: ${before.text}`,
    );

    const swTarget = await this.waitForTarget(
      (t) => t.type === 'service_worker' && t.url.includes(extensionId),
      10_000,
      'active SW before stop',
    );
    // Stop all extension service workers cleanly via CDP ServiceWorker domain on the browser pipe.
    await this.send('ServiceWorker.enable').catch(() => {});
    await this.send('ServiceWorker.stopAllWorkers').catch(async () => {
      await this.send('Target.closeTarget', { targetId: swTarget.targetId }).catch(() => {});
    });
    await sleep(600);

    // Wake the MV3 SW by opening the popup (never modifying extension code).
    const deadline = Date.now() + timeoutMs;
    let lastStatus = null;
    while (Date.now() < deadline) {
      const targets = await this.getTargets();
      const hasSw = targets.some(
        (t) => t.type === 'service_worker' && t.url.includes(extensionId),
      );
      if (!hasSw) {
        // Trigger SW wake by navigating/reloading an existing page or creating an internal wakeup via popup?
        // Actually ServiceWorker.startWorker or querying via MCP triggers/waits; try browser_status after checking popup target.
        const spTarget = targets.find((t) =>
          t.url.includes(`chrome-extension://${extensionId}/sidepanel.html`),
        );
        if (spTarget) {
          const spSid = await this.attach(spTarget.targetId).catch(() => null);
          if (spSid) {
            await this.evaluate(
              spSid,
              `chrome.runtime.sendMessage({ type: 'ui.get_state' }).catch(() => null)`,
              true,
            ).catch(() => {});
            await this.detach(spSid);
          }
        }
      }
      const status = await mcp.callTool('browser_status', {}, 5_000).catch(() => null);
      if (status && !status.isError) {
        lastStatus = status;
        const afterId = status.json?.instanceId;
        if (
          status.json?.connected === true &&
          typeof afterId === 'string' &&
          afterId.length > 0 &&
          afterId !== beforeInstanceId
        ) {
          return { beforeInstanceId, afterInstanceId: afterId };
        }
      }
      await sleep(300);
    }
    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for real SW restart (beforeInstanceId=${beforeInstanceId}). Last status: ${lastStatus?.text ?? 'none'}`,
    );
  }

  close() {
    this.closed = true;
    try {
      this.writeStream?.end();
    } catch {
      // Ignore pipe close errors.
    }
  }
}

function assertApprovalPendingExact3Keys(out, label) {
  assert(out.isError === true, `${label}: expected APPROVAL_PENDING error, got success: ${out.text}`);
  assert(
    out.json?.code === 'APPROVAL_PENDING',
    `${label}: expected code APPROVAL_PENDING, got: ${out.text}`,
  );
  const details = out.json?.details;
  assert(details && typeof details === 'object' && !Array.isArray(details), `${label}: missing details object: ${out.text}`);
  const keys = Object.keys(details).sort();
  assert(
    keys.length === 3 &&
      keys[0] === 'approvalId' &&
      keys[1] === 'expiresAtMs' &&
      keys[2] === 'operationId',
    `${label}: APPROVAL_PENDING.details must have EXACTLY 3 keys [approvalId, expiresAtMs, operationId], got ${JSON.stringify(keys)} in ${out.text}`,
  );
  assert(typeof details.approvalId === 'string' && details.approvalId.length > 0, `${label}: invalid approvalId`);
  assert(typeof details.operationId === 'string' && details.operationId.length > 0, `${label}: invalid operationId`);
  assert(typeof details.expiresAtMs === 'number' && details.expiresAtMs > 0, `${label}: invalid expiresAtMs`);
  return details;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const agyBinary = resolveAgyBinary(opts.binary);
  const discovery = discoverBrowserBinary();
  if (discovery.error) {
    throw new Error(discovery.error);
  }
  if (!discovery.binary) {
    throw new Error(
      'No --load-extension-capable Chrome for Testing / Chromium / Brave binary found. Set AGY_CFT_BIN=/path/to/binary.',
    );
  }

  const browserKind = inferBrowserKind(discovery.binary);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-m2-e2e-'));
  const tempUserDataDir = path.join(tempRoot, 'profile');
  const tempExtDir = path.join(tempRoot, 'ext');
  fs.mkdirSync(tempUserDataDir, { recursive: true });

  // Keep Unix socket paths well below sun_path limits (103/107 bytes), and let
  // agy-chrome create runtimeDir itself so it gets the protected OS-private ACL.
  const runtimeSuffix = crypto.randomBytes(4).toString('hex');
  const runtimeDir =
    process.platform === 'win32'
      ? path.join(os.tmpdir(), `agy-e2e-${runtimeSuffix}`)
      : path.join('/tmp', `agy-e2e-${runtimeSuffix}`);
  const uploadTempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-m4-uploads-'));

  let fixture = null;
  let colorServer = null;
  let chromeProc = null;
  let cdpPipe = null;
  let mcp = null;
  let mcp2 = null;
  let alertTabId = null;
  let alertSession = null;
  let didInstall = false;
  let cleanupPromise = null;
  let summaryPayload = null;
  const passed = [];
  const step = (name) => {
    passed.push(name);
    console.log(`[PASS] ${name}`);
  };

  const cleanup = () => {
    if (cleanupPromise) {
      return cleanupPromise;
    }
    cleanupPromise = (async () => {
      const errors = [];
      if (mcp && alertTabId !== null && alertSession !== null) {
        try {
          await mcp.callTool('browser_tab_release', {
            tabId: alertTabId,
            session: alertSession,
            closeTab: true,
          }, 5_000);
        } catch {
          // Best-effort tab close before tearing down MCP and browser.
        }
        alertTabId = null;
        alertSession = null;
      }
      if (mcp2) {
        await mcp2.close().catch((err) => errors.push(`mcp2 close: ${err.message}`));
        mcp2 = null;
      }
      if (mcp) {
        await mcp.close().catch((err) => errors.push(`mcp close: ${err.message}`));
        mcp = null;
      }
      if (cdpPipe) {
        cdpPipe.close();
        cdpPipe = null;
      }
      if (chromeProc) {
        await killProcessTree(chromeProc, 'chrome').catch((err) =>
          errors.push(`chrome kill: ${err.message}`),
        );
        chromeProc = null;
      }
      if (fixture) {
        await fixture.close().catch((err) => errors.push(`fixture close: ${err.message}`));
        fixture = null;
      }
      if (colorServer) {
        await colorServer.close().catch((err) => errors.push(`colorServer close: ${err.message}`));
        colorServer = null;
      }
      if (didInstall) {
        try {
          verifyNmhUninstalled(agyBinary, browserKind, tempUserDataDir);
          didInstall = false;
        } catch (err) {
          errors.push(`NMH uninstall verification failed: ${err.message}`);
        }
      }
      for (const dir of [tempRoot, runtimeDir, uploadTempRoot]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        } catch (err) {
          errors.push(`temp dir cleanup (${dir}): ${err.message}`);
        }
      }
      if (errors.length > 0) {
        throw new Error(`Cleanup errors:\n- ${errors.join('\n- ')}`);
      }
    })();
    return cleanupPromise;
  };

  let signalHandling = false;
  const onSignal = (signal) => {
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    if (signalHandling) {
      return;
    }
    signalHandling = true;
    console.error(`Received ${signal}; cleaning up temporary resources...`);
    cleanup()
      .catch((err) => {
        console.error(err.message);
      })
      .finally(() => {
        process.exit(exitCode);
      });
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    const { extensionId, extensionDir } = createEphemeralExtensionCopy(opts.extensionDist, tempExtDir);
    console.log(
      JSON.stringify({
        phase: 'setup',
        agyBinary,
        browserBinary: discovery.binary,
        browserSource: discovery.source,
        browserKind,
        extensionId,
        remoteDebuggingPortUsed: false,
        runtimeDir,
      }),
    );

    // Refuse to overwrite any pre-existing NMH registry key or manifest.
    assertNoPreexistingNmhRegistration(browserKind, tempUserDataDir);
    didInstall = true;

    const installRes = runCliJson(agyBinary, [
      'install',
      '--extension-id',
      extensionId,
      '--browser',
      browserKind,
      '--user-data-dir',
      tempUserDataDir,
      '--binary-path',
      agyBinary,
      '--json',
    ]);
    assert(
      installRes.status === 0,
      `agy-chrome install failed (status=${installRes.status}): ${installRes.stderr || installRes.stdout}`,
    );

    const doctorRes = runCliJson(agyBinary, [
      'doctor',
      '--extension-id',
      extensionId,
      '--browser',
      browserKind,
      '--user-data-dir',
      tempUserDataDir,
      '--binary-path',
      agyBinary,
      '--runtime-dir',
      runtimeDir,
      '--json',
    ]);
    assert(
      doctorRes.status === 0 && doctorRes.json?.ok === true,
      `doctor failed: ${doctorRes.stdout || doctorRes.stderr}`,
    );
    assert(
      Array.isArray(doctorRes.json.warnings) && doctorRes.json.warnings.length === 0,
      `expected doctor warnings=0, got: ${JSON.stringify(doctorRes.json.warnings)}`,
    );
    step('doctor ok=true warnings=0');

    fixture = await startFixtureServer();
    colorServer = await startColorServer();

    const chromeArgs = [
      `--user-data-dir=${tempUserDataDir}`,
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--window-size=1280,900',
      '--remote-debugging-pipe',
    ];
    // Intentionally NO --remote-debugging-port (zero-port pipe only).
    if (!opts.headed) {
      chromeArgs.push('--headless=new');
    }
    chromeArgs.push('about:blank');

    chromeProc = spawn(discovery.binary, chromeArgs, {
      detached: process.platform !== 'win32',
      env: { ...process.env, AGY_CHROME_RUNTIME_DIR: runtimeDir },
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    });
    cdpPipe = new CdpPipeClient(chromeProc);
    await cdpPipe.initDiscovery();

    let chromeStderr = '';
    chromeProc.on('error', (err) => {
      chromeProc.__spawnError = err;
      chromeStderr += `\n[spawn error] ${err.message}`;
    });
    chromeProc.stderr.on('data', (chunk) => {
      if (chromeStderr.length < 4096) {
        chromeStderr += chunk.toString('utf8');
      }
    });

    const initialProfile = await pollForProfiles(
      agyBinary,
      runtimeDir,
      () => true,
      opts.timeoutMs,
      'initial connected Chrome profile',
    );
    assert(initialProfile.profileId, 'initial profile missing profileId');
    assert(initialProfile.browserSessionId, 'initial profile missing browserSessionId');
    step(`native host connected (pid=${initialProfile.pid}, hostGeneration=${initialProfile.hostGeneration})`);

    // Primary MCP session kept alive across the native-host kill test.
    mcp = new McpStdioClient(agyBinary, runtimeDir, 'primary');
    await mcp.initialize();

    const tools = await mcp.listTools();
    const toolNames = new Set(tools.map((t) => t.name));
    assert(
      toolNames.size === EXPECTED_M4_TOOLS.length &&
        EXPECTED_M4_TOOLS.every((name) => toolNames.has(name)),
      `expected exact 23 M4 tools ${JSON.stringify(EXPECTED_M4_TOOLS)}, got ${JSON.stringify(Array.from(toolNames).sort())}`,
    );
    step('tools/list exposes all 23 M4 tools');

    // browser_status clean (no stray leases field).
    const statusOut = await mcp.callToolOk('browser_status', {});
    assert(statusOut.json?.connected === true, `expected connected=true: ${statusOut.text}`);
    assert(!('leases' in statusOut.json), `browser_status must not contain stray 'leases' field: ${statusOut.text}`);
    step('browser_status connected & clean (no stray leases field)');

    // Protected and own origin blocks.
    await mcp.callToolExpectError('browser_tab_open', { url: 'chrome://settings' }, 'PROTECTED_ORIGIN');
    await mcp.callToolExpectError(
      'browser_tab_open',
      { url: `chrome-extension://${extensionId}/popup.html` },
      'OWN_ORIGIN_BLOCKED',
    );
    step('URL policy blocks PROTECTED_ORIGIN and OWN_ORIGIN_BLOCKED');

    // Open RED foreground + GREEN background tabs sharing same groupId.
    const redOpen = await mcp.callToolOk('browser_tab_open', {
      url: `${colorServer.origin}/red`,
      active: true,
      claim: true,
    });
    const redTabId = redOpen.json?.tab?.tabId;
    const redSession = redOpen.json?.lease?.sessionHandle;
    const redGroupId = redOpen.json?.tab?.groupId;
    assert(typeof redTabId === 'number', `missing redTabId: ${redOpen.text}`);
    assert(typeof redSession === 'string' && redSession.length > 0, `missing redSession: ${redOpen.text}`);
    assert(!('resumeCredential' in (redOpen.json?.lease || {})), 'resumeCredential leaked in RED browser_tab_open');

    const greenOpen = await mcp.callToolOk('browser_tab_open', {
      url: `${colorServer.origin}/green`,
      active: false,
      claim: true,
    });
    const greenTabId = greenOpen.json?.tab?.tabId;
    const greenSession = greenOpen.json?.lease?.sessionHandle;
    const greenGroupId = greenOpen.json?.tab?.groupId;
    assert(typeof greenTabId === 'number', `missing greenTabId: ${greenOpen.text}`);
    assert(typeof greenSession === 'string' && greenSession.length > 0, `missing greenSession: ${greenOpen.text}`);
    assert(!('resumeCredential' in (greenOpen.json?.lease || {})), 'resumeCredential leaked in GREEN browser_tab_open');
    assert(
      typeof redGroupId === 'number' && redGroupId >= 0 && greenGroupId === redGroupId,
      `expected RED and GREEN tabs to share groupId (red=${String(redGroupId)}, green=${String(greenGroupId)})`,
    );

    // Wait for initial load so documentGeneration settles before first screenshot.
    const greenWait = await mcp.callToolOk('browser_wait', {
      tabId: greenTabId,
      session: greenSession,
      condition: { kind: 'load_state', state: 'load' },
      timeoutMs: 10_000,
    });
    assert(
      greenWait.json?.satisfied === true,
      `expected GREEN load_state wait satisfied: ${greenWait.text}`,
    );

    // Screenshot inactive GREEN background tab and verify green pixels (retry once on transient nav race).
    let greenShot = await mcp.callTool('browser_screenshot', {
      tabId: greenTabId,
      session: greenSession,
      format: 'png',
    });
    if (greenShot.isError && /STALE_ELEMENT_REF|DOCUMENT_REPLACED|navigation/i.test(greenShot.text || '')) {
      await sleep(200);
      greenShot = await mcp.callToolOk('browser_screenshot', {
        tabId: greenTabId,
        session: greenSession,
        format: 'png',
      });
    } else {
      assert(
        !greenShot.isError,
        `Tool browser_screenshot returned error: ${greenShot.text || JSON.stringify(greenShot.raw)}`,
      );
    }
    assert(greenShot.imageBlock?.mimeType === 'image/png', 'expected PNG image block for GREEN tab');
    const greenPng = decodePngBase64(greenShot.imageBlock.data);
    assert(greenPng.width > 0 && greenPng.height > 0, 'GREEN screenshot has zero dimensions');
    const greenPixel = getPixelRgb(greenPng, greenPng.width / 2, greenPng.height / 2);
    assert(
      greenPixel.g > greenPixel.r + 100 && greenPixel.g > greenPixel.b + 100,
      `expected inactive GREEN screenshot center pixel to be strongly green, got ${JSON.stringify(greenPixel)}`,
    );
    step('RED fg + GREEN bg shared groupId, resumeCredential stripped, inactive GREEN pixel check');

    // Attach/snapshot RED tab BEFORE navigating to /oopif.html so navigate-after-attach OOPIF works.
    await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession });
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/oopif.html`,
      waitUntil: 'load',
    });
    const oopifSnap = await waitForOopifSnapshot(
      mcp,
      redTabId,
      redSession,
      fixture.originA,
      fixture.originB,
    );
    assert(oopifSnap.content?.origin === fixture.originA, 'OOPIF snapshot content.origin mismatch');
    assert(
      typeof oopifSnap.content?.boundary === 'string' && oopifSnap.content.boundary.length > 0,
      'OOPIF snapshot missing content.boundary',
    );
    const oopifRef = (oopifSnap.refs || []).find(
      (r) => r?.origin === fixture.originB && typeof r?.frameId === 'string' && r.frameId.length > 0,
    );
    assert(oopifRef, `expected cross-origin originB ref with frameId in OOPIF snapshot: ${JSON.stringify(oopifSnap.refs)}`);
    const oopifChildRead = await mcp.callToolOk('browser_read_text', {
      tabId: redTabId,
      session: redSession,
      frameId: oopifRef.frameId,
    });
    assert(
      oopifChildRead.json?.content?.origin === fixture.originB,
      `expected OOPIF child read_text origin ${fixture.originB}, got: ${oopifChildRead.text}`,
    );
    assert(
      typeof oopifChildRead.json?.content?.content === 'string' &&
        oopifChildRead.json.content.content.includes('Target Button'),
      `expected OOPIF child read_text to contain 'Target Button', got: ${oopifChildRead.text}`,
    );
    step('navigate-after-attach browser_snapshot on /oopif.html + child-frame browser_read_text (originB)');

    // Same-document #check navigation on /dialogs.html#check.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/dialogs.html`,
      waitUntil: 'load',
    });
    const hashNav = await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/dialogs.html#check`,
      waitUntil: 'load',
    });
    assert(
      hashNav.json?.delta?.url === `${fixture.originA}/dialogs.html#check`,
      `expected same-document #check URL, got: ${hashNav.text}`,
    );
    step('same-document #check navigation on /dialogs.html#check');

    // browser_tab_list (includeAll: false & true).
    const listControlled = await mcp.callToolOk('browser_tab_list', { includeAll: false });
    const controlledIds = new Set((listControlled.json?.tabs || []).map((t) => t.tabId));
    assert(
      controlledIds.has(redTabId) && controlledIds.has(greenTabId),
      `includeAll=false missing controlled tabs: ${listControlled.text}`,
    );
    const listAll = await mcp.callToolOk('browser_tab_list', { includeAll: true });
    assert(
      Array.isArray(listAll.json?.tabs) && listAll.json.tabs.length >= listControlled.json.tabs.length,
      `includeAll=true returned fewer tabs than includeAll=false: ${listAll.text}`,
    );
    step('browser_tab_list includeAll=false and includeAll=true');

    // browser_tab_claim conflict without takeover, atomic takeover with takeover: true,
    // resumeCredential stripped, and browser_tab_release via a second MCP client.
    mcp2 = new McpStdioClient(agyBinary, runtimeDir, 'secondary');
    await mcp2.initialize();

    await mcp2.callToolExpectError(
      'browser_tab_claim',
      { tabId: greenTabId },
      'TAB_LEASE_CONFLICT',
    );
    const takeoverOut = await mcp2.callToolOk('browser_tab_claim', {
      tabId: greenTabId,
      takeover: true,
      reason: 'e2e atomic takeover',
    });
    const greenSession2 = takeoverOut.json?.lease?.sessionHandle;
    assert(typeof greenSession2 === 'string' && greenSession2 !== greenSession, 'takeover must issue new sessionHandle');
    assert(
      !('resumeCredential' in (takeoverOut.json?.lease || {})),
      `resumeCredential must be stripped from browser_tab_claim: ${takeoverOut.text}`,
    );
    const releaseOut = await mcp2.callToolOk('browser_tab_release', {
      tabId: greenTabId,
      session: greenSession2,
      closeTab: true,
    });
    assert(
      releaseOut.json?.released === true && releaseOut.json?.closed === true,
      `unexpected browser_tab_release result: ${releaseOut.text}`,
    );
    await mcp2.close();
    mcp2 = null;
    step('browser_tab_claim conflict/takeover (resumeCredential stripped) & browser_tab_release');

    // browser_snapshot on /shadow-and-forms.html: open Shadow DOM refs + monotonic ref IDs across two snapshots in one docGen.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/shadow-and-forms.html`,
      waitUntil: 'load',
    });
    const shadowSnapOut1 = await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: redSession,
    });
    const shadowSnap1 = shadowSnapOut1.json;
    const shadowRefs1 = Array.isArray(shadowSnap1?.refs) ? shadowSnap1.refs : [];
    assert(shadowRefs1.length > 0, `expected non-empty refs on /shadow-and-forms.html: ${shadowSnapOut1.text}`);
    const openShadowBtnRef = shadowRefs1.find((r) =>
      (r?.name?.content || '').toLowerCase().includes('open shadow button'),
    );
    assert(
      openShadowBtnRef?.ref,
      `expected open Shadow DOM 'Open Shadow Button' ref in /shadow-and-forms.html snapshot: ${shadowSnapOut1.text}`,
    );

    const shadowSnapOut2 = await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: redSession,
    });
    const shadowSnap2 = shadowSnapOut2.json;
    const shadowRefs2 = Array.isArray(shadowSnap2?.refs) ? shadowSnap2.refs : [];
    assert(
      shadowSnap2.documentGeneration === shadowSnap1.documentGeneration,
      'expected two consecutive snapshots to share the same documentGeneration',
    );
    assert(shadowRefs2.length > 0, `second snapshot returned zero refs: ${shadowSnapOut2.text}`);
    const maxRef1 = Math.max(...shadowRefs1.map((r) => parseRefNumber(r.ref)));
    const minRef2 = Math.min(...shadowRefs2.map((r) => parseRefNumber(r.ref)));
    assert(
      minRef2 > maxRef1,
      `expected monotonic ref IDs across snapshots in same docGen (snap1 max=@e${maxRef1}, snap2 min=@e${minRef2})`,
    );
    step(`open Shadow DOM ref + monotonic ref IDs across snapshots (@e${maxRef1} < @e${minRef2})`);

    // browser_read_text (page + exact targeted @eN ref value + UntrustedPageContent provenance).
    const pageReadOut = await mcp.callToolOk('browser_read_text', {
      tabId: redTabId,
      session: redSession,
    });
    assert(
      pageReadOut.json?.content?.origin === fixture.originA,
      `page read_text origin mismatch: ${pageReadOut.text}`,
    );
    assert(
      typeof pageReadOut.json?.content?.boundary === 'string' &&
        pageReadOut.json.content.boundary.length > 0,
      `page read_text missing boundary: ${pageReadOut.text}`,
    );
    assert(
      (pageReadOut.json?.content?.content || '').includes('Shadow DOM'),
      `page read_text missing expected heading text: ${pageReadOut.text}`,
    );

    const openShadowBtnRef2 = shadowRefs2.find((r) =>
      (r?.name?.content || '').toLowerCase().includes('open shadow button'),
    );
    assert(
      openShadowBtnRef2?.ref,
      `expected open Shadow DOM 'Open Shadow Button' ref in second /shadow-and-forms.html snapshot: ${shadowSnapOut2.text}`,
    );

    const retiredShadowBtnTarget = {
      type: 'ref',
      ref: openShadowBtnRef.ref,
      expectedAttachmentGeneration: shadowSnap1.attachmentGeneration,
      expectedDocumentGeneration: shadowSnap1.documentGeneration,
      ...(openShadowBtnRef.frameId ? { frameId: openShadowBtnRef.frameId } : {}),
    };
    await mcp.callToolExpectError(
      'browser_read_text',
      {
        tabId: redTabId,
        session: redSession,
        target: retiredShadowBtnTarget,
      },
      'STALE_ELEMENT_REF',
    );

    const shadowBtnTarget = {
      type: 'ref',
      ref: openShadowBtnRef2.ref,
      expectedAttachmentGeneration: shadowSnap2.attachmentGeneration,
      expectedDocumentGeneration: shadowSnap2.documentGeneration,
      ...(openShadowBtnRef2.frameId ? { frameId: openShadowBtnRef2.frameId } : {}),
    };
    const refReadOut = await mcp.callToolOk('browser_read_text', {
      tabId: redTabId,
      session: redSession,
      target: shadowBtnTarget,
    });
    assert(
      refReadOut.json?.content?.origin === fixture.originA,
      `ref read_text origin mismatch: ${refReadOut.text}`,
    );
    assert(
      typeof refReadOut.json?.content?.boundary === 'string' &&
        refReadOut.json.content.boundary.length > 0,
      `ref read_text missing boundary: ${refReadOut.text}`,
    );
    assert(
      (refReadOut.json?.content?.content || '').trim() === 'Open Shadow Button',
      `expected exact targeted read_text 'Open Shadow Button', got: ${JSON.stringify(refReadOut.json?.content?.content)}`,
    );
    step('browser_read_text (page + retired ref STALE_ELEMENT_REF + exact targeted @eN value + provenance)');

    // Scrolled-page clip, fullPage screenshot, and SoM overlay pixel check on a known button's region.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${colorServer.origin}/scroll-som`,
      waitUntil: 'load',
    });
    const plainTopOut = await mcp.callToolOk('browser_screenshot', {
      tabId: redTabId,
      session: redSession,
      format: 'png',
      annotate: false,
    });
    const annotTopOut = await mcp.callToolOk('browser_screenshot', {
      tabId: redTabId,
      session: redSession,
      format: 'png',
      annotate: true,
    });
    assert(plainTopOut.json?.annotated === false, `expected annotated=false: ${plainTopOut.text}`);
    assert(annotTopOut.json?.annotated === true, `expected annotated=true: ${annotTopOut.text}`);
    const dpr = annotTopOut.json?.devicePixelRatio;
    assert(typeof dpr === 'number' && dpr > 0, `expected devicePixelRatio > 0: ${annotTopOut.text}`);

    const plainTopPng = decodePngBase64(plainTopOut.imageBlock.data);
    const annotTopPng = decodePngBase64(annotTopOut.imageBlock.data);
    const buttonRegion = {
      x: Math.max(0, (40 - 28) * dpr),
      y: Math.max(0, (40 - 28) * dpr),
      width: (220 + 56) * dpr,
      height: (64 + 56) * dpr,
    };
    const regionDiffPixels = computeDiffPixelCountInRegion(plainTopPng, annotTopPng, buttonRegion);
    assert(
      regionDiffPixels > 0,
      `SoM overlay did not render pixels on known button region ${JSON.stringify(buttonRegion)}`,
    );

    const fullPageOut = await mcp.callToolOk('browser_screenshot', {
      tabId: redTabId,
      session: redSession,
      format: 'png',
      fullPage: true,
    });
    const fullPagePng = decodePngBase64(fullPageOut.imageBlock.data);
    assert(
      fullPagePng.height > plainTopPng.height,
      `fullPage screenshot height (${fullPagePng.height}) did not exceed viewport height (${plainTopPng.height})`,
    );
    const bottomBluePixel = getPixelRgb(
      fullPagePng,
      fullPagePng.width / 2,
      Math.min(fullPagePng.height - 20, Math.round(1600 * dpr)),
    );
    assert(
      bottomBluePixel.b > bottomBluePixel.r + 100 && bottomBluePixel.b > bottomBluePixel.g + 100,
      `expected fullPage bottom band to be blue, got ${JSON.stringify(bottomBluePixel)}`,
    );

    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${colorServer.origin}/scroll-som#bottom-anchor`,
      waitUntil: 'load',
    });
    const scrolledClipOut = await mcp.callToolOk('browser_screenshot', {
      tabId: redTabId,
      session: redSession,
      format: 'png',
      clip: { x: 0, y: 0, width: 320, height: 180 },
    });
    const scrolledClipPng = decodePngBase64(scrolledClipOut.imageBlock.data);
    assert(
      scrolledClipPng.width > 0 &&
        scrolledClipPng.height > 0 &&
        (scrolledClipPng.width < plainTopPng.width || scrolledClipPng.height < plainTopPng.height),
      `scrolled clip dimensions ${scrolledClipPng.width}x${scrolledClipPng.height} not smaller than viewport ${plainTopPng.width}x${plainTopPng.height}`,
    );
    const clipEdgeBlue = getPixelRgb(scrolledClipPng, scrolledClipPng.width - 20, 20);
    assert(
      clipEdgeBlue.b > clipEdgeBlue.r + 100 && clipEdgeBlue.b > clipEdgeBlue.g + 100,
      `expected scrolled clip blue pixel (viewport-relative on scrolled page), got ${JSON.stringify(clipEdgeBlue)}`,
    );

    const scrolledCoordsRead = await mcp.callToolOk('browser_read_text', {
      tabId: redTabId,
      session: redSession,
      target: {
        type: 'coords',
        x: 100,
        y: 100,
        expectedDocumentGeneration: scrolledClipOut.json?.documentGeneration,
      },
    });
    assert(
      (scrolledCoordsRead.json?.content?.content || '').includes('SCROLLED_BAND_LABEL'),
      `expected scrolled coords read_text to hit SCROLLED_BAND_LABEL, got: ${scrolledCoordsRead.text}`,
    );
    step(
      `SoM button region diffPixels=${regionDiffPixels}, fullPage=${fullPagePng.width}x${fullPagePng.height}, scrolled clip=${scrolledClipPng.width}x${scrolledClipPng.height} + coords read_text`,
    );

    // /srcdoc-and-sensitive: redact sensitive inputs, skip hidden shadow nodes, allow screenshot with benign srcdoc.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${colorServer.origin}/srcdoc-and-sensitive`,
      waitUntil: 'load',
    });
    const sensSnapOut = await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: redSession,
    });
    const sensSnapText = sensSnapOut.json?.content?.content || '';
    const sensRefs = Array.isArray(sensSnapOut.json?.refs) ? sensSnapOut.json.refs : [];
    const sensRefsJson = JSON.stringify(sensRefs);
    assert(!sensSnapText.includes('4111222233334444'), 'snapshot text leaked raw cc-number input value');
    assert(!sensRefsJson.includes('4111222233334444'), 'snapshot refs leaked raw cc-number input value');
    assert(!sensSnapText.includes('s3cr3t'), 'snapshot text leaked raw password input value');
    assert(!sensRefsJson.includes('s3cr3t'), 'snapshot refs leaked raw password input value');
    assert(!sensSnapText.includes('Hidden Shadow Btn'), 'snapshot text leaked display:none shadow button');
    assert(!sensRefsJson.includes('Hidden Shadow Btn'), 'snapshot refs leaked display:none shadow button');
    assert(
      sensSnapText.includes('Visible Shadow Btn') ||
        sensRefs.some((r) => (r?.name?.content || '').includes('Visible Shadow Btn')),
      `snapshot missing Visible Shadow Btn: ${sensSnapOut.text}`,
    );
    const srcdocShotOut = await mcp.callToolOk('browser_screenshot', {
      tabId: redTabId,
      session: redSession,
      format: 'png',
    });
    const srcdocPng = decodePngBase64(srcdocShotOut.imageBlock.data);
    assert(srcdocPng.width > 0 && srcdocPng.height > 0, 'screenshot after benign srcdoc had zero dimensions');
    step('/srcdoc-and-sensitive redacts cc/password/hidden-shadow and allows benign srcdoc screenshot');

    // Hung JS alert() on active secondary tab must not permanently block screenshots on healthy primary tab.
    const alertOpen = await mcp.callToolOk('browser_tab_open', {
      url: `${colorServer.origin}/alert-hang`,
      active: true,
      claim: true,
    });
    alertTabId = alertOpen.json?.tab?.tabId;
    alertSession = alertOpen.json?.lease?.sessionHandle;
    assert(typeof alertTabId === 'number' && typeof alertSession === 'string', `invalid alert tab open: ${alertOpen.text}`);
    await sleep(800);
    const alertShot = await mcp.callTool(
      'browser_screenshot',
      {
        tabId: alertTabId,
        session: alertSession,
        format: 'png',
      },
      20_000,
    );
    assert(
      alertShot.isError === true &&
        (alertShot.text.includes('SCREENSHOT_UNAVAILABLE') || alertShot.text.includes('TIMEOUT')),
      `expected hung alert screenshot to fail with SCREENSHOT_UNAVAILABLE or TIMEOUT, got: isError=${String(alertShot.isError)} text=${alertShot.text}`,
    );
    const healthyShotAfterAlert = await mcp.callToolOk('browser_screenshot', {
      tabId: redTabId,
      session: redSession,
      format: 'png',
    });
    const healthyAfterAlertPng = decodePngBase64(healthyShotAfterAlert.imageBlock.data);
    assert(
      healthyAfterAlertPng.width > 0 && healthyAfterAlertPng.height > 0,
      'healthy tab screenshot after alert hang returned zero dimensions',
    );
    await mcp.callTool('browser_tab_release', {
      tabId: alertTabId,
      session: alertSession,
      closeTab: true,
    });
    alertTabId = null;
    alertSession = null;
    step(`alert() screenshot handled cleanly (isError=${alertShot.isError}) without blocking healthy tab screenshots`);

    // Page-initiated navigation bumps documentGeneration and rejects old @eN ref and old coords with STALE_ELEMENT_REF.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${colorServer.origin}/redirect-page`,
      waitUntil: 'load',
    });
    const preRedirectSnapOut = await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: redSession,
    });
    const preRedirectSnap = preRedirectSnapOut.json;
    const preRedirectRef = preRedirectSnap?.refs?.[0];
    assert(preRedirectRef?.ref, `missing ref on /redirect-page: ${preRedirectSnapOut.text}`);

    const postRedirectRead = await waitForRedirectDest(
      mcp,
      redTabId,
      redSession,
      colorServer.origin,
    );
    assert(
      postRedirectRead.documentGeneration !== preRedirectSnap.documentGeneration,
      `page-initiated navigation did not bump documentGeneration (${preRedirectSnap.documentGeneration} -> ${postRedirectRead.documentGeneration})`,
    );

    await mcp.callToolExpectError(
      'browser_read_text',
      {
        tabId: redTabId,
        session: redSession,
        target: {
          type: 'ref',
          ref: preRedirectRef.ref,
          expectedAttachmentGeneration: preRedirectSnap.attachmentGeneration,
          expectedDocumentGeneration: preRedirectSnap.documentGeneration,
        },
      },
      'STALE_ELEMENT_REF',
    );
    await mcp.callToolExpectError(
      'browser_read_text',
      {
        tabId: redTabId,
        session: redSession,
        target: {
          type: 'coords',
          x: 50,
          y: 50,
          expectedDocumentGeneration: preRedirectSnap.documentGeneration,
        },
      },
      'STALE_ELEMENT_REF',
    );
    step(
      `page-initiated navigation bumped docGen (${preRedirectSnap.documentGeneration}->${postRedirectRead.documentGeneration}) and rejected old ref & coords with STALE_ELEMENT_REF`,
    );

    // Check 17 (of 19): read/snapshot/screenshot succeed cleanly strictly overlapping isolated OOPIF detach/attach churn.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${colorServer.origin}/churn-iframe.html`,
      waitUntil: 'load',
    });
    const churnStartIdx = colorServer.getChurnEventCount();
    const churnDeadline = Date.now() + 5_000;
    let churnStats = colorServer.getChurnStatsSince(churnStartIdx);
    let churnRounds = 0;
    while (Date.now() < churnDeadline) {
      churnRounds += 1;
      const readRem = churnDeadline - Date.now();
      assert(readRem > 0, `OOPIF churn deadline expired before browser_read_text (round ${churnRounds})`);
      const churnRead = await mcp.callToolOk(
        'browser_read_text',
        {
          tabId: redTabId,
          session: redSession,
        },
        readRem,
      );
      assert(
        (churnRead.json?.content?.content || '').includes('Churn Root Stable'),
        `churn-iframe read_text (round ${churnRounds}) missing 'Churn Root Stable': ${churnRead.text}`,
      );
      const snapRem = churnDeadline - Date.now();
      assert(snapRem > 0, `OOPIF churn deadline expired before browser_snapshot (round ${churnRounds})`);
      const churnSnap = await mcp.callToolOk(
        'browser_snapshot',
        {
          tabId: redTabId,
          session: redSession,
        },
        snapRem,
      );
      const churnSnapText = churnSnap.json?.content?.content || '';
      const churnSnapRefs = Array.isArray(churnSnap.json?.refs) ? churnSnap.json.refs : [];
      assert(
        churnSnapText.includes('Churn Root Stable'),
        `churn-iframe snapshot (round ${churnRounds}) missing 'Churn Root Stable': ${churnSnap.text}`,
      );
      assert(
        churnSnapText.includes('stable-oopif-oac=true'),
        `churn-iframe snapshot (round ${churnRounds}) missing 'stable-oopif-oac=true': ${churnSnap.text}`,
      );
      assert(
        churnSnapText.includes(colorServer.churnChildOrigin) ||
          churnSnapRefs.some((r) => r?.origin === colorServer.churnChildOrigin),
        `churn-iframe snapshot (round ${churnRounds}) missing child origin ${colorServer.churnChildOrigin}: ${churnSnap.text}`,
      );
      const shotRem = churnDeadline - Date.now();
      assert(shotRem > 0, `OOPIF churn deadline expired before browser_screenshot (round ${churnRounds})`);
      const churnShot = await mcp.callToolOk(
        'browser_screenshot',
        {
          tabId: redTabId,
          session: redSession,
          format: 'png',
        },
        shotRem,
      );
      assert(
        churnShot.imageBlock?.mimeType === 'image/png',
        `churn-iframe screenshot (round ${churnRounds}) missing PNG image block: ${churnShot.text}`,
      );
      const churnPng = decodePngBase64(churnShot.imageBlock.data);
      assert(
        churnPng.width > 0 && churnPng.height > 0,
        `churn-iframe screenshot (round ${churnRounds}) returned zero dimensions`,
      );
      churnStats = colorServer.getChurnStatsSince(churnStartIdx);
      if (churnStats.deltaHits >= 2 && churnStats.intervalDistinctSteps >= 2) {
        break;
      }
    }
    assert(
      Date.now() <= churnDeadline &&
        churnStats.deltaHits >= 2 &&
        churnStats.intervalDistinctSteps >= 2,
      `expected OOPIF churn overlap within 5s window (rounds=${churnRounds}, startIdx=${churnStartIdx}, remainingMs=${churnDeadline - Date.now()}, stats=${JSON.stringify(churnStats)})`,
    );
    // Navigate back to a stable page so the cycling iframe timer stops before host-kill resume.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${colorServer.origin}/red`,
      waitUntil: 'load',
    });
    step(
      `isolated OOPIF detach/attach churn (rounds=${churnRounds}, deltaHits=${churnStats.deltaHits}, intervalSteps=${churnStats.intervalDistinctSteps}, total=${churnStats.total}, stable-oopif-oac=true) allows read_text, snapshot, and screenshot`,
    );

    // Live native-host kill + MV3 reconnect + transparent MCP session resume (pinned to original profileId/browserSessionId).
    const hostBefore = await pollForProfiles(
      agyBinary,
      runtimeDir,
      (p) =>
        p.profileId === initialProfile.profileId &&
        p.browserSessionId === initialProfile.browserSessionId,
      opts.timeoutMs,
      'pre-kill native host descriptor',
    );
    const prevPid = hostBefore.pid;
    const prevGen = BigInt(hostBefore.hostGeneration);

    killPidForce(prevPid);

    const hostAfter = await pollForProfiles(
      agyBinary,
      runtimeDir,
      (p) =>
        p.profileId === initialProfile.profileId &&
        p.browserSessionId === initialProfile.browserSessionId &&
        p.pid !== prevPid &&
        BigInt(p.hostGeneration) > prevGen,
      opts.reconnectTimeoutMs,
      `reconnected native host for ${initialProfile.profileId} (pid != ${prevPid}, hostGeneration > ${prevGen.toString()})`,
    );

    const resumedRead = await mcp.callToolOk('browser_read_text', {
      tabId: redTabId,
      session: redSession,
    });
    assert(
      resumedRead.json?.content?.origin === colorServer.origin,
      `resumed browser_read_text origin mismatch: ${resumedRead.text}`,
    );
    const resumedShot = await mcp.callToolOk('browser_screenshot', {
      tabId: redTabId,
      session: redSession,
      format: 'png',
    });
    assert(resumedShot.imageBlock?.mimeType === 'image/png', 'resumed browser_screenshot missing PNG');
    const resumedPng = decodePngBase64(resumedShot.imageBlock.data);
    assert(resumedPng.width > 0 && resumedPng.height > 0, 'resumed screenshot has zero dimensions');

    // Extend Check 18: verify an open JS dialog survives host restart and can be accepted
    // with the same dialogGeneration after reconnect.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/m3-dialogs.html`,
      waitUntil: 'load',
    });
    const dlgReconnectSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
    const dlgReconnectBtn = findRefByName(dlgReconnectSnap, 'Decisive Confirm');
    assert(dlgReconnectBtn, `missing Decisive Confirm button: ${JSON.stringify(dlgReconnectSnap?.refs)}`);
    const dlgOpenClick = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(dlgReconnectSnap, dlgReconnectBtn),
    });
    const preKillDialogGen = dlgOpenClick.json?.delta?.dialog?.dialogGeneration;
    assert(
      typeof preKillDialogGen === 'string' && preKillDialogGen.length > 0,
      `expected delta.dialog.dialogGeneration before host kill: ${dlgOpenClick.text}`,
    );

    const prevPid2 = hostAfter.pid;
    const prevGen2 = BigInt(hostAfter.hostGeneration);
    killPidForce(prevPid2);

    const hostAfter2 = await pollForProfiles(
      agyBinary,
      runtimeDir,
      (p) =>
        p.profileId === initialProfile.profileId &&
        p.browserSessionId === initialProfile.browserSessionId &&
        p.pid !== prevPid2 &&
        BigInt(p.hostGeneration) > prevGen2,
      opts.reconnectTimeoutMs,
      `reconnected native host (dialog survive) for ${initialProfile.profileId}`,
    );
    const statusWithDialog = await mcp.callToolOk('browser_status', {});
    const survivedEntry = (statusWithDialog.json?.activeDialogs || []).find(
      (entry) => entry?.tabId === redTabId,
    );
    assert(
      survivedEntry?.dialog?.dialogGeneration === preKillDialogGen,
      `expected dialogGeneration ${preKillDialogGen} to survive host restart, got: ${statusWithDialog.text}`,
    );
    await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: redSession,
      dialogGeneration: preKillDialogGen,
      action: 'accept',
    });
    await pollForText(mcp, redTabId, redSession, 'confirm=true');
    step(
      `live native-host kill + reconnect resume incl. open dialog surviving with same dialogGeneration=${preKillDialogGen} (pid ${prevPid}->${hostAfter.pid}->${hostAfter2.pid}, hostGen ${prevGen}->${hostAfter.hostGeneration}->${hostAfter2.hostGeneration})`,
    );

    // Check 20: browser_click (trusted, occlusion, force override, allowed OOPIF click).
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/m3-actions.html`,
      waitUntil: 'load',
    });
    const clickSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
    const trustedBtn = findRefByName(clickSnap, 'Trusted Click');
    assert(trustedBtn, `missing Trusted Click ref on /m3-actions.html: ${JSON.stringify(clickSnap?.refs)}`);
    const clickOut = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(clickSnap, trustedBtn),
    });
    const execState = clickOut.json?.delta?.runtimeState?.execution;
    assert(
      execState === 'idle' || execState === 'executing',
      `unexpected execution state: ${clickOut.text}`,
    );
    await pollForText(mcp, redTabId, redSession, 'clicks=1 trusted=true');

    // Occlusion check: click center of #occluded-btn ref (or coords fallback if hidden from AX).
    const occludedSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
    const occludedBtn = findRefByName(occludedSnap, 'Occluded Target');
    assert(occludedBtn, `missing Occluded Target ref: ${JSON.stringify(occludedSnap?.refs)}`);
    await mcp.callToolExpectError(
      'browser_click',
      {
        tabId: redTabId,
        session: redSession,
        target: targetFromRef(occludedSnap, occludedBtn),
      },
      'ELEMENT_OCCLUDED',
    );
    const forcedClick = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(occludedSnap, occludedBtn),
      force: true,
    });
    assert(forcedClick.json?.hitPoint, `forced click missing hitPoint: ${forcedClick.text}`);
    const occludedAfterText = await pollForText(mcp, redTabId, redSession, 'overlay-clicks=1');
    assert(
      occludedAfterText.includes('overlay-clicks=1') || occludedAfterText.includes('occluded-clicks=1'),
      `expected forced click to dispatch at point: ${occludedAfterText}`,
    );

    // Allowed cross-origin OOPIF click.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/m3-oopif.html`,
      waitUntil: 'load',
    });
    const m3OopifSnap = await waitForOopifSnapshot(
      mcp,
      redTabId,
      redSession,
      fixture.originA,
      fixture.originB,
    );
    const childBtnRef = findRefByName(m3OopifSnap, 'Child Action Button', { origin: fixture.originB });
    assert(childBtnRef?.frameId, `missing OOPIF Child Action Button ref: ${JSON.stringify(m3OopifSnap?.refs)}`);
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(m3OopifSnap, childBtnRef),
    });
    await pollForText(mcp, redTabId, redSession, 'child-clicks=1 trusted=true', 8_000, childBtnRef.frameId);
    step('Check 20: browser_click (trusted, ELEMENT_OCCLUDED, force:true override, allowed OOPIF click)');

    // Check 21: browser_type + browser_press_key (clearFirst, Unicode, delayMs, submit, chords, OOPIF input, delay budget).
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/m3-actions.html`,
      waitUntil: 'load',
    });
    const typeSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
    const typeInputRef = findRefByName(typeSnap, 'Type Input', { role: 'textbox' }) || findRefByName(typeSnap, 'Type Input');
    assert(typeInputRef, `missing Type Input ref: ${JSON.stringify(typeSnap?.refs)}`);

    await mcp.callToolExpectError(
      'browser_type',
      {
        tabId: redTabId,
        session: redSession,
        target: targetFromRef(typeSnap, typeInputRef),
        text: '12345678901234567890',
        delayMs: 2000,
      },
      'INVALID_PARAMS',
    );

    const unicodeSample = 'héllo 世界!';
    const typeOut = await mcp.callToolOk('browser_type', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(typeSnap, typeInputRef),
      text: unicodeSample,
      clearFirst: true,
      delayMs: 15,
      submit: true,
    });
    assert(
      !JSON.stringify(typeOut.json?.delta?.summary || '').includes(unicodeSample),
      `browser_type summary must not leak typed text: ${typeOut.text}`,
    );
    await pollForText(mcp, redTabId, redSession, `submits=1`);
    const typeTextCheck = await readPageText(mcp, redTabId, redSession);
    assert(typeTextCheck.includes(`value=${unicodeSample}`), `expected typed Unicode value in status: ${typeTextCheck}`);

    // Key chords: Control+a, Enter, Escape.
    await mcp.callToolOk('browser_press_key', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(typeSnap, typeInputRef),
      key: 'a',
      modifiers: ['control'],
    });
    await mcp.callToolOk('browser_press_key', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(typeSnap, typeInputRef),
      key: 'Enter',
    });
    await pollForText(mcp, redTabId, redSession, 'submits=2');
    await mcp.callToolOk('browser_press_key', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(typeSnap, typeInputRef),
      key: 'Escape',
    });
    await pollForText(mcp, redTabId, redSession, 'key=Escape');

    // Type into allowed OOPIF input.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/m3-oopif.html`,
      waitUntil: 'load',
    });
    const typeOopifSnap = await waitForOopifSnapshot(
      mcp,
      redTabId,
      redSession,
      fixture.originA,
      fixture.originB,
    );
    const childInputRef = findRefByName(typeOopifSnap, 'Child Input', { origin: fixture.originB });
    assert(childInputRef?.frameId, `missing OOPIF Child Input ref: ${JSON.stringify(typeOopifSnap?.refs)}`);
    await mcp.callToolOk('browser_type', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(typeOopifSnap, childInputRef),
      text: 'oopif-typed-ok',
      clearFirst: true,
    });
    await pollForText(mcp, redTabId, redSession, 'val=oopif-typed-ok', 8_000, childInputRef.frameId);
    step('Check 21: browser_type + browser_press_key (clearFirst, Unicode, delayMs, submit, chords, OOPIF input, delay budget)');

    // Check 22: browser_fill_form (text, single-step trusted select, multi-step select == 1 change, label-covered checkbox, radio, reject radio="false", submitTarget).
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/m3-actions.html`,
      waitUntil: 'load',
    });
    const formSnap1 = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
    const fSelect1 = findRefByName(formSnap1, 'Choice');
    const fRadio2_1 = findRefByName(formSnap1, 'Opt 2');
    assert(fSelect1 && fRadio2_1, `missing form refs: ${JSON.stringify(formSnap1?.refs)}`);

    await mcp.callToolExpectError(
      'browser_fill_form',
      {
        tabId: redTabId,
        session: redSession,
        fields: [{ target: targetFromRef(formSnap1, fRadio2_1), kind: 'radio', value: 'false' }],
      },
      'INVALID_PARAMS',
    );

    // Single-step adjacent select (a -> b): trusted ArrowDown on non-macOS.
    const singleSelectOut = await mcp.callToolOk('browser_fill_form', {
      tabId: redTabId,
      session: redSession,
      fields: [{ target: targetFromRef(formSnap1, fSelect1), kind: 'select', value: 'b' }],
    });
    const singleSelectText = await pollForText(mcp, redTabId, redSession, 'select=b');
    if (process.platform !== 'darwin') {
      assert(
        singleSelectText.includes('change=1') && singleSelectText.includes('changeTrusted=true'),
        `expected single-step select change=1 changeTrusted=true, got: ${singleSelectText}`,
      );
    } else {
      assert(
        singleSelectText.includes('change=1') &&
          (singleSelectOut.json?.delta?.summary || '').includes('scripted select fallback'),
        `expected macOS select scripted fallback with change=1: ${singleSelectText} / ${singleSelectOut.text}`,
      );
    }

    // Fresh load for multi-step select (a -> c) asserting EXACTLY ONE change event.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/m3-actions.html`,
      waitUntil: 'load',
    });
    const formSnap2 = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
    const fText = findRefByName(formSnap2, 'Name');
    const fSelect2 = findRefByName(formSnap2, 'Choice');
    const fCheckbox = findRefByName(formSnap2, 'Agree Terms', { role: 'checkbox' }) || findRefByName(formSnap2, 'Agree Terms');
    const fRadio2 = findRefByName(formSnap2, 'Opt 2');
    const fSubmit = findRefByName(formSnap2, 'Submit Form');
    assert(fText && fSelect2 && fCheckbox && fRadio2 && fSubmit, `missing full form refs: ${JSON.stringify(formSnap2?.refs)}`);

    const fullFormOut = await mcp.callToolOk('browser_fill_form', {
      tabId: redTabId,
      session: redSession,
      fields: [
        { target: targetFromRef(formSnap2, fText), kind: 'text', value: 'Ada Lovelace' },
        { target: targetFromRef(formSnap2, fSelect2), kind: 'select', value: 'c' },
        { target: targetFromRef(formSnap2, fCheckbox), kind: 'checkbox', value: 'true' },
        { target: targetFromRef(formSnap2, fRadio2), kind: 'radio', value: 'true' },
      ],
      submitTarget: targetFromRef(formSnap2, fSubmit),
    });
    assert(
      (fullFormOut.json?.delta?.summary || '').includes('scripted select fallback'),
      `expected scripted select fallback tag in delta.summary: ${fullFormOut.text}`,
    );
    const fullFormText = await pollForText(mcp, redTabId, redSession, 'submitted=1');
    assert(fullFormText.includes('text=Ada Lovelace'), `missing text value: ${fullFormText}`);
    assert(fullFormText.includes('select=c'), `missing select=c: ${fullFormText}`);
    assert(fullFormText.includes('change=1'), `multi-step select must fire EXACTLY ONE change event: ${fullFormText}`);
    assert(fullFormText.includes('checked=true'), `styled label-covered checkbox not checked: ${fullFormText}`);
    assert(fullFormText.includes('radio=opt2'), `radio not set to opt2: ${fullFormText}`);
    step('Check 22: browser_fill_form (text, single-step trusted select, multi-step select change=1, label-covered checkbox, radio, radio="false" rejected, submitTarget)');

    // Check 23: browser_pointer (hover, pointer drag, HTML5 draggable drag, mid-drag cancellation cleanup).
    const ptrSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
    const hoverRef = findRefByName(ptrSnap, 'Hover Target');
    const dragSrcRef = findRefByName(ptrSnap, 'Drag Source');
    const dragDstRef = findRefByName(ptrSnap, 'Drag Target');
    const h5SrcRef = findRefByName(ptrSnap, 'HTML5 Source');
    const h5DstRef = findRefByName(ptrSnap, 'HTML5 Target');
    const postCancelBtnRef = findRefByName(ptrSnap, 'Post Cancel Button');
    assert(
      hoverRef && dragSrcRef && dragDstRef && h5SrcRef && h5DstRef && postCancelBtnRef,
      `missing pointer refs on /m3-actions.html: ${JSON.stringify(ptrSnap?.refs)}`,
    );

    await mcp.callToolOk('browser_pointer', {
      tabId: redTabId,
      session: redSession,
      action: 'hover',
      target: targetFromRef(ptrSnap, hoverRef),
    });
    await pollForText(mcp, redTabId, redSession, 'hovered=true count=1');

    await mcp.callToolOk('browser_pointer', {
      tabId: redTabId,
      session: redSession,
      action: 'drag',
      target: targetFromRef(ptrSnap, dragSrcRef),
      endTarget: targetFromRef(ptrSnap, dragDstRef),
      steps: 8,
    });
    const dragText = await pollForText(mcp, redTabId, redSession, 'dropped=true');
    assert(dragText.includes('active=false'), `pointer drag left mouse active: ${dragText}`);

    await mcp.callToolOk('browser_pointer', {
      tabId: redTabId,
      session: redSession,
      action: 'drag',
      target: targetFromRef(ptrSnap, h5SrcRef),
      endTarget: targetFromRef(ptrSnap, h5DstRef),
      steps: 8,
    });
    await pollForText(mcp, redTabId, redSession, 'data=drag-payload-ok');

    // Mid-drag cancellation synchronized on monotonic dragRunId + page-generated attempt ID (no blind race).
    const cancelRunId = fixture.resetDragEvents();
    const dragCancelCall = mcp.callToolCancellable('browser_pointer', {
      tabId: redTabId,
      session: redSession,
      action: 'drag',
      target: targetFromRef(ptrSnap, dragSrcRef),
      endTarget: targetFromRef(ptrSnap, dragDstRef),
      steps: 50,
    }, 5_000);
    const downEvt = await fixture.waitForDragEvent('mousedown', 5_000, cancelRunId);
    assert(typeof downEvt.attempt === 'number' && downEvt.attempt > 0, `missing drag attempt ID on mousedown: ${JSON.stringify(downEvt)}`);
    dragCancelCall.cancel('e2e mid-drag cancel');
    let dragCancelResult = null;
    try {
      dragCancelResult = await dragCancelCall.promise;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isExpectedNoResponse =
        msg.includes('Timed out after') && msg.includes('waiting for tools/call');
      if (!isExpectedNoResponse) {
        throw err;
      }
    }
    if (dragCancelResult !== null) {
      assert(
        dragCancelResult.isError === true,
        `mid-drag cancel must NOT resolve as a non-error success response: ${dragCancelResult.text}`,
      );
      assert(
        dragCancelResult.text.includes('CANCELLED') || dragCancelResult.text.includes('TIMEOUT'),
        `unexpected mid-drag cancel error: ${dragCancelResult.text}`,
      );
    }
    const upEvt = await fixture.waitForDragEvent('mouseup', 5_000, cancelRunId, downEvt.attempt);
    assert(
      upEvt.dropped === false && upEvt.active === false,
      `mid-drag cancel mouseup must report dropped=false and active=false: ${JSON.stringify(upEvt)}`,
    );
    const cancelEvents = fixture.getDragEvents(cancelRunId, downEvt.attempt);
    assert(
      !cancelEvents.some((e) => e.kind === 'drop'),
      `mid-drag cancel must NOT allow drag to complete before cancel (attempt=${downEvt.attempt}): ${JSON.stringify(cancelEvents)}`,
    );
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(ptrSnap, postCancelBtnRef),
    });
    const postCancelText = await pollForText(mcp, redTabId, redSession, 'post-cancel-clicks=1');
    assert(postCancelText.includes('active=false'), `mid-drag cancel left mouse active: ${postCancelText}`);
    step('Check 23: browser_pointer (hover, drag, HTML5 draggable drag, runId+attempt mid-drag cancel & mouseup cleanup)');

    // Check 24: browser_scroll (viewport + container instant + readback, inactive background tab click & wheel scroll).
    // Reset to top via fresh navigation so offsets start at 0.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/m3-actions.html`,
      waitUntil: 'load',
    });
    const vpScrollOut = await mcp.callToolOk('browser_scroll', {
      tabId: redTabId,
      session: redSession,
      deltaX: 0,
      deltaY: 500,
      behavior: 'instant',
    });
    assert(
      typeof vpScrollOut.json?.scrollY === 'number' && vpScrollOut.json.scrollY >= 400,
      `expected viewport scrollY >= 400, got: ${vpScrollOut.text}`,
    );
    await pollForText(mcp, redTabId, redSession, `winY=${Math.round(vpScrollOut.json.scrollY)}`);

    const freshScrollSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
    const containerRef =
      findRefByName(freshScrollSnap, 'Inner scrollable container', { role: 'region' }) ||
      findRefByName(freshScrollSnap, 'Inner scrollable container');
    assert(containerRef, `missing inner scrollable container ref: ${JSON.stringify(freshScrollSnap?.refs)}`);
    const boxScrollOut = await mcp.callToolOk('browser_scroll', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(freshScrollSnap, containerRef),
      deltaX: 120,
      deltaY: 220,
      behavior: 'instant',
    });
    assert(
      boxScrollOut.json?.scrollX > 0 && boxScrollOut.json?.scrollY > 0,
      `expected inner container scrollX/scrollY > 0, got: ${boxScrollOut.text}`,
    );

    // Inactive background tab click & wheel scroll.
    const fgCoverOpen = await mcp.callToolOk('browser_tab_open', {
      url: `${colorServer.origin}/red`,
      active: true,
      claim: true,
    });
    const fgCoverTabId = fgCoverOpen.json?.tab?.tabId;
    const fgCoverSession = fgCoverOpen.json?.lease?.sessionHandle;
    try {
      const bgSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
      const bgClickBtn = findRefByName(bgSnap, 'Trusted Click');
      assert(bgClickBtn, `missing Trusted Click ref in bg tab`);
      await mcp.callToolOk('browser_click', {
        tabId: redTabId,
        session: redSession,
        target: targetFromRef(bgSnap, bgClickBtn),
      });
      await pollForText(mcp, redTabId, redSession, 'clicks=1 trusted=true');
      const bgScrollOut = await mcp.callToolOk('browser_scroll', {
        tabId: redTabId,
        session: redSession,
        deltaX: 0,
        deltaY: 250,
        behavior: 'instant',
      });
      assert(bgScrollOut.json?.scrollY >= 150, `expected bg wheel scrollY >= 150, got: ${bgScrollOut.text}`);
    } finally {
      await mcp.callTool('browser_tab_release', {
        tabId: fgCoverTabId,
        session: fgCoverSession,
        closeTab: true,
      }).catch(() => {});
    }
    step('Check 24: browser_scroll (viewport & container instant readback, inactive background tab click & wheel scroll)');

    // Check 25: browser_dialog & beforeunload.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: redSession,
      action: 'goto',
      url: `${fixture.originA}/m3-dialogs.html`,
      waitUntil: 'load',
    });
    const dlgSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: redSession })).json;
    const btnConfirm = findRefByName(dlgSnap, 'Decisive Confirm');
    const btnMousedown = findRefByName(dlgSnap, 'Mousedown Confirm');
    const btnChained = findRefByName(dlgSnap, 'Chained Confirm Alert');
    const btnOversized = findRefByName(dlgSnap, 'Oversized Alert');
    const btnArmBu = findRefByName(dlgSnap, 'Arm BeforeUnload');
    assert(btnConfirm && btnMousedown && btnChained && btnOversized && btnArmBu, `missing dialog fixture refs: ${JSON.stringify(dlgSnap?.refs)}`);

    // 25a. Decisive click -> confirm("Proceed?") returns OK with delta.dialog.
    const confirmClick = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(dlgSnap, btnConfirm),
    });
    const confirmDlg = confirmClick.json?.delta?.dialog;
    assert(
      confirmDlg?.dialogGeneration &&
        confirmDlg?.dialogType === 'confirm' &&
        (confirmDlg?.message?.content || '').includes('Proceed?'),
      `expected confirm('Proceed?') in delta.dialog: ${confirmClick.text}`,
    );
    const activeGen = confirmDlg.dialogGeneration;

    // 25b. Normal-lane read and action fail fast with dialog_active + dialogGeneration.
    const blockedRead = await mcp.callTool('browser_read_text', { tabId: redTabId, session: redSession }, 5_000);
    assert(
      blockedRead.isError && blockedRead.text.includes('dialog_active') && blockedRead.text.includes(activeGen),
      `expected blocked read with dialog_active + ${activeGen}, got: ${blockedRead.text}`,
    );
    const blockedClick = await mcp.callTool('browser_click', {
      tabId: redTabId,
      session: redSession,
      target: targetFromRef(dlgSnap, btnConfirm),
    }, 5_000);
    assert(
      blockedClick.isError && blockedClick.text.includes('dialog_active') && blockedClick.text.includes(activeGen),
      `expected blocked click with dialog_active + ${activeGen}, got: ${blockedClick.text}`,
    );

    // 25c. Stale dialogGeneration fails with DIALOG_GENERATION_MISMATCH.
    await mcp.callToolExpectError(
      'browser_dialog',
      { tabId: redTabId, session: redSession, dialogGeneration: '999999999', action: 'dismiss' },
      'DIALOG_GENERATION_MISMATCH',
    );

    // 25d. Redaction check: owner sees full message; second MCP client sees '[redacted]'.
    const ownerStatus = await mcp.callToolOk('browser_status', {});
    const ownerEntry = (ownerStatus.json?.activeDialogs || []).find((e) => e?.tabId === redTabId);
    assert(
      (ownerEntry?.dialog?.message?.content || '').includes('Proceed?'),
      `expected owner browser_status to disclose full message: ${ownerStatus.text}`,
    );

    mcp2 = new McpStdioClient(agyBinary, runtimeDir, 'dialog-observer');
    await mcp2.initialize();
    const foreignStatus = await mcp2.callToolOk('browser_status', {});
    const foreignEntry = (foreignStatus.json?.activeDialogs || []).find((e) => e?.tabId === redTabId);
    assert(
      foreignEntry?.dialog?.message?.content === '[redacted]',
      `expected second MCP client browser_status to redact dialog message, got: ${foreignStatus.text}`,
    );

    // 25e. Lease takeover while dialog active preserves physical attachment & lets new owner accept dialog.
    const takeoverDlgOut = await mcp2.callToolOk('browser_tab_claim', {
      tabId: redTabId,
      takeover: true,
      reason: 'e2e dialog takeover',
    });
    const newOwnerSession = takeoverDlgOut.json?.lease?.sessionHandle;
    assert(newOwnerSession && newOwnerSession !== redSession, `takeover did not rotate session`);
    await mcp2.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: newOwnerSession,
      dialogGeneration: activeGen,
      action: 'accept',
    });
    await pollForText(mcp2, redTabId, newOwnerSession, 'confirm=true');

    // Return lease back to primary MCP client.
    const reclaimOut = await mcp.callToolOk('browser_tab_claim', {
      tabId: redTabId,
      takeover: true,
      reason: 'e2e return lease',
    });
    let activeRedSession = reclaimOut.json?.lease?.sessionHandle;
    assert(activeRedSession, 'failed to reclaim lease');
    await mcp2.close();
    mcp2 = null;

    // 25f. mousedown-triggered dialog returns non-retryable outcome: "unknown" with progress + dialogGeneration.
    const mdSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: activeRedSession })).json;
    const mdBtn = findRefByName(mdSnap, 'Mousedown Confirm');
    const mdOut = await mcp.callTool('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(mdSnap, mdBtn),
    });
    assert(
      mdOut.isError &&
        mdOut.json?.outcome === 'unknown' &&
        mdOut.json?.retryable === false &&
        typeof mdOut.json?.details?.dialogGeneration === 'string' &&
        mdOut.json.details.dialogGeneration.length > 0,
      `expected structured mousedown dialog error (outcome=unknown, retryable=false, details.dialogGeneration): ${mdOut.text}`,
    );
    const mdGen = mdOut.json.details.dialogGeneration;
    await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: activeRedSession,
      dialogGeneration: mdGen,
      action: 'dismiss',
    });
    await pollForText(mcp, redTabId, activeRedSession, 'mousedown-confirm=false');

    // 25g. Chained confirm -> alert surfaces follow-up alert in delta.dialog.
    const chSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: activeRedSession })).json;
    const chBtn = findRefByName(chSnap, 'Chained Confirm Alert');
    const chClick = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(chSnap, chBtn),
    });
    const step1Gen = chClick.json?.delta?.dialog?.dialogGeneration;
    assert(step1Gen && (chClick.json?.delta?.dialog?.message?.content || '').includes('Step 1?'), `missing Step 1 dialog: ${chClick.text}`);
    const chAccept = await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: activeRedSession,
      dialogGeneration: step1Gen,
      action: 'accept',
    });
    const step2Dlg = chAccept.json?.delta?.dialog;
    assert(
      step2Dlg?.dialogGeneration &&
        step2Dlg.dialogGeneration !== step1Gen &&
        (step2Dlg?.message?.content || '').includes('Step 2!'),
      `expected chained Step 2 alert in delta.dialog: ${chAccept.text}`,
    );
    await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: activeRedSession,
      dialogGeneration: step2Dlg.dialogGeneration,
      action: 'accept',
    });
    await pollForText(mcp, redTabId, activeRedSession, 'chained=accepted-both');

    // 25h. Oversized (>10 KiB) dialog message cleanly capped (<= 8 KiB) without breaking IPC.
    const ovSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: activeRedSession })).json;
    const ovBtn = findRefByName(ovSnap, 'Oversized Alert');
    const ovClick = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(ovSnap, ovBtn),
    });
    const ovDlg = ovClick.json?.delta?.dialog;
    assert(ovDlg?.dialogGeneration, `missing oversized dialogGeneration: ${ovClick.text}`);
    const ovBytes = Buffer.byteLength(ovDlg?.message?.content || '', 'utf8');
    assert(ovBytes <= 8192, `oversized dialog message was not capped to <= 8192 bytes (got ${ovBytes})`);
    await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: activeRedSession,
      dialogGeneration: ovDlg.dialogGeneration,
      action: 'accept',
    });
    await pollForText(mcp, redTabId, activeRedSession, 'oversized=closed');

    // 25i. beforeunload during browser_navigate does not hang and can be handled cleanly.
    const buSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: activeRedSession })).json;
    const buBtn = findRefByName(buSnap, 'Arm BeforeUnload');
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(buSnap, buBtn),
    });
    await pollForText(mcp, redTabId, activeRedSession, 'beforeunload=true');
    const navCall = mcp.callToolCancellable(
      'browser_navigate',
      {
        tabId: redTabId,
        session: activeRedSession,
        action: 'goto',
        url: `${fixture.originA}/m3-actions.html`,
        waitUntil: 'load',
      },
      12_000,
    );
    const buWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'dialog', active: true },
      timeoutMs: 6_000,
    });
    const buGen = buWait.json?.delta?.dialog?.dialogGeneration;
    assert(buWait.json?.satisfied === true && buGen, `expected beforeunload dialog to surface: ${buWait.text}`);
    await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: activeRedSession,
      dialogGeneration: buGen,
      action: 'accept',
    });
    const navRes = await navCall.promise;
    assert(!navRes.isError, `browser_navigate after beforeunload accept failed: ${navRes.text}`);
    await pollForText(mcp, redTabId, activeRedSession, 'M3 Actions Fixture');
    step('Check 25: browser_dialog & beforeunload (decisive confirm, dialog_active, stale gen, redaction, takeover, mousedown unknown, chained confirm->alert, oversized cap, beforeunload)');

    // Check 26: browser_wait.
    // 26a. Fresh tab -> first browser_wait(dialog) without preceding snapshot.
    const freshAlertOpen = await mcp.callToolOk('browser_tab_open', {
      url: `${colorServer.origin}/alert-hang`,
      active: false,
      claim: true,
    });
    const freshAlertTabId = freshAlertOpen.json?.tab?.tabId;
    const freshAlertSession = freshAlertOpen.json?.lease?.sessionHandle;
    try {
      const freshDlgWait = await mcp.callToolOk('browser_wait', {
        tabId: freshAlertTabId,
        session: freshAlertSession,
        condition: { kind: 'dialog', active: true },
        timeoutMs: 8_000,
      });
      assert(
        freshDlgWait.json?.satisfied === true && freshDlgWait.json?.delta?.dialog?.dialogGeneration,
        `fresh tab first browser_wait(dialog) failed: ${freshDlgWait.text}`,
      );
      // While dialog stays open, wait(dialog, active: false) must time out cleanly with satisfied: false.
      const stillOpenWait = await mcp.callToolOk('browser_wait', {
        tabId: freshAlertTabId,
        session: freshAlertSession,
        condition: { kind: 'dialog', active: false },
        timeoutMs: 600,
      });
      assert(
        stillOpenWait.json?.satisfied === false,
        `expected wait(dialog, active:false) while open to return satisfied=false: ${stillOpenWait.text}`,
      );
      await mcp.callToolOk('browser_dialog', {
        tabId: freshAlertTabId,
        session: freshAlertSession,
        dialogGeneration: freshDlgWait.json.delta.dialog.dialogGeneration,
        action: 'dismiss',
      });
    } finally {
      await mcp.callTool('browser_tab_release', {
        tabId: freshAlertTabId,
        session: freshAlertSession,
        closeTab: true,
      }).catch(() => {});
    }

    // 26b. url, load_state (load + network_idle), text (present true/false), ref_state (visible/hidden/detached), timeout.
    const urlWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'url', pattern: '/m3-actions.html' },
      timeoutMs: 4_000,
    });
    assert(urlWait.json?.satisfied === true, `url wait failed: ${urlWait.text}`);

    const loadWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'load_state', state: 'load' },
      timeoutMs: 4_000,
    });
    assert(loadWait.json?.satisfied === true, `load_state load wait failed: ${loadWait.text}`);

    const wSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: activeRedSession })).json;
    const revealBtn = findRefByName(wSnap, 'Reveal Delayed');
    const hideBtn = findRefByName(wSnap, 'Hide Target');
    const detachBtn = findRefByName(wSnap, 'Detach Target');
    const incBtn = findRefByName(wSnap, 'Inc Counter');
    const waitTargetRef = findRefByName(wSnap, 'Wait Target Visible');
    assert(revealBtn && hideBtn && detachBtn && incBtn, `missing wait fixture buttons`);
    assert(waitTargetRef, `missing #wait-target ref in snapshot (must not silently skip ref_state): ${JSON.stringify(wSnap?.refs)}`);

    // Real network_idle check: navigate with ?slowLoad=1 so /m3-slow?ms=400 is genuinely in-flight.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${fixture.originA}/m3-actions.html?slowLoad=1`,
      waitUntil: 'commit',
    });
    const idleWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'load_state', state: 'network_idle' },
      timeoutMs: 6_000,
    });
    const afterIdleText = await readPageText(mcp, redTabId, activeRedSession);
    assert(
      idleWait.json?.satisfied === true,
      `network_idle wait failed (slowDoneInPage=${afterIdleText.includes('slow-done=1')}): ${idleWait.text}`,
    );
    assert(
      afterIdleText.includes('slow-done=1'),
      `expected /m3-slow?ms=400 to have finished before network_idle resolved, got: ${afterIdleText}`,
    );

    // Re-snapshot after the ?slowLoad=1 navigation before clicking wait buttons.
    const wSnap2 = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: activeRedSession })).json;
    const revealBtn2 = findRefByName(wSnap2, 'Reveal Delayed');
    const hideBtn2 = findRefByName(wSnap2, 'Hide Target');
    const detachBtn2 = findRefByName(wSnap2, 'Detach Target');
    const incBtn2 = findRefByName(wSnap2, 'Inc Counter');
    const waitTargetRef2 = findRefByName(wSnap2, 'Wait Target Visible');
    assert(revealBtn2 && hideBtn2 && detachBtn2 && incBtn2 && waitTargetRef2, `missing post-slowLoad wait refs`);

    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(wSnap2, revealBtn2),
    });
    const textPresentWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'DYNAMIC_READY', present: true },
      timeoutMs: 5_000,
    });
    assert(textPresentWait.json?.satisfied === true, `text present=true wait failed: ${textPresentWait.text}`);

    const textAbsentWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'DEFINITELY_ABSENT_XYZ', present: false },
      timeoutMs: 3_000,
    });
    assert(textAbsentWait.json?.satisfied === true, `text present=false wait failed: ${textAbsentWait.text}`);

    // Timeout returns satisfied: false cleanly (not error).
    const timeoutWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'NEVER_APPEARS_999', present: true },
      timeoutMs: 500,
    });
    assert(timeoutWait.json?.satisfied === false, `expected timeout satisfied=false: ${timeoutWait.text}`);

    // Concurrent browser_wait(text) polling alongside repeated clicks.
    const concurrentWaitPromise = mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'counter=3', present: true },
      timeoutMs: 8_000,
    });
    await sleep(100);
    for (let i = 0; i < 3; i += 1) {
      await mcp.callToolOk('browser_click', {
        tabId: redTabId,
        session: activeRedSession,
        target: targetFromRef(wSnap2, incBtn2),
      });
    }
    const concurrentWaitRes = await concurrentWaitPromise;
    assert(concurrentWaitRes.json?.satisfied === true, `concurrent wait failed: ${concurrentWaitRes.text}`);

    // ref_state: visible -> hidden -> detached (UNCONDITIONAL assertions).
    const visWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: {
        kind: 'ref_state',
        ref: waitTargetRef2.ref,
        state: 'visible',
        expectedAttachmentGeneration: wSnap2.attachmentGeneration,
      },
      timeoutMs: 3_000,
    });
    assert(visWait.json?.satisfied === true, `ref_state visible failed: ${visWait.text}`);
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(wSnap2, hideBtn2),
    });
    const hidWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: {
        kind: 'ref_state',
        ref: waitTargetRef2.ref,
        state: 'hidden',
        expectedAttachmentGeneration: wSnap2.attachmentGeneration,
      },
      timeoutMs: 4_000,
    });
    assert(hidWait.json?.satisfied === true, `ref_state hidden failed: ${hidWait.text}`);
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(wSnap2, detachBtn2),
    });
    const detWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: {
        kind: 'ref_state',
        ref: waitTargetRef2.ref,
        state: 'detached',
        expectedAttachmentGeneration: wSnap2.attachmentGeneration,
      },
      timeoutMs: 4_000,
    });
    assert(detWait.json?.satisfied === true, `ref_state detached failed: ${detWait.text}`);

    // >70 KiB large-text page wait.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${fixture.originA}/m3-large-text.html`,
      waitUntil: 'load',
    });
    const largeTextWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'LARGE_TEXT_SENTINEL_END', present: true },
      timeoutMs: 6_000,
    });
    assert(largeTextWait.json?.satisfied === true, `>70 KiB large-text wait failed: ${largeTextWait.text}`);

    // Dialog opening during non-dialog wait returns { satisfied: false, delta.dialog } promptly.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${fixture.originA}/m3-dialogs.html`,
      waitUntil: 'load',
    });
    const dwSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: activeRedSession })).json;
    const delayedAlertBtn = findRefByName(dwSnap, 'Delayed Alert');
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(dwSnap, delayedAlertBtn),
    });
    const waitInterruptedStart = Date.now();
    const interruptedWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'NEVER_APPEARS_INTERRUPTED', present: true },
      timeoutMs: 6_000,
    });
    const interruptedElapsed = Date.now() - waitInterruptedStart;
    assert(
      interruptedWait.json?.satisfied === false &&
        interruptedWait.json?.delta?.dialog?.dialogGeneration &&
        interruptedElapsed < 4_000,
      `expected wait interrupted promptly by dialog (${interruptedElapsed}ms): ${interruptedWait.text}`,
    );
    await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: activeRedSession,
      dialogGeneration: interruptedWait.json.delta.dialog.dialogGeneration,
      action: 'dismiss',
    });
    step('Check 26: browser_wait (fresh dialog, url, load/network_idle, text true/false/>70KiB, ref_state, timeout, dialog interrupt, concurrent clicks)');

    // Check 27: real-world OOPIF pushState degrades only child frame without blocking root clicks/reads.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${fixture.originA}/m3-oopif.html`,
      waitUntil: 'load',
    });
    const psSnap = await waitForOopifSnapshot(
      mcp,
      redTabId,
      activeRedSession,
      fixture.originA,
      fixture.originB,
    );
    const childPushRef = findRefByName(psSnap, 'Child PushState', { origin: fixture.originB });
    const rootBtnRef = findRefByName(psSnap, 'Root Click Button', { origin: fixture.originA });
    assert(childPushRef && rootBtnRef, `missing pushState/root refs: ${JSON.stringify(psSnap?.refs)}`);
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(psSnap, childPushRef),
    });
    const childAfterPush = await pollForText(
      mcp,
      redTabId,
      activeRedSession,
      'path=/m3-oopif-child-spa-1',
      6_000,
      childPushRef.frameId,
    );
    assert(childAfterPush.includes('push=1'), `expected child push=1 after path pushState: ${childAfterPush}`);
    // Root click & read must succeed immediately after path-changing OOPIF pushState.
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(psSnap, rootBtnRef),
    });
    await pollForText(mcp, redTabId, activeRedSession, 'root-clicks=1 trusted=true');
    step('Check 27: OOPIF path pushState degrades child only without blocking root clicks/reads');

    // Check 28: R1 regressions — email/number/shadow/contenteditable clearFirst, #hash load_state, wait across nav commit, rejected back nav recovery.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${fixture.originA}/m3-actions.html`,
      waitUntil: 'load',
    });
    const exSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: activeRedSession })).json;
    const emailRef = findRefByName(exSnap, 'Email Input');
    const numberRef = findRefByName(exSnap, 'Number Input');
    const shadowClearRef = findRefByName(exSnap, 'Shadow Clear Input');
    const ceRef = findRefByName(exSnap, 'Editable Div');
    const bareCeRef = findRefByName(exSnap, 'Bare Editable');
    const multiCeRef = findRefByName(exSnap, 'Multi Paragraph Editable');
    const prewrapCeRef = findRefByName(exSnap, 'Prewrap Editable');
    const nestedBtnRef = findRefByName(exSnap, 'Save', { role: 'button' });
    const sliderThumbRef = findRefByName(exSnap, 'Slider Thumb');
    const sliderEndRef = findRefByName(exSnap, 'Slider End');
    assert(
      emailRef && numberRef && shadowClearRef && ceRef && bareCeRef && multiCeRef && prewrapCeRef && nestedBtnRef && sliderThumbRef && sliderEndRef,
      `missing extra input / R2 regression refs on /m3-actions.html: ${JSON.stringify(exSnap?.refs)}`,
    );
    await mcp.callToolOk('browser_fill_form', {
      tabId: redTabId,
      session: activeRedSession,
      fields: [
        { target: targetFromRef(exSnap, emailRef), kind: 'text', value: 'new@example.org' },
        { target: targetFromRef(exSnap, numberRef), kind: 'text', value: '42' },
      ],
    });
    await mcp.callToolOk('browser_type', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(exSnap, shadowClearRef),
      text: 'shadow-new',
      clearFirst: true,
    });
    await mcp.callToolOk('browser_type', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(exSnap, ceRef),
      text: 'ce-new',
      clearFirst: true,
    });
    await mcp.callToolOk('browser_type', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(exSnap, bareCeRef),
      text: 'bare-new',
      clearFirst: true,
    });
    await mcp.callToolOk('browser_type', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(exSnap, multiCeRef),
      text: 'multi-new',
      clearFirst: true,
    });
    await pollForText(mcp, redTabId, activeRedSession, 'multi=multi-new');
    await mcp.callToolOk('browser_fill_form', {
      tabId: redTabId,
      session: activeRedSession,
      fields: [
        { target: targetFromRef(exSnap, multiCeRef), kind: 'text', value: 'multi-form-ok' },
      ],
    });
    await pollForText(mcp, redTabId, activeRedSession, 'multi=multi-form-ok');
    await mcp.callToolOk('browser_fill_form', {
      tabId: redTabId,
      session: activeRedSession,
      fields: [
        { target: targetFromRef(exSnap, multiCeRef), kind: 'text', value: 'line1\n\nline2' },
      ],
    });
    await mcp.callToolOk('browser_type', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(exSnap, prewrapCeRef),
      text: 'prewrap-new',
      clearFirst: true,
    });
    const exText = await pollForText(mcp, redTabId, activeRedSession, 'prewrap-json="prewrap-new"');
    assert(exText.includes('email=new@example.org'), `email clearFirst failed: ${exText}`);
    assert(exText.includes('num=42'), `number clearFirst failed: ${exText}`);
    assert(exText.includes('shadow=shadow-new'), `open shadow input clearFirst failed: ${exText}`);
    assert(exText.includes('ce=ce-new'), `contenteditable clearFirst failed: ${exText}`);
    assert(exText.includes('bare=bare-new'), `bare contenteditable clearFirst failed: ${exText}`);
    assert(
      exText.includes('multi-html="<p>line1</p><p><br></p><p>line2</p>"'),
      `browser_fill_form multiline contenteditable innerHTML mismatch: ${exText}`,
    );
    assert(
      exText.includes('multi-lines=["line1","","line2"]'),
      `browser_fill_form multiline contenteditable lines mismatch: ${exText}`,
    );

    // Nested button (<button><span>Save</span></button>) press_key via ref AND coord.
    const nestedClickOut = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(exSnap, nestedBtnRef),
    });
    const nestedPt = nestedClickOut.json?.hitPoint;
    assert(nestedPt && typeof nestedPt.x === 'number' && typeof nestedPt.y === 'number', `missing nested btn hitPoint: ${nestedClickOut.text}`);
    await mcp.callToolOk('browser_press_key', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(exSnap, nestedBtnRef),
      key: 'a',
    });
    await pollForText(mcp, redTabId, activeRedSession, 'nested-key=a');
    await mcp.callToolOk('browser_press_key', {
      tabId: redTabId,
      session: activeRedSession,
      target: {
        type: 'coords',
        x: nestedPt.x,
        y: nestedPt.y,
        expectedDocumentGeneration: exSnap.documentGeneration,
      },
      key: 'b',
    });
    await pollForText(mcp, redTabId, activeRedSession, 'nested-key=b');

    // Moving drag source / slider thumb (moves under pointer to endPoint).
    await mcp.callToolOk('browser_pointer', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'drag',
      target: targetFromRef(exSnap, sliderThumbRef),
      endTarget: targetFromRef(exSnap, sliderEndRef),
      steps: 10,
    });
    const sliderText = await pollForText(mcp, redTabId, activeRedSession, 'slider-dropped=true');
    assert(sliderText.includes('slider-moved=true'), `moving slider thumb did not report move: ${sliderText}`);

    // #hash navigate followed by browser_wait(load_state: "load") succeeds cleanly.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${fixture.originA}/m3-actions.html#sec-scroll`,
      waitUntil: 'load',
    });
    const hashLoadWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'load_state', state: 'load' },
      timeoutMs: 4_000,
    });
    assert(hashLoadWait.json?.satisfied === true, `#hash load_state wait failed: ${hashLoadWait.text}`);

    // browser_wait(text) across a navigation commit + back() -> wait(load_state: "load") bfcache/loader reuse.
    const crossNavWait = mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'LARGE_TEXT_SENTINEL_END', present: true },
      timeoutMs: 8_000,
    });
    await sleep(100);
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${fixture.originA}/m3-large-text.html`,
      waitUntil: 'commit',
    });
    const crossNavRes = await crossNavWait;
    assert(crossNavRes.json?.satisfied === true, `wait(text) across nav commit failed: ${crossNavRes.text}`);

    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'back',
      waitUntil: 'commit',
    });
    const backLoadWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'load_state', state: 'load' },
      timeoutMs: 6_000,
    });
    assert(backLoadWait.json?.satisfied === true, `back() -> wait(load_state: load) failed: ${backLoadWait.text}`);

    // Explicit BFCache persistence check (cacheable /m3-bfcache.html with user activation -> link click -> /m3-large-text.html -> back()).
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${fixture.originA}/m3-bfcache.html`,
      waitUntil: 'load',
    });
    await pollForText(mcp, redTabId, activeRedSession, 'persisted=false');
    const bfSnap = (await mcp.callToolOk('browser_snapshot', { tabId: redTabId, session: activeRedSession })).json;
    const bfNextRef = findRefByName(bfSnap, 'Next Page', { role: 'link' });
    assert(bfNextRef, `missing Next Page link on /m3-bfcache.html: ${JSON.stringify(bfSnap?.refs)}`);
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(bfSnap, bfNextRef),
    });
    const bfUrlWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'url', pattern: '/m3-large-text.html' },
      timeoutMs: 6_000,
    });
    assert(bfUrlWait.json?.satisfied === true, `bfcache Next Page url wait failed: ${bfUrlWait.text}`);
    const bfNextLoad = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'load_state', state: 'load' },
      timeoutMs: 6_000,
    });
    assert(bfNextLoad.json?.satisfied === true, `bfcache Next Page load wait failed: ${bfNextLoad.text}`);
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'back',
      waitUntil: 'commit',
    });
    const bfLoadWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'load_state', state: 'load' },
      timeoutMs: 6_000,
    });
    assert(bfLoadWait.json?.satisfied === true, `bfcache back() -> wait(load_state: load) failed: ${bfLoadWait.text}`);
    assert(
      typeof bfLoadWait.json?.delta?.url === 'string' && bfLoadWait.json.delta.url.includes('/m3-bfcache.html'),
      `bfcache back() landed on wrong URL: ${bfLoadWait.text}`,
    );
    await pollForText(mcp, redTabId, activeRedSession, 'persisted=true');

    // Rejected browser_navigate(back) on a fresh tab with no history must NOT wedge the lane.
    const noHistOpen = await mcp.callToolOk('browser_tab_open', {
      url: `${fixture.originA}/m3-actions.html`,
      active: false,
      claim: true,
    });
    const noHistTabId = noHistOpen.json?.tab?.tabId;
    const noHistSession = noHistOpen.json?.lease?.sessionHandle;
    try {
      const backRes = await mcp.callTool('browser_navigate', {
        tabId: noHistTabId,
        session: noHistSession,
        action: 'back',
      });
      assert(backRes.isError, `expected fresh tab back nav to be rejected, got: ${backRes.text}`);
      const nhSnap = (await mcp.callToolOk('browser_snapshot', { tabId: noHistTabId, session: noHistSession })).json;
      const nhBtn = findRefByName(nhSnap, 'Trusted Click');
      assert(nhBtn, `missing Trusted Click ref after rejected back nav`);
      await mcp.callToolOk('browser_click', {
        tabId: noHistTabId,
        session: noHistSession,
        target: targetFromRef(nhSnap, nhBtn),
      });
      await pollForText(mcp, noHistTabId, noHistSession, 'clicks=1 trusted=true');
    } finally {
      await mcp.callTool('browser_tab_release', {
        tabId: noHistTabId,
        session: noHistSession,
        closeTab: true,
      }).catch(() => {});
    }
    step('Check 28: R1/R2 regressions (email/number/shadow/ce/bare-ce/multi-ce clearFirst, nested btn press_key ref+coord, moving slider drag, #hash load_state, wait across nav commit, back->load bfcache, rejected back nav)');

    // Check 29: R2 fresh-tab lifecycle & iframe-alert regressions.
    // 29a. Fresh tab -> wait for server load beacon BEFORE first attach (proving dt=0 replay deterministically).
    const loadBeaconId = `r4-load-${crypto.randomBytes(4).toString('hex')}`;
    const freshLoadOpen = await mcp.callToolOk('browser_tab_open', {
      url: `${fixture.originA}/m3-large-text.html?loadBeacon=${encodeURIComponent(loadBeaconId)}`,
      active: false,
      claim: true,
    });
    const freshLoadTabId = freshLoadOpen.json?.tab?.tabId;
    const freshLoadSession = freshLoadOpen.json?.lease?.sessionHandle;
    try {
      await fixture.waitForLoadBeacon(loadBeaconId, 5_000);
      const firstLoadWait = await mcp.callToolOk('browser_wait', {
        tabId: freshLoadTabId,
        session: freshLoadSession,
        condition: { kind: 'load_state', state: 'load' },
        timeoutMs: 6_000,
      });
      assert(
        firstLoadWait.json?.satisfied === true,
        `fresh tab first browser_wait(load_state: load) failed: ${firstLoadWait.text}`,
      );
    } finally {
      await mcp.callTool('browser_tab_release', {
        tabId: freshLoadTabId,
        session: freshLoadSession,
        closeTab: true,
      }).catch(() => {});
    }

    // 29b. Fresh tab -> browser_snapshot -> direct OOPIF click (read-first attach preserves OOPIF refs).
    const readFirstOpen = await mcp.callToolOk('browser_tab_open', {
      url: `${fixture.originA}/m3-oopif.html`,
      active: false,
      claim: true,
    });
    const readFirstTabId = readFirstOpen.json?.tab?.tabId;
    const readFirstSession = readFirstOpen.json?.lease?.sessionHandle;
    try {
      const rfSnap = await waitForOopifSnapshot(
        mcp,
        readFirstTabId,
        readFirstSession,
        fixture.originA,
        fixture.originB,
      );
      // Allow Chromium's Viz compositor to commit the background OOPIF hit-test surface.
      await sleep(800);
      const rfChildBtn = findRefByName(rfSnap, 'Child Action Button', { origin: fixture.originB });
      assert(rfChildBtn?.frameId, `read-first OOPIF snapshot missing Child Action Button ref`);
      const rfClick = await mcp.callToolOk('browser_click', {
        tabId: readFirstTabId,
        session: readFirstSession,
        target: targetFromRef(rfSnap, rfChildBtn),
      });
      try {
        await pollForText(mcp, readFirstTabId, readFirstSession, 'child-clicks=1 trusted=true', 8_000, rfChildBtn.frameId);
      } catch (err) {
        throw new Error(
          `${err instanceof Error ? err.message : String(err)} (hitPoint=${JSON.stringify(rfClick.json?.hitPoint)})`,
        );
      }
    } finally {
      await mcp.callTool('browser_tab_release', {
        tabId: readFirstTabId,
        session: readFirstSession,
        closeTab: true,
      }).catch(() => {});
    }

    // 29c. Already-snapshotted tab navigates to on-load iframe alert page: must NOT falsely reject with PROTECTED_ORIGIN, and first action fails fast with dialog_active.
    const iframeAlertOpen = await mcp.callToolOk('browser_tab_open', {
      url: `${fixture.originA}/m3-actions.html`,
      active: false,
      claim: true,
    });
    const iaTabId = iframeAlertOpen.json?.tab?.tabId;
    const iaSession = iframeAlertOpen.json?.lease?.sessionHandle;
    try {
      // Populate targetResolver on the same tab before navigating to /m3-iframe-alert.html.
      await mcp.callToolOk('browser_snapshot', { tabId: iaTabId, session: iaSession });
      await mcp.callToolOk('browser_navigate', {
        tabId: iaTabId,
        session: iaSession,
        action: 'goto',
        url: `${fixture.originA}/m3-iframe-alert.html`,
        waitUntil: 'load',
      });
      const iaWait = await mcp.callToolOk('browser_wait', {
        tabId: iaTabId,
        session: iaSession,
        condition: { kind: 'dialog', active: true },
        timeoutMs: 8_000,
      });
      const iaGen = iaWait.json?.delta?.dialog?.dialogGeneration;
      assert(iaWait.json?.satisfied === true && iaGen, `on-load iframe alert not observed: ${iaWait.text}`);
      const iaActionRes = await mcp.callTool('browser_click', {
        tabId: iaTabId,
        session: iaSession,
        target: { type: 'coords', x: 10, y: 10, expectedDocumentGeneration: iaWait.json.delta.documentGeneration },
      }, 5_000);
      assert(
        iaActionRes.isError &&
          iaActionRes.json?.details?.reason === 'dialog_active' &&
          iaActionRes.json?.details?.dialogGeneration === iaGen,
        `expected first action on iframe-alert tab to fail fast with dialog_active (not PROTECTED_ORIGIN): ${iaActionRes.text}`,
      );
      await mcp.callToolOk('browser_dialog', {
        tabId: iaTabId,
        session: iaSession,
        dialogGeneration: iaGen,
        action: 'dismiss',
      });
    } finally {
      await mcp.callTool('browser_tab_release', {
        tabId: iaTabId,
        session: iaSession,
        closeTab: true,
      }).catch(() => {});
    }
    step('Check 29: R2 fresh-tab lifecycle & iframe-alert regressions (first load_state wait, read-first OOPIF click, on-load iframe alert dialog_active)');

    // -----------------------------------------------------------------------
    // Milestone 4 Live UI / Policy / Telemetry / Handoff Helpers (zero-port pipe)
    // -----------------------------------------------------------------------
    const waitForUiStatus = async (sid, expectedSubstring, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const text = await cdpPipe.evaluate(
          sid,
          `Array.from(document.querySelectorAll('[role="status"]')).map((el) => el.textContent || '').join(' | ')`,
          false,
        );
        if (typeof text === 'string' && text.includes(expectedSubstring)) {
          return text;
        }
        await sleep(100);
      }
      throw new Error(`Timed out waiting for UI status ${JSON.stringify(expectedSubstring)}`);
    };

    const updateSettingsViaSidePanel = async (patch) => {
      const spSid = await cdpPipe.openSidePanelSession(extensionId);
      try {
        await cdpPipe.clickButtonByText(spSid, 'Settings');
        await sleep(150);
        if ('autonomyMode' in patch) {
          await cdpPipe.setFieldByLabel(spSid, 'Autonomy Mode', patch.autonomyMode);
        }
        if ('allow' in patch) {
          await cdpPipe.setFieldByLabel(spSid, 'Domain Allow List', patch.allow.join('\n'));
        }
        if ('block' in patch) {
          await cdpPipe.setFieldByLabel(spSid, 'Domain Block List', patch.block.join('\n'));
        }
        if ('uploadAllowedRoots' in patch) {
          await cdpPipe.setFieldByLabel(
            spSid,
            'Upload Allowed Roots',
            patch.uploadAllowedRoots.join('\n'),
          );
        }
        if ('captureResponseBodies' in patch) {
          await cdpPipe.setFieldByLabel(
            spSid,
            'Capture Response Bodies',
            Boolean(patch.captureResponseBodies),
          );
        }
        if ('showTakeoverHud' in patch) {
          await cdpPipe.setFieldByLabel(
            spSid,
            'Show Takeover HUD',
            Boolean(patch.showTakeoverHud),
          );
        }
        await cdpPipe.clickButtonByText(spSid, 'Save Settings');
        await waitForUiStatus(spSid, 'Settings saved.');
        // Return to Queues & Tabs tab so approval/handoff queues stay visible.
        await cdpPipe.clickButtonByText(spSid, 'Queues & Tabs');
      } finally {
        await cdpPipe.detach(spSid);
      }
    };

    const decideApprovalViaSidePanel = async (commandName, actionLabel = 'Approve', timeoutMs = 10_000) => {
      const spSid = await cdpPipe.openSidePanelSession(extensionId);
      try {
        await cdpPipe.clickButtonByText(spSid, 'Queues & Tabs');
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const pt = await cdpPipe.evaluate(
            spSid,
            `(() => {
              const cards = Array.from(document.querySelectorAll('article'));
              const card = cards.find((el) => {
                const strong = el.querySelector('strong');
                return strong && (strong.textContent || '').trim() === ${JSON.stringify(commandName)};
              });
              if (!card) return null;
              const btn = Array.from(card.querySelectorAll('button')).find(
                (b) => !b.disabled && (b.textContent || '').trim() === ${JSON.stringify(actionLabel)},
              );
              if (!btn) return null;
              btn.scrollIntoView({ block: 'center', behavior: 'instant' });
              const r = btn.getBoundingClientRect();
              return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
            })()`,
            false,
          );
          if (pt) {
            await cdpPipe.clickPoint(spSid, pt.x, pt.y);
            const expectedMsg =
              actionLabel === 'Approve' ? 'Approval granted.' : 'Approval rejected.';
            await waitForUiStatus(spSid, expectedMsg);
            return;
          }
          await sleep(150);
        }
        throw new Error(`Timed out waiting for Side Panel ${actionLabel} button for ${commandName}`);
      } finally {
        await cdpPipe.detach(spSid);
      }
    };

    const resolveHandoffViaSidePanel = async (actionLabel = 'Done', timeoutMs = 10_000) => {
      const spSid = await cdpPipe.openSidePanelSession(extensionId);
      try {
        await cdpPipe.clickButtonByText(spSid, 'Queues & Tabs');
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const pt = await cdpPipe.evaluate(
            spSid,
            `(() => {
              const sections = Array.from(document.querySelectorAll('section'));
              const handoffSec = sections.find((s) => (s.querySelector('h2')?.textContent || '').includes('Human Requests'));
              if (!handoffSec) return null;
              const btn = Array.from(handoffSec.querySelectorAll('button')).find(
                (b) => !b.disabled && (b.textContent || '').trim() === ${JSON.stringify(actionLabel)},
              );
              if (!btn) return null;
              btn.scrollIntoView({ block: 'center', behavior: 'instant' });
              const r = btn.getBoundingClientRect();
              return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
            })()`,
            false,
          );
          if (pt) {
            await cdpPipe.clickPoint(spSid, pt.x, pt.y);
            await sleep(250);
            return;
          }
          await sleep(150);
        }
        throw new Error(`Timed out waiting for Side Panel handoff ${actionLabel} button`);
      } finally {
        await cdpPipe.detach(spSid);
      }
    };

    // Confirm showTakeoverHud defaults to true across Checks 1–29 via real Side Panel UI.
    {
      const spSid = await cdpPipe.openSidePanelSession(extensionId);
      try {
        await cdpPipe.clickButtonByText(spSid, 'Settings');
        const hudChecked = await cdpPipe.evaluate(
          spSid,
          `(() => {
            const lbl = Array.from(document.querySelectorAll('label')).find((el) => (el.textContent || '').includes('Show Takeover HUD'));
            return Boolean(lbl?.querySelector('input[type="checkbox"]')?.checked);
          })()`,
          false,
        );
        assert(hudChecked === true, 'Expected showTakeoverHud to be enabled (true) for Checks 1–29');
        await cdpPipe.clickButtonByText(spSid, 'Queues & Tabs');
      } finally {
        await cdpPipe.detach(spSid);
      }
    }

    // -----------------------------------------------------------------------
    // Check 30: browser_console (lazy enable, secret redaction, UntrustedPageContent,
    // sinceSeq continuity across forced real SW restart)
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-console`,
      waitUntil: 'load',
    });
    let conOut1 = await mcp.callToolOk('browser_console', {
      tabId: redTabId,
      session: activeRedSession,
      limit: 50,
    });
    let conEntries1 = Array.isArray(conOut1.json?.entries) ? conOut1.json.entries : [];
    const conInitDeadline = Date.now() + 5_000;
    while (conEntries1.length < 3 && Date.now() < conInitDeadline) {
      await sleep(150);
      conOut1 = await mcp.callToolOk('browser_console', {
        tabId: redTabId,
        session: activeRedSession,
        limit: 50,
      });
      conEntries1 = Array.isArray(conOut1.json?.entries) ? conOut1.json.entries : [];
    }
    assert(
      conEntries1.length >= 3,
      `Check 30: expected browser_console to lazily enable and return >=3 entries, got: ${conOut1.text}`,
    );
    const conJoined1 = conEntries1.map((e) => e?.text?.content || '').join('\n');
    assert(
      conJoined1.includes('BOOT_TOKEN'),
      `Check 30: missing BOOT_TOKEN in console entries: ${conJoined1}`,
    );
    assert(
      !conJoined1.includes('my-super-secret-jwt-token-12345') &&
        !conJoined1.includes('sk_live_abcdefghijklmno'),
      `Check 30: browser_console leaked unredacted secret: ${conJoined1}`,
    );
    assert(
      conJoined1.includes('[REDACTED]'),
      `Check 30: expected [REDACTED] marker in console output: ${conJoined1}`,
    );
    for (const entry of conEntries1) {
      assert(
        typeof entry?.text?.origin === 'string' &&
          entry.text.origin.length > 0 &&
          typeof entry?.text?.boundary === 'string' &&
          entry.text.boundary.length > 0,
        `Check 30: console entry missing UntrustedPageContent origin/boundary: ${JSON.stringify(entry)}`,
      );
    }
    // Verify zero-skip nextSeq pagination with limit: 2.
    const pageStartSinceSeq = (BigInt(conEntries1[0].seq) - 1n).toString(10);
    const conPage1 = await mcp.callToolOk('browser_console', {
      tabId: redTabId,
      session: activeRedSession,
      sinceSeq: pageStartSinceSeq,
      limit: 2,
    });
    const conPage1Entries = Array.isArray(conPage1.json?.entries) ? conPage1.json.entries : [];
    assert(
      conPage1Entries.length === 2 &&
        conPage1.json?.truncated === true &&
        conPage1.json?.nextSeq === conPage1Entries[1].seq &&
        conPage1Entries[0].seq === conEntries1[0].seq &&
        conPage1Entries[1].seq === conEntries1[1].seq,
      `Check 30: console pagination page 1 mismatch (expected seqs ${conEntries1[0].seq}, ${conEntries1[1].seq} with truncated=true and nextSeq=${conEntries1[1].seq}), got: ${conPage1.text}`,
    );
    const conPage2 = await mcp.callToolOk('browser_console', {
      tabId: redTabId,
      session: activeRedSession,
      sinceSeq: conPage1.json.nextSeq,
      limit: 2,
    });
    const conPage2Entries = Array.isArray(conPage2.json?.entries) ? conPage2.json.entries : [];
    assert(
      conPage2Entries.length >= 1 && conPage2Entries[0].seq === conEntries1[2].seq,
      `Check 30: console zero-skip nextSeq pagination failed (page1.nextSeq=${conPage1.json.nextSeq}, expected first page2 seq=${conEntries1[2].seq}), got: ${conPage2.text}`,
    );

    const lastSeqBeforeRestart = conEntries1[conEntries1.length - 1].seq;
    assert(
      typeof lastSeqBeforeRestart === 'string' && /^\d+$/.test(lastSeqBeforeRestart),
      `Check 30: invalid console seq before SW restart: ${String(lastSeqBeforeRestart)}`,
    );

    const conSwRestart = await cdpPipe.forceSwRestart(extensionId, mcp, opts.reconnectTimeoutMs);
    assert(
      conSwRestart.beforeInstanceId !== conSwRestart.afterInstanceId,
      'Check 30: SW restart did not change instanceId',
    );
    const conSnapAfter = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const logAfterBtn = findRefByName(conSnapAfter, 'Log After Restart');
    assert(logAfterBtn, 'Check 30: missing Log After Restart button after SW restart');
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(conSnapAfter, logAfterBtn),
    });
    await pollForText(mcp, redTabId, activeRedSession, 'logged-after-restart');

    let conOut2 = null;
    const conDeadline = Date.now() + 8_000;
    while (Date.now() < conDeadline) {
      conOut2 = await mcp.callToolOk('browser_console', {
        tabId: redTabId,
        session: activeRedSession,
        sinceSeq: lastSeqBeforeRestart,
        limit: 50,
      });
      const text2 = (conOut2.json?.entries || []).map((e) => e?.text?.content || '').join('\n');
      if (text2.includes('AFTER_SW_RESTART_MARKER')) break;
      await sleep(200);
    }
    const conEntries2 = Array.isArray(conOut2?.json?.entries) ? conOut2.json.entries : [];
    const markerEntry = conEntries2.find((e) =>
      (e?.text?.content || '').includes('AFTER_SW_RESTART_MARKER'),
    );
    assert(
      markerEntry &&
        BigInt(markerEntry.seq) > BigInt(lastSeqBeforeRestart) &&
        BigInt(markerEntry.seq) >= 101n,
      `Check 30: expected AFTER_SW_RESTART_MARKER with seq > ${lastSeqBeforeRestart} and >= 101 after SW restart (${conSwRestart.beforeInstanceId} -> ${conSwRestart.afterInstanceId}), got: ${conOut2?.text}`,
    );
    step(
      `Check 30: browser_console (lazy enable, redaction, UntrustedPageContent, zero-skip nextSeq pagination, sinceSeq continuity ${lastSeqBeforeRestart}->${markerEntry.seq} >= 101 across SW restart)`,
    );

    // -----------------------------------------------------------------------
    // Check 31: browser_network (lazy capture, metadata redaction, bodiesEnabled
    // default false -> toggled ON via Side Panel UI -> returns redacted bodies)
    // -----------------------------------------------------------------------
    // Prime lazy Network capture (CDP Network.enable does not replay prior requests).
    const netPrime = await mcp.callToolOk('browser_network', {
      tabId: redTabId,
      session: activeRedSession,
      includeBodies: true,
    });
    assert(
      netPrime.json?.bodiesEnabled === false,
      `Check 31: expected default bodiesEnabled=false on lazy enable, got: ${netPrime.text}`,
    );
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-network`,
      waitUntil: 'load',
    });
    await pollForText(mcp, redTabId, activeRedSession, 'fetched-initial');
    let netOut1 = null;
    let apiEntry1 = null;
    const net1Deadline = Date.now() + 6_000;
    while (Date.now() < net1Deadline) {
      netOut1 = await mcp.callToolOk('browser_network', {
        tabId: redTabId,
        session: activeRedSession,
        urlPattern: '/m4-api/data',
        includeBodies: true,
      });
      const list = Array.isArray(netOut1.json?.entries) ? netOut1.json.entries : [];
      if (list.length > 0) {
        apiEntry1 = list[list.length - 1];
        break;
      }
      await sleep(150);
    }
    assert(
      netOut1?.json?.bodiesEnabled === false,
      `Check 31: expected default bodiesEnabled=false, got: ${netOut1?.text}`,
    );
    assert(
      apiEntry1,
      `Check 31: expected browser_network to capture /m4-api/data request after lazy enable, got: ${netOut1?.text}`,
    );
    assert(
      !apiEntry1.url.includes('top-secret-query-999') && apiEntry1.url.includes('[REDACTED]'),
      `Check 31: network URL query secret was not redacted: ${JSON.stringify(apiEntry1)}`,
    );
    assert(
      apiEntry1.responseBody === null || apiEntry1.responseBody === undefined,
      `Check 31: responseBody must be null while bodiesEnabled=false: ${JSON.stringify(apiEntry1)}`,
    );

    await updateSettingsViaSidePanel({ captureResponseBodies: true });
    const netSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const refetchBtn = findRefByName(netSnap, 'Refetch API');
    assert(refetchBtn, 'Check 31: missing Refetch API button');
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(netSnap, refetchBtn),
    });
    await pollForText(mcp, redTabId, activeRedSession, 'fetched-bodies_on');

    let netOut2 = null;
    let bodyEntry = null;
    const netDeadline = Date.now() + 8_000;
    while (Date.now() < netDeadline) {
      netOut2 = await mcp.callToolOk('browser_network', {
        tabId: redTabId,
        session: activeRedSession,
        urlPattern: 'keep=bodies_on',
        includeBodies: true,
      });
      bodyEntry = (netOut2.json?.entries || []).find(
        (e) =>
          typeof e?.responseBody?.content === 'string' &&
          e.responseBody.content.includes('NET_BODY_MARKER_42'),
      );
      if (bodyEntry) break;
      await sleep(200);
    }
    assert(
      netOut2?.json?.bodiesEnabled === true && bodyEntry,
      `Check 31: expected bodiesEnabled=true with NET_BODY_MARKER_42 body after Side Panel toggle, got: ${netOut2?.text}`,
    );
    assert(
      !bodyEntry.responseBody.content.includes('json-secret-value-777'),
      `Check 31: responseBody leaked unredacted secret: ${bodyEntry.responseBody.content}`,
    );
    await updateSettingsViaSidePanel({ captureResponseBodies: false });
    step('Check 31: browser_network (lazy capture, metadata redaction, bodiesEnabled false -> ON via Side Panel UI)');

    // -----------------------------------------------------------------------
    // Check 32: browser_eval (confirm_sensitive APPROVAL_PENDING exact 3 keys,
    // genuine UI approve, root/same-origin/OOPIF incl. after SW restart,
    // infinite sync loop terminates cleanly via CDP timeout)
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-eval`,
      waitUntil: 'load',
    });
    const evalSnap = await waitForOopifSnapshot(
      mcp,
      redTabId,
      activeRedSession,
      colorServer.origin,
      colorServer.churnChildOrigin,
    );
    const sameFrameRef = findRefByName(evalSnap, 'Same Frame Btn', { origin: colorServer.origin });
    const oopifFrameRef = findRefByName(evalSnap, 'OOPIF Frame Btn', {
      origin: colorServer.churnChildOrigin,
    });
    assert(sameFrameRef?.frameId, `Check 32: missing same-origin iframe ref: ${JSON.stringify(evalSnap?.refs)}`);
    assert(oopifFrameRef?.frameId, `Check 32: missing OOPIF ref: ${JSON.stringify(evalSnap?.refs)}`);

    const evalWithApproval = async (args, label) => {
      const first = await mcp.callTool('browser_eval', args);
      const details = assertApprovalPendingExact3Keys(first, label);
      await decideApprovalViaSidePanel('browser_eval', 'Approve');
      return mcp.callToolOk('browser_eval', {
        ...args,
        approvalContinuation: {
          approvalId: details.approvalId,
          operationId: details.operationId,
        },
      });
    };

    const rootEval = await evalWithApproval(
      {
        tabId: redTabId,
        session: activeRedSession,
        expression: `document.getElementById('root-eval-marker')?.textContent || 'missing'`,
      },
      'Check 32 root eval',
    );
    assert(
      (rootEval.json?.result?.content || '').includes('EVAL_ROOT_OK'),
      `Check 32: root eval unexpected result: ${rootEval.text}`,
    );

    const sameEval = await evalWithApproval(
      {
        tabId: redTabId,
        session: activeRedSession,
        frameId: sameFrameRef.frameId,
        expression: `document.getElementById('same-eval-marker')?.textContent || 'missing'`,
      },
      'Check 32 same-origin iframe eval',
    );
    assert(
      (sameEval.json?.result?.content || '').includes('EVAL_SAME_ORIGIN_OK'),
      `Check 32: same-origin iframe eval unexpected result: ${sameEval.text}`,
    );

    const oopifEval = await evalWithApproval(
      {
        tabId: redTabId,
        session: activeRedSession,
        frameId: oopifFrameRef.frameId,
        expression: `document.getElementById('oopif-eval-marker')?.textContent || 'missing'`,
      },
      'Check 32 OOPIF eval',
    );
    assert(
      (oopifEval.json?.result?.content || '').includes('EVAL_OOPIF_OK'),
      `Check 32: OOPIF eval unexpected result: ${oopifEval.text}`,
    );

    const evalRestart = await cdpPipe.forceSwRestart(extensionId, mcp, opts.reconnectTimeoutMs);
    const evalSnapPost = await waitForOopifSnapshot(
      mcp,
      redTabId,
      activeRedSession,
      colorServer.origin,
      colorServer.churnChildOrigin,
    );
    const oopifFrameRefPost = findRefByName(evalSnapPost, 'OOPIF Frame Btn', {
      origin: colorServer.churnChildOrigin,
    });
    assert(oopifFrameRefPost?.frameId, 'Check 32: missing OOPIF ref after SW restart');
    const oopifEvalPost = await evalWithApproval(
      {
        tabId: redTabId,
        session: activeRedSession,
        frameId: oopifFrameRefPost.frameId,
        expression: `document.getElementById('oopif-eval-marker')?.textContent || 'missing'`,
      },
      'Check 32 OOPIF eval post-SW-restart',
    );
    assert(
      (oopifEvalPost.json?.result?.content || '').includes('EVAL_OOPIF_OK'),
      `Check 32: OOPIF eval post-SW-restart unexpected result: ${oopifEvalPost.text}`,
    );

    // Infinite synchronous loop terminated cleanly via protocol/CDP timeout (no driver-side timeout fallback).
    const loopFirst = await mcp.callTool('browser_eval', {
      tabId: redTabId,
      session: activeRedSession,
      expression: `(function(){ while (true) {} })()`,
    });
    const loopDetails = assertApprovalPendingExact3Keys(loopFirst, 'Check 32 infinite loop eval');
    await decideApprovalViaSidePanel('browser_eval', 'Approve');
    const loopOut = await mcp.callTool(
      'browser_eval',
      {
        tabId: redTabId,
        session: activeRedSession,
        expression: `(function(){ while (true) {} })()`,
        approvalContinuation: {
          approvalId: loopDetails.approvalId,
          operationId: loopDetails.operationId,
        },
      },
      Math.max(40_000, opts.timeoutMs + 5_000),
    );
    assert(
      loopOut.isError === true &&
        loopOut.json?.code === 'TIMEOUT' &&
        loopOut.json?.outcome === 'unknown',
      `Check 32: expected infinite loop eval to return protocol TIMEOUT with outcome "unknown", got: ${loopOut.text}`,
    );
    const healthyEval = await evalWithApproval(
      {
        tabId: redTabId,
        session: activeRedSession,
        expression: `String(21 * 2)`,
      },
      'Check 32 post-timeout healthy eval',
    );
    assert(
      (healthyEval.json?.result?.content || '').includes('42'),
      `Check 32: subsequent eval after infinite loop unhealthy: ${healthyEval.text}`,
    );
    step(
      `Check 32: browser_eval (APPROVAL_PENDING exact 3 keys, UI approve, root/same-origin/OOPIF incl. SW restart ${evalRestart.beforeInstanceId}->${evalRestart.afterInstanceId}, infinite loop CDP timeout)`,
    );

    // -----------------------------------------------------------------------
    // Check 33: browser_upload_files (empty roots fails closed, Side Panel config,
    // ProfileUpdated restores across native-host restart before READY, 2s delay +
    // release-without-close submit delivers exact bytes & original File.name)
    // -----------------------------------------------------------------------
    const uploadFileName = 'agy-e2e-upload.txt';
    const uploadBytes = Buffer.from('AGY_M4_UPLOAD_EXACT_BYTES_0123456789_héllo\n', 'utf8');
    const uploadFilePath = path.join(uploadTempRoot, uploadFileName);
    fs.writeFileSync(uploadFilePath, uploadBytes);

    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-upload`,
      waitUntil: 'load',
    });
    const upSnap1 = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const upInput1 = findRefByName(upSnap1, 'Upload File');
    assert(upInput1, `Check 33: missing Upload File input ref: ${JSON.stringify(upSnap1?.refs)}`);

    await mcp.callToolExpectError(
      'browser_upload_files',
      {
        tabId: redTabId,
        session: activeRedSession,
        target: targetFromRef(upSnap1, upInput1),
        paths: [uploadFilePath],
      },
      'FILE_ACCESS_DENIED',
    );

    await updateSettingsViaSidePanel({ uploadAllowedRoots: [uploadTempRoot] });

    // Kill native host & confirm ProfileUpdated restores uploadAllowedRoots before READY.
    const upHostBefore = await pollForProfiles(
      agyBinary,
      runtimeDir,
      (p) =>
        p.profileId === initialProfile.profileId &&
        p.browserSessionId === initialProfile.browserSessionId,
      opts.timeoutMs,
      'Check 33 pre-kill host',
    );
    const upPrevPid = upHostBefore.pid;
    const upPrevGen = BigInt(upHostBefore.hostGeneration);
    killPidForce(upPrevPid);
    const upHostAfter = await pollForProfiles(
      agyBinary,
      runtimeDir,
      (p) =>
        p.profileId === initialProfile.profileId &&
        p.browserSessionId === initialProfile.browserSessionId &&
        p.pid !== upPrevPid &&
        BigInt(p.hostGeneration) > upPrevGen,
      opts.reconnectTimeoutMs,
      'Check 33 post-kill host',
    );

    colorServer.clearUploadedFiles();
    const upCall1 = await mcp.callTool('browser_upload_files', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(upSnap1, upInput1),
      paths: [uploadFilePath],
      dispatchEvents: true,
    });
    const upDetails1 = assertApprovalPendingExact3Keys(upCall1, 'Check 33 upload 1');
    await decideApprovalViaSidePanel('browser_upload_files', 'Approve');
    await mcp.callToolOk('browser_upload_files', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(upSnap1, upInput1),
      paths: [uploadFilePath],
      dispatchEvents: true,
      approvalContinuation: {
        approvalId: upDetails1.approvalId,
        operationId: upDetails1.operationId,
      },
    });
    await sleep(2_000);
    const upSubmit1 = findRefByName(upSnap1, 'Submit Upload');
    assert(upSubmit1, 'Check 33: missing Submit Upload button');
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(upSnap1, upSubmit1),
    });
    const upWait1 = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: `UPLOAD_OK filename=${uploadFileName}`, present: true },
      timeoutMs: 10_000,
    });
    assert(upWait1.json?.satisfied === true, `Check 33: delayed submit did not complete: ${upWait1.text}`);
    const received1 = colorServer.getUploadedFiles();
    assert(
      received1.length === 1 &&
        received1[0].filename === uploadFileName &&
        Buffer.from(received1[0].bytesBase64, 'base64').equals(uploadBytes),
      `Check 33: delayed submit mismatch: ${JSON.stringify(received1)}`,
    );

    // Release without closing the tab, re-claim, then submit.
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-upload`,
      waitUntil: 'load',
    });
    const upSnap2 = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const upInput2 = findRefByName(upSnap2, 'Upload File');
    colorServer.clearUploadedFiles();
    const upCall2 = await mcp.callTool('browser_upload_files', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(upSnap2, upInput2),
      paths: [uploadFilePath],
      dispatchEvents: true,
    });
    const upDetails2 = assertApprovalPendingExact3Keys(upCall2, 'Check 33 upload 2');
    await decideApprovalViaSidePanel('browser_upload_files', 'Approve');
    await mcp.callToolOk('browser_upload_files', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(upSnap2, upInput2),
      paths: [uploadFilePath],
      dispatchEvents: true,
      approvalContinuation: {
        approvalId: upDetails2.approvalId,
        operationId: upDetails2.operationId,
      },
    });
    await mcp.callToolOk('browser_tab_release', {
      tabId: redTabId,
      session: activeRedSession,
      closeTab: false,
    });
    const reclaimAfterUp = await mcp.callToolOk('browser_tab_claim', {
      tabId: redTabId,
      reason: 'Check 33 post-release submit',
    });
    activeRedSession = reclaimAfterUp.json?.lease?.sessionHandle;
    assert(activeRedSession, 'Check 33: failed to re-claim tab after release');
    const upSnap2Post = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const upSubmit2 = findRefByName(upSnap2Post, 'Submit Upload');
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(upSnap2Post, upSubmit2),
    });
    const upWait2 = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: `UPLOAD_OK filename=${uploadFileName}`, present: true },
      timeoutMs: 10_000,
    });
    assert(upWait2.json?.satisfied === true, `Check 33: post-release submit did not complete: ${upWait2.text}`);
    const received2 = colorServer.getUploadedFiles();
    assert(
      received2.length === 1 &&
        received2[0].filename === uploadFileName &&
        Buffer.from(received2[0].bytesBase64, 'base64').equals(uploadBytes),
      `Check 33: post-release submit mismatch: ${JSON.stringify(received2)}`,
    );
    await updateSettingsViaSidePanel({ uploadAllowedRoots: [] });
    step(
      `Check 33: browser_upload_files (empty root denied, unconditional APPROVAL_PENDING for both uploads, ProfileUpdated restored across host restart ${upPrevGen}->${upHostAfter.hostGeneration}, 2s delay + release-without-close exact bytes & File.name)`,
    );

    // -----------------------------------------------------------------------
    // Check 34: browser_downloads + browser_wait(download)
    // (basename-only, concurrent identical-URL honest confidence, never 'exact')
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-download`,
      waitUntil: 'load',
    });
    const dlSnap1 = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const dlSingleRef = findRefByName(dlSnap1, 'Download Single Report');
    assert(dlSingleRef, 'Check 34: missing Download Single Report link');
    const dlSinceMs = Date.now() - 1_000;
    const dlWaitPromise = mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'download', state: 'complete', filenameContains: 'e2e-report' },
      timeoutMs: 10_000,
    });
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(dlSnap1, dlSingleRef),
    });
    const dlWaitRes = await dlWaitPromise;
    assert(dlWaitRes.json?.satisfied === true, `Check 34: download wait failed: ${dlWaitRes.text}`);

    const dlList1 = await mcp.callToolOk('browser_downloads', {
      tabId: redTabId,
      session: activeRedSession,
      sinceMs: dlSinceMs,
    });
    const singleEntry = (dlList1.json?.downloads || []).find((d) =>
      (d?.filename?.content || '').includes('e2e-report'),
    );
    assert(singleEntry, `Check 34: missing e2e-report download entry: ${dlList1.text}`);
    assert(
      !singleEntry.filename.content.includes('/') && !singleEntry.filename.content.includes('\\'),
      `Check 34: download filename leaked directory path: ${singleEntry.filename.content}`,
    );
    assert(
      singleEntry.attributionConfidence !== 'exact',
      `Check 34: heuristic download attribution must never claim 'exact': ${JSON.stringify(singleEntry)}`,
    );

    // Concurrent identical-URL no-referrer downloads from two tabs.
    const dlTab2Open = await mcp.callToolOk('browser_tab_open', {
      url: `${colorServer.origin}/m4-download`,
      active: false,
      claim: true,
    });
    const dlTab2Id = dlTab2Open.json?.tab?.tabId;
    const dlTab2Session = dlTab2Open.json?.lease?.sessionHandle;
    try {
      const dlSnap2 = (await mcp.callToolOk('browser_snapshot', {
        tabId: dlTab2Id,
        session: dlTab2Session,
      })).json;
      const dlIdRef1 = findRefByName(dlSnap1, 'Download Identical');
      const dlIdRef2 = findRefByName(dlSnap2, 'Download Identical');
      const concSince = Date.now() - 500;
      await Promise.all([
        mcp.callToolOk('browser_click', {
          tabId: redTabId,
          session: activeRedSession,
          target: targetFromRef(dlSnap1, dlIdRef1),
        }),
        mcp.callToolOk('browser_click', {
          tabId: dlTab2Id,
          session: dlTab2Session,
          target: targetFromRef(dlSnap2, dlIdRef2),
        }),
      ]);
      await sleep(1_500);
      const concList = await mcp.callToolOk('browser_downloads', {
        sinceMs: concSince,
        limit: 20,
      });
      const identicalEntries = (concList.json?.downloads || []).filter((d) =>
        (d?.url || '').includes('/m4-download-identical'),
      );
      assert(
        identicalEntries.length >= 2,
        `Check 34: expected >=2 concurrent identical downloads, got: ${concList.text}`,
      );
      for (const entry of identicalEntries) {
        assert(
          !entry.filename.content.includes('/') && !entry.filename.content.includes('\\'),
          `Check 34: concurrent download leaked full path: ${entry.filename.content}`,
        );
        assert(
          entry.attributionConfidence === 'ambiguous' ||
            entry.attributionConfidence === 'high' ||
            entry.attributionConfidence === 'profile_wide',
          `Check 34: dishonest attributionConfidence: ${JSON.stringify(entry)}`,
        );
      }
      assert(
        identicalEntries.some((e) => e.attributionConfidence === 'ambiguous'),
        `Check 34: expected at least one concurrent identical download marked 'ambiguous': ${JSON.stringify(identicalEntries)}`,
      );
    } finally {
      await mcp.callTool('browser_tab_release', {
        tabId: dlTab2Id,
        session: dlTab2Session,
        closeTab: true,
      }).catch(() => {});
    }
    step('Check 34: browser_downloads + browser_wait(download) (basename-only, concurrent identical-URL honest confidence)');

    // -----------------------------------------------------------------------
    // Check 35: domainRules (block overrides allow across nav/redirect/iframe/screenshot;
    // allowlist-absent iframe excluded from snapshot/actions but visible in screenshot)
    // -----------------------------------------------------------------------
    await updateSettingsViaSidePanel({
      allow: [colorServer.origin, colorServer.churnChildOrigin],
      block: [colorServer.churnChildOrigin],
    });
    await mcp.callToolExpectError(
      'browser_navigate',
      {
        tabId: redTabId,
        session: activeRedSession,
        action: 'goto',
        url: `${colorServer.churnChildOrigin}/m4-policy-frame`,
      },
      'ACTION_DENIED_BY_POLICY',
    );
    const redirPolicyOut = await mcp.callTool('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-redirect-to-blocked`,
      waitUntil: 'load',
    });
    assert(
      redirPolicyOut.isError === true &&
        redirPolicyOut.json?.code === 'ACTION_DENIED_BY_POLICY' &&
        redirPolicyOut.json?.outcome === 'completed',
      `Check 35: redirect to blocked origin was not denied with ACTION_DENIED_BY_POLICY and outcome "completed": ${redirPolicyOut.text}`,
    );
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-policy`,
      waitUntil: 'load',
    });
    await sleep(400);
    const blockedIframeSnap = await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    });
    assert(
      !(blockedIframeSnap.json?.refs || []).some((r) => r?.origin === colorServer.churnChildOrigin),
      `Check 35: blocked iframe refs leaked into snapshot: ${blockedIframeSnap.text}`,
    );
    await mcp.callToolExpectError(
      'browser_screenshot',
      {
        tabId: redTabId,
        session: activeRedSession,
        format: 'png',
      },
      'ACTION_DENIED_BY_POLICY',
    );

    // Allowlist-absent iframe: excluded from snapshot & actions, visible in screenshot!
    await updateSettingsViaSidePanel({
      allow: [colorServer.origin],
      block: [],
    });
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-policy`,
      waitUntil: 'load',
    });
    await sleep(400);
    const absentSnap = await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    });
    assert(
      !(absentSnap.json?.refs || []).some((r) => r?.origin === colorServer.churnChildOrigin),
      `Check 35: allowlist-absent iframe refs leaked into snapshot: ${absentSnap.text}`,
    );
    const absentShot = await mcp.callToolOk('browser_screenshot', {
      tabId: redTabId,
      session: activeRedSession,
      format: 'png',
    });
    const absentPng = decodePngBase64(absentShot.imageBlock.data);
    const absentDpr = absentShot.json?.devicePixelRatio || 1;
    const iframeCenter = getPixelRgb(absentPng, 240 * absentDpr, 240 * absentDpr);
    assert(
      iframeCenter.r > 180 && iframeCenter.b > 180 && iframeCenter.g < 80,
      `Check 35: expected allowlist-absent magenta iframe visible in screenshot, got ${JSON.stringify(iframeCenter)}`,
    );
    await updateSettingsViaSidePanel({ allow: [], block: [] });
    step('Check 35: domainRules (block overrides allow on nav/redirect/iframe/screenshot; allowlist-absent iframe excluded from snapshot & visible in screenshot)');

    // -----------------------------------------------------------------------
    // Check 36: Closed Shadow-DOM pill, click-under-pill, offscreen pre-approval
    // zero-scroll, Pause/Stop downgrade-only + ui.resume
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-overlay`,
      waitUntil: 'load',
    });
    await sleep(400);
    const overlaySnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const overlaySnapText = overlaySnap?.content?.content || '';
    const overlayRefsJson = JSON.stringify(overlaySnap?.refs || []);
    assert(
      !overlayRefsJson.includes('AGY Controlling') &&
        !overlayRefsJson.includes('Pause AGY control') &&
        !overlayRefsJson.includes('Emergency stop AGY control') &&
        !overlaySnapText.includes('agy-chrome-overlay'),
      `Check 36: overlay pill leaked into snapshot refs: ${overlayRefsJson}`,
    );

    const overlayPageTarget = await cdpPipe.waitForTarget(
      (t) => t.type === 'page' && t.url.includes('/m4-overlay'),
      8_000,
      'm4-overlay page target',
    );
    const overlayPageSid = await cdpPipe.attach(overlayPageTarget.targetId);
    let pillRect = null;
    try {
      const hostInfo = await cdpPipe.evaluate(
        overlayPageSid,
        `(() => {
          const el = document.querySelector('agy-chrome-overlay[data-agy-overlay="1"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            hasOpenShadow: el.shadowRoot !== null,
            rect: { x: r.left, y: r.top, width: r.width, height: r.height },
          };
        })()`,
        false,
      );
      assert(hostInfo && hostInfo.hasOpenShadow === false, `Check 36: overlay must use closed Shadow DOM: ${JSON.stringify(hostInfo)}`);
      pillRect = hostInfo.rect;

      // Verify inside closed shadow DOM there are ONLY Pause and Stop buttons.
      const pierced = await cdpPipe.send('DOM.getDocument', { depth: -1, pierce: true }, overlayPageSid);
      const findOverlayNode = (node) => {
        if (!node) return null;
        if ((node.nodeName || '').toLowerCase() === 'agy-chrome-overlay') return node;
        for (const child of node.children || []) {
          const found = findOverlayNode(child);
          if (found) return found;
        }
        return null;
      };
      const overlayNode = findOverlayNode(pierced.root);
      assert(overlayNode && Array.isArray(overlayNode.shadowRoots) && overlayNode.shadowRoots.length === 1, 'Check 36: closed shadowRoot missing on agy-chrome-overlay');
      assert(overlayNode.shadowRoots[0].shadowRootType === 'closed', `Check 36: shadowRootType must be 'closed', got ${overlayNode.shadowRoots[0].shadowRootType}`);
      const collectButtons = (node, acc = []) => {
        if (!node) return acc;
        if ((node.nodeName || '').toLowerCase() === 'button') {
          const txt = (node.children || []).map((c) => c.nodeValue || '').join('').trim();
          acc.push(txt);
        }
        for (const child of node.children || []) collectButtons(child, acc);
        return acc;
      };
      const pillButtons = collectButtons(overlayNode.shadowRoots[0]).sort();
      assert(
        pillButtons.length === 2 && pillButtons[0] === 'Pause' && pillButtons[1] === 'Stop',
        `Check 36: overlay pill must expose ONLY Pause/Stop, got ${JSON.stringify(pillButtons)}`,
      );

      // Click directly underneath the pill hits #under-pill-btn (NOT Stop).
      const underX = pillRect.x + pillRect.width * 0.85;
      const underY = pillRect.y + pillRect.height / 2;
      await mcp.callToolOk('browser_click', {
        tabId: redTabId,
        session: activeRedSession,
        target: {
          type: 'coords',
          x: underX,
          y: underY,
          expectedDocumentGeneration: overlaySnap.documentGeneration,
        },
      });
      await pollForText(mcp, redTabId, activeRedSession, 'under-pill-clicks=1');

      // Offscreen password browser_type + field #3 browser_fill_form -> APPROVAL_PENDING with ZERO scroll!
      const pwRef = findRefByName(overlaySnap, 'Offscreen Password');
      const f1Ref = findRefByName(overlaySnap, 'Form Field 1');
      const f2Ref = findRefByName(overlaySnap, 'Form Field 2');
      const f3Ref = findRefByName(overlaySnap, 'Form Password 3');
      assert(pwRef && f1Ref && f2Ref && f3Ref, 'Check 36: missing offscreen form/password refs');

      const yBeforeType = await cdpPipe.evaluate(overlayPageSid, 'Math.round(window.scrollY)', false);
      const pwTypeOut = await mcp.callTool('browser_type', {
        tabId: redTabId,
        session: activeRedSession,
        target: targetFromRef(overlaySnap, pwRef),
        text: 'pw-no-scroll-123',
      });
      assertApprovalPendingExact3Keys(pwTypeOut, 'Check 36 offscreen password type');
      const yAfterType = await cdpPipe.evaluate(overlayPageSid, 'Math.round(window.scrollY)', false);
      assert(yAfterType === yBeforeType && yAfterType === 0, `Check 36: browser_type APPROVAL_PENDING scrolled page (${yBeforeType} -> ${yAfterType})`);
      await decideApprovalViaSidePanel('browser_type', 'Reject');

      const ffOut = await mcp.callTool('browser_fill_form', {
        tabId: redTabId,
        session: activeRedSession,
        fields: [
          { target: targetFromRef(overlaySnap, f1Ref), kind: 'text', value: 'v1' },
          { target: targetFromRef(overlaySnap, f2Ref), kind: 'text', value: 'v2' },
          { target: targetFromRef(overlaySnap, f3Ref), kind: 'text', value: 'pw-field-3' },
        ],
      });
      assertApprovalPendingExact3Keys(ffOut, 'Check 36 offscreen fill_form field #3');
      const yAfterFf = await cdpPipe.evaluate(overlayPageSid, 'Math.round(window.scrollY)', false);
      assert(yAfterFf === 0, `Check 36: browser_fill_form APPROVAL_PENDING scrolled page (scrollY=${yAfterFf})`);
      await decideApprovalViaSidePanel('browser_fill_form', 'Reject');

      // Pause/Stop buttons on the closed Shadow-DOM pill are downgrade-only; ui.resume restores control.
      const pauseBtnNode = (() => {
        const find = (n, cls) => {
          if (!n) return null;
          if ((n.nodeName || '').toLowerCase() === 'button') {
            const attrs = n.attributes || [];
            for (let i = 0; i < attrs.length; i += 2) {
              if (attrs[i] === 'class' && attrs[i + 1] === cls) return n;
            }
          }
          for (const c of n.children || []) {
            const found = find(c, cls);
            if (found) return found;
          }
          return null;
        };
        return {
          pause: find(overlayNode.shadowRoots[0], 'pause'),
          stop: find(overlayNode.shadowRoots[0], 'stop'),
        };
      })();
      assert(pauseBtnNode.pause && pauseBtnNode.stop, 'Check 36: missing pause/stop DOM nodes');

      const clickNode = async (nodeId) => {
        const box = await cdpPipe.send('DOM.getBoxModel', { nodeId }, overlayPageSid);
        const q = box.model.content;
        const cx = (q[0] + q[2] + q[4] + q[6]) / 4;
        const cy = (q[1] + q[3] + q[5] + q[7]) / 4;
        await cdpPipe.clickPoint(overlayPageSid, cx, cy);
      };

      await clickNode(pauseBtnNode.pause.nodeId);
      await sleep(250);
      await mcp.callToolExpectError('browser_read_text', { tabId: redTabId, session: activeRedSession }, 'PAUSED_BY_USER');

      const popupSid1 = await cdpPipe.openPopupSession(extensionId);
      try {
        await cdpPipe.clickButtonByText(popupSid1, 'Resume');
        await sleep(200);
      } finally {
        await cdpPipe.detach(popupSid1);
      }
      await mcp.callToolOk('browser_read_text', { tabId: redTabId, session: activeRedSession });

      await clickNode(pauseBtnNode.stop.nodeId);
      await sleep(250);
      await mcp.callToolExpectError('browser_read_text', { tabId: redTabId, session: activeRedSession }, 'PAUSED_BY_USER');

      const spResumeSid = await cdpPipe.openSidePanelSession(extensionId);
      try {
        await cdpPipe.clickButtonByText(spResumeSid, 'Resume');
        await waitForUiStatus(spResumeSid, 'Control resumed.');
      } finally {
        await cdpPipe.detach(spResumeSid);
      }
      await mcp.callToolOk('browser_read_text', { tabId: redTabId, session: activeRedSession });
    } finally {
      await cdpPipe.detach(overlayPageSid);
    }
    step('Check 36: closed Shadow-DOM pill (Pause/Stop only, zero refs, click-under-pill), offscreen pre-approval zero-scroll, Pause/Stop + ui.resume');

    // -----------------------------------------------------------------------
    // Check 37: browser_request_human & waiting_for_human
    // (blocks mutations/reads/dialogs/closeTab, survives forced SW restart, resolves from Side Panel)
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-handoff`,
      waitUntil: 'load',
    });
    const hoSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const hoBtn = findRefByName(hoSnap, 'Handoff Click Target');
    assert(hoBtn, 'Check 37: missing Handoff Click Target button');

    const handoffPromise = mcp.callTool(
      'browser_request_human',
      {
        tabId: redTabId,
        session: activeRedSession,
        reason: 'E2E human check',
        prompt: 'Verify barrier and click Done',
        timeoutMs: 60_000,
      },
      70_000,
    );
    await sleep(500);
    await mcp.callToolExpectError(
      'browser_click',
      { tabId: redTabId, session: activeRedSession, target: targetFromRef(hoSnap, hoBtn) },
      'PAUSED_BY_USER',
    );
    await mcp.callToolExpectError(
      'browser_read_text',
      { tabId: redTabId, session: activeRedSession },
      'PAUSED_BY_USER',
    );
    await mcp.callToolExpectError(
      'browser_dialog',
      { tabId: redTabId, session: activeRedSession, dialogGeneration: '1', action: 'dismiss' },
      'PAUSED_BY_USER',
    );
    const closeDuringHo = await mcp.callTool('browser_tab_release', {
      tabId: redTabId,
      session: activeRedSession,
      closeTab: true,
    });
    assert(
      closeDuringHo.isError === true && closeDuringHo.text.includes('PAUSED_BY_USER'),
      `Check 37: closeTab during waiting_for_human was not blocked with PAUSED_BY_USER: ${closeDuringHo.text}`,
    );

    const hoRestart = await cdpPipe.forceSwRestart(extensionId, mcp, opts.reconnectTimeoutMs);
    const preRestartHoRes = await handoffPromise.catch(() => null);
    if (preRestartHoRes) {
      assert(
        preRestartHoRes.isError === true && preRestartHoRes.text.includes('IPC_DISCONNECTED'),
        `Check 37: expected pre-restart handoff RPC to disconnect cleanly on SW restart, got: ${preRestartHoRes.text}`,
      );
    }
    await mcp.callToolExpectError(
      'browser_click',
      { tabId: redTabId, session: activeRedSession, target: targetFromRef(hoSnap, hoBtn) },
      'PAUSED_BY_USER',
    );
    // Re-attach from the same clientSessionId to the surviving open handoff and resolve via Side Panel.
    const reattachHandoffPromise = mcp.callTool(
      'browser_request_human',
      {
        tabId: redTabId,
        session: activeRedSession,
        reason: 'E2E human check',
        prompt: 'Verify barrier and click Done',
        timeoutMs: 60_000,
      },
      70_000,
    );
    await sleep(300);
    await resolveHandoffViaSidePanel('Done');
    const hoRes = await reattachHandoffPromise;
    assert(
      !hoRes.isError && hoRes.json?.status === 'completed',
      `Check 37: unexpected re-attached handoff result: ${hoRes.text}`,
    );
    const hoSnapPost = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const hoBtnPost = findRefByName(hoSnapPost, 'Handoff Click Target');
    assert(hoBtnPost, 'Check 37: missing Handoff Click Target button after handoff resolve');
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(hoSnapPost, hoBtnPost),
    });
    await pollForText(mcp, redTabId, activeRedSession, 'clicks=1');
    step(
      `Check 37: browser_request_human & waiting_for_human (blocks click/read/dialog/closeTab, survives SW restart ${hoRestart.beforeInstanceId}->${hoRestart.afterInstanceId}, resolves via Side Panel)`,
    );

    // -----------------------------------------------------------------------
    // Check 38: strict mode & privileged sender verification
    // (unbound tab_open wait tabId:0, dialog approval while active, content-script ui.approve rejected)
    // -----------------------------------------------------------------------
    await updateSettingsViaSidePanel({ autonomyMode: 'strict' });

    const strictOpenFirst = await mcp.callTool('browser_tab_open', {
      url: `${colorServer.origin}/red`,
      active: false,
      claim: true,
    });
    const strictOpenDetails = assertApprovalPendingExact3Keys(
      strictOpenFirst,
      'Check 38 strict unbound tab_open',
    );
    const approvalWaitPromise = mcp.callToolOk('browser_wait', {
      tabId: 0,
      condition: {
        kind: 'approval',
        approvalId: strictOpenDetails.approvalId,
        targetStatus: 'approved',
      },
      timeoutMs: 10_000,
    });
    await sleep(200);
    await decideApprovalViaSidePanel('browser_tab_open', 'Approve');
    const approvalWaitOut = await approvalWaitPromise;
    assert(
      approvalWaitOut.json?.satisfied === true,
      `Check 38: unbound browser_wait(approval) failed: ${approvalWaitOut.text}`,
    );
    const strictOpened = await mcp.callToolOk('browser_tab_open', {
      url: `${colorServer.origin}/red`,
      active: false,
      claim: true,
      approvalContinuation: {
        approvalId: strictOpenDetails.approvalId,
        operationId: strictOpenDetails.operationId,
      },
    });
    const strictTabId = strictOpened.json?.tab?.tabId;
    const strictSession = strictOpened.json?.lease?.sessionHandle;
    try {
      const strictNavFirst = await mcp.callTool('browser_navigate', {
        tabId: strictTabId,
        session: strictSession,
        action: 'goto',
        url: `${colorServer.origin}/m4-strict`,
        waitUntil: 'load',
      });
      const strictNavDetails = assertApprovalPendingExact3Keys(
        strictNavFirst,
        'Check 38 strict navigate',
      );
      await decideApprovalViaSidePanel('browser_navigate', 'Approve');
      await mcp.callToolOk('browser_navigate', {
        tabId: strictTabId,
        session: strictSession,
        action: 'goto',
        url: `${colorServer.origin}/m4-strict`,
        waitUntil: 'load',
        approvalContinuation: {
          approvalId: strictNavDetails.approvalId,
          operationId: strictNavDetails.operationId,
        },
      });
      const strictSnap = (await mcp.callToolOk('browser_snapshot', {
        tabId: strictTabId,
        session: strictSession,
      })).json;
      const strictAlertBtn = findRefByName(strictSnap, 'Trigger Strict Alert');
      assert(strictAlertBtn, 'Check 38: missing Trigger Strict Alert button');
      const strictClickFirst = await mcp.callTool('browser_click', {
        tabId: strictTabId,
        session: strictSession,
        target: targetFromRef(strictSnap, strictAlertBtn),
      });
      const strictClickDetails = assertApprovalPendingExact3Keys(
        strictClickFirst,
        'Check 38 strict click',
      );
      await decideApprovalViaSidePanel('browser_click', 'Approve');
      const strictClickOk = await mcp.callToolOk('browser_click', {
        tabId: strictTabId,
        session: strictSession,
        target: targetFromRef(strictSnap, strictAlertBtn),
        approvalContinuation: {
          approvalId: strictClickDetails.approvalId,
          operationId: strictClickDetails.operationId,
        },
      });
      const strictDlgGen = strictClickOk.json?.delta?.dialog?.dialogGeneration;
      assert(strictDlgGen, `Check 38: strict alert dialog missing: ${strictClickOk.text}`);

      const strictDlgFirst = await mcp.callTool('browser_dialog', {
        tabId: strictTabId,
        session: strictSession,
        dialogGeneration: strictDlgGen,
        action: 'accept',
      });
      const strictDlgDetails = assertApprovalPendingExact3Keys(
        strictDlgFirst,
        'Check 38 strict dialog approval',
      );
      await decideApprovalViaSidePanel('browser_dialog', 'Approve');
      await mcp.callToolOk('browser_dialog', {
        tabId: strictTabId,
        session: strictSession,
        dialogGeneration: strictDlgGen,
        action: 'accept',
        approvalContinuation: {
          approvalId: strictDlgDetails.approvalId,
          operationId: strictDlgDetails.operationId,
        },
      });
      await pollForText(mcp, strictTabId, strictSession, 'alert=closed');

      // Close strict tab (creates a real pending approval grant in strict mode).
      const strictRelFirst = await mcp.callTool('browser_tab_release', {
        tabId: strictTabId,
        session: strictSession,
        closeTab: true,
      });
      const strictRelDetails = assertApprovalPendingExact3Keys(
        strictRelFirst,
        'Check 38 strict release closeTab',
      );

      // Content-script ui.approve sender rejection via genuine isolated-world executeScript on strictTabId,
      // targeting the real pending grant created above.
      const swTargetCheck = await cdpPipe.waitForTarget(
        (t) => t.type === 'service_worker' && t.url.includes(extensionId),
        8_000,
        'SW for sender check',
      );
      const swSidCheck = await cdpPipe.attach(swTargetCheck.targetId);
      try {
        const spoofRes = await cdpPipe.evaluate(
          swSidCheck,
          `(async () => {
            const [res] = await chrome.scripting.executeScript({
              target: { tabId: ${strictTabId} },
              func: (approvalId) => new Promise((resolve) => {
                chrome.runtime.sendMessage({ type: 'ui.approve', approvalId }, (r) => {
                  resolve({ response: r ?? null, lastError: chrome.runtime.lastError?.message ?? null });
                });
              }),
              args: [${JSON.stringify(strictRelDetails.approvalId)}],
            });
            return res?.result ?? null;
          })()`,
          true,
        );
        assert(
          spoofRes !== null &&
            spoofRes.lastError === null &&
            spoofRes.response?.ok === false &&
            typeof spoofRes.response?.error === 'string' &&
            spoofRes.response.error.includes('Rejected (sender_has_tab).'),
          `Check 38: content-script ui.approve was NOT explicitly rejected with Rejected (sender_has_tab). and no messaging error: ${JSON.stringify(spoofRes)}`,
        );
      } finally {
        await cdpPipe.detach(swSidCheck);
      }

      // Verify the real pending grant remained pending and unchanged after the rejected spoof attempt.
      const strictRelStillPending = await mcp.callTool('browser_tab_release', {
        tabId: strictTabId,
        session: strictSession,
        closeTab: true,
        approvalContinuation: {
          approvalId: strictRelDetails.approvalId,
          operationId: strictRelDetails.operationId,
        },
      });
      const strictRelPendingDetails = assertApprovalPendingExact3Keys(
        strictRelStillPending,
        'Check 38 strict release still pending after spoof',
      );
      assert(
        strictRelPendingDetails.approvalId === strictRelDetails.approvalId &&
          strictRelPendingDetails.operationId === strictRelDetails.operationId &&
          strictRelPendingDetails.expiresAtMs === strictRelDetails.expiresAtMs,
        `Check 38: pending grant changed after spoofed content-script ui.approve: before=${JSON.stringify(strictRelDetails)} after=${JSON.stringify(strictRelPendingDetails)}`,
      );

      await decideApprovalViaSidePanel('browser_tab_release', 'Approve');
      await mcp.callToolOk('browser_tab_release', {
        tabId: strictTabId,
        session: strictSession,
        closeTab: true,
        approvalContinuation: {
          approvalId: strictRelDetails.approvalId,
          operationId: strictRelDetails.operationId,
        },
      });
    } catch (err) {
      await updateSettingsViaSidePanel({ autonomyMode: 'confirm_sensitive' }).catch(() => {});
      throw err;
    }
    await updateSettingsViaSidePanel({ autonomyMode: 'confirm_sensitive' });
    step('Check 38: strict mode (unbound tab_open wait tabId:0, dialog approval while active, content-script ui.approve rejected with sender_has_tab leaving real pending grant unchanged)');

    // -----------------------------------------------------------------------
    // Check 39: M4-R11 non-forced browser_click by ref on <li><label><input><span>
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-li-label`,
      waitUntil: 'load',
    });
    const liLabelSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const liOptionRef = findRefByName(liLabelSnap, 'List Option', { role: 'option' });
    assert(
      liOptionRef,
      `Check 39: missing <li role="option"> List Option ref: ${JSON.stringify(liLabelSnap?.refs)}`,
    );
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(liLabelSnap, liOptionRef),
    });
    await pollForText(mcp, redTabId, activeRedSession, 'checked=true trusted=true');
    step('Check 39: M4-R11 non-forced browser_click by ref on <li role="option"><label><input type="checkbox"><span>');

    // -----------------------------------------------------------------------
    // Check 40: M4-R12 nested label input fill_form, contenteditable type+submit,
    // container->label[for]->span type focusing sibling input, and offscreen-src
    // drag onto shifting on-screen destination.
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-r12`,
      waitUntil: 'load',
    });
    const r12Snap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;

    // 40.1: browser_fill_form on a second <input type="text"> inside a radio's <label>.
    const otherTextRef = findRefByName(r12Snap, 'Other details', { role: 'textbox' });
    assert(
      otherTextRef,
      `Check 40.1: missing Other details textbox ref: ${JSON.stringify(r12Snap?.refs)}`,
    );
    await mcp.callToolOk('browser_fill_form', {
      tabId: redTabId,
      session: activeRedSession,
      fields: [
        { target: targetFromRef(r12Snap, otherTextRef), kind: 'text', value: 'Custom note' },
      ],
    });
    const otherTextStatus = await pollForText(mcp, redTabId, activeRedSession, 'other_text=Custom note');
    assert(
      otherTextStatus.includes('other_radio=false'),
      `Check 40.1: filling nested text input should not toggle enclosing radio: ${otherTextStatus}`,
    );

    // 40.2: browser_type with submit: true by ref into rich-text <div contenteditable="true"><p>...</p></div>.
    const r12CeRef = findRefByName(r12Snap, 'Rich Editor', { role: 'textbox' });
    assert(
      r12CeRef,
      `Check 40.2: missing Rich Editor ref: ${JSON.stringify(r12Snap?.refs)}`,
    );
    await mcp.callToolOk('browser_type', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(r12Snap, r12CeRef),
      text: 'Edited content',
      clearFirst: true,
      submit: true,
    });
    await pollForText(mcp, redTabId, activeRedSession, 'ce_text=Edited content ce_submits=1');

    // 40.3: browser_type by ref on container wrapping <label for="txt"><span>Name Label</span></label>
    // focusing sibling <input id="txt" type="text">.
    const nameContainerRef = findRefByName(r12Snap, 'Name Container', { role: 'region' });
    assert(
      nameContainerRef,
      `Check 40.3: missing Name Container group ref: ${JSON.stringify(r12Snap?.refs)}`,
    );
    await mcp.callToolOk('browser_type', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(r12Snap, nameContainerRef),
      text: 'Grace Hopper',
      clearFirst: true,
    });
    await pollForText(mcp, redTabId, activeRedSession, 'name_val=Grace Hopper name_focused=true');

    // 40.4: browser_pointer drag from offscreen source ref to on-screen destination ref
    // whose viewport coordinates shift when the source scrolls into view.
    const r12DragSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const r12DragSrcRef = findRefByName(r12DragSnap, 'Offscreen Drag Source', { role: 'button' });
    const r12DragDstRef = findRefByName(r12DragSnap, 'Shift Drop Target');
    assert(
      r12DragSrcRef && r12DragDstRef,
      `Check 40.4: missing drag refs: ${JSON.stringify(r12DragSnap?.refs)}`,
    );
    await mcp.callToolOk('browser_pointer', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'drag',
      target: targetFromRef(r12DragSnap, r12DragSrcRef),
      endTarget: targetFromRef(r12DragSnap, r12DragDstRef),
      steps: 8,
    });
    await pollForText(mcp, redTabId, activeRedSession, 'r12_dropped=true dst_moved=true');
    step('Check 40: M4-R12 (nested radio-label text fill_form, contenteditable type+submit, container->label[for]->span type focusing sibling input, offscreen-src drag to shifting dst)');

    // -----------------------------------------------------------------------
    // Check 41: M4-R14 browser_scroll by ref on scrollable container whose
    // center point hits an <a href> link -> positive scrollTop delta, zero navigation.
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-r14`,
      waitUntil: 'load',
    });
    const r14Snap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const scrollListRef = findRefByName(r14Snap, 'Scrollable Links List', { role: 'region' });
    assert(
      scrollListRef,
      `Check 41: missing Scrollable Links List region ref: ${JSON.stringify(r14Snap?.refs)}`,
    );
    const r14ScrollRes = await mcp.callToolOk('browser_scroll', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(r14Snap, scrollListRef),
      deltaX: 0,
      deltaY: 240,
      behavior: 'instant',
    });
    assert(
      Number(r14ScrollRes.json?.scrollY) > 0,
      `Check 41: expected positive container scrollY after ref scroll over link, got: ${r14ScrollRes.text}`,
    );
    assert(
      r14ScrollRes.json?.delta?.url === `${colorServer.origin}/m4-r14`,
      `Check 41: unexpected navigation after scrolling container over link: ${r14ScrollRes.json?.delta?.url}`,
    );
    const r14Read = await mcp.callToolOk('browser_read_text', {
      tabId: redTabId,
      session: activeRedSession,
    });
    const r14Text = r14Read.json?.content?.content || r14Read.text;
    assert(
      /scroll_top=[1-9]\d*/.test(r14Text) && r14Text.includes('link_clicks=0'),
      `Check 41: expected positive scroll_top and zero link clicks, got: ${r14Text}`,
    );
    step('Check 41: M4-R14 browser_scroll by ref on scrollable container whose center hits an <a href> link (positive scrollTop delta, zero navigation)');

    // -----------------------------------------------------------------------
    // Check 42: M4-R15 click button whose visible text changes from
    // "Following" to "Unfollow" on mouseenter/mousemove hover.
    // -----------------------------------------------------------------------
    const r15Snap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const followBtnRef = findRefByName(r15Snap, 'Following', { role: 'button' });
    assert(
      followBtnRef,
      `Check 42: missing Following button ref: ${JSON.stringify(r15Snap?.refs)}`,
    );
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(r15Snap, followBtnRef),
    });
    const r15Read = await mcp.callToolOk('browser_read_text', {
      tabId: redTabId,
      session: activeRedSession,
    });
    const r15Text = r15Read.json?.content?.content || r15Read.text;
    assert(
      r15Text.includes('followed=false clicks=1 pre_click=Unfollow'),
      `Check 42: expected followed=false clicks=1 pre_click=Unfollow after hovering+clicking Following button, got: ${r15Text}`,
    );
    step('Check 42: M4-R15 click button changing text from "Following" to "Unfollow" on hover');

    // -----------------------------------------------------------------------
    // Check 43: M4-R23 browser_fill_form into open Shadow DOM input
    // (initial empty->non-empty fill + clear-and-replace, trusted input events).
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${fixture.originA}/shadow-and-forms.html`,
      waitUntil: 'load',
    });
    const shadowSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const openShadowInputRef =
      findRefByName(shadowSnap, 'open shadow input', { role: 'textbox' }) ||
      findRefByName(shadowSnap, 'open shadow input');
    assert(
      openShadowInputRef,
      `Check 43: missing open-shadow-input ref on /shadow-and-forms.html: ${JSON.stringify(shadowSnap?.refs)}`,
    );
    const readOpenShadowInputState = async () => {
      const shadowPageTarget = (await cdpPipe.getTargets()).find(
        (t) => t.type === 'page' && t.url.includes('/shadow-and-forms.html'),
      );
      assert(shadowPageTarget, 'Check 43: missing /shadow-and-forms.html page target for CDP verification');
      const shadowPageSid = await cdpPipe.attach(shadowPageTarget.targetId);
      try {
        return await cdpPipe.evaluate(
          shadowPageSid,
          `(() => ({
            inputValue: document.getElementById('open-shadow-host')?.shadowRoot?.getElementById('open-shadow-input')?.value ?? null,
            formValue: window.__formState?.openShadow?.value ?? null,
            lastTrusted: window.__formState?.openShadow?.lastTrusted ?? null,
          }))()`,
          false,
        );
      } finally {
        await cdpPipe.detach(shadowPageSid);
      }
    };
    await mcp.callToolOk('browser_fill_form', {
      tabId: redTabId,
      session: activeRedSession,
      fields: [
        {
          target: targetFromRef(shadowSnap, openShadowInputRef),
          kind: 'text',
          value: 'shadow-filled-ok',
        },
      ],
    });
    const shadowFirstState = await readOpenShadowInputState();
    assert(
      shadowFirstState?.inputValue === 'shadow-filled-ok' &&
        shadowFirstState?.formValue === 'shadow-filled-ok' &&
        shadowFirstState?.lastTrusted === true,
      `Check 43: unexpected open Shadow DOM initial fill state: ${JSON.stringify(shadowFirstState)}`,
    );
    await mcp.callToolOk('browser_fill_form', {
      tabId: redTabId,
      session: activeRedSession,
      fields: [
        {
          target: targetFromRef(shadowSnap, openShadowInputRef),
          kind: 'text',
          value: 'shadow-replaced-ok',
        },
      ],
    });
    const shadowCheckState = await readOpenShadowInputState();
    assert(
      shadowCheckState?.inputValue === 'shadow-replaced-ok' &&
        shadowCheckState?.formValue === 'shadow-replaced-ok' &&
        shadowCheckState?.lastTrusted === true,
      `Check 43: unexpected open Shadow DOM fill state: ${JSON.stringify(shadowCheckState)}`,
    );
    step('Check 43: M4-R23 browser_fill_form into open Shadow DOM input (initial fill + clear-and-replace, trusted input events)');

    // -----------------------------------------------------------------------
    // Check 44: M5 browser_eval("alert(...)") + browser_dialog recovery and
    // about:srcdoc iframe dialog handling.
    // -----------------------------------------------------------------------
    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m4-eval`,
      waitUntil: 'load',
    });
    const m5EvalArgs = {
      tabId: redTabId,
      session: activeRedSession,
      expression: `alert('m5-eval-alert')`,
    };
    const m5EvalFirst = await mcp.callTool('browser_eval', m5EvalArgs);
    const m5EvalPending = assertApprovalPendingExact3Keys(m5EvalFirst, 'Check 44 eval alert');
    await decideApprovalViaSidePanel('browser_eval', 'Approve');
    const m5EvalRes = await mcp.callTool(
      'browser_eval',
      {
        ...m5EvalArgs,
        approvalContinuation: {
          approvalId: m5EvalPending.approvalId,
          operationId: m5EvalPending.operationId,
        },
      },
      15_000,
    );
    let m5EvalDlgGen = m5EvalRes.json?.details?.dialogGeneration || m5EvalRes.json?.delta?.dialog?.dialogGeneration;
    assert(
      (m5EvalRes.isError && m5EvalRes.json?.details?.reason === 'dialog_active') ||
        Boolean(m5EvalRes.json?.delta?.dialog?.dialogGeneration) ||
        m5EvalRes.isError === false,
      `Check 44: unexpected browser_eval(alert) response: ${m5EvalRes.text}`,
    );
    if (!m5EvalDlgGen) {
      const evalDlgWait = await mcp.callToolOk('browser_wait', {
        tabId: redTabId,
        session: activeRedSession,
        condition: { kind: 'dialog', active: true },
        timeoutMs: 8_000,
      });
      assert(
        evalDlgWait.json?.satisfied === true,
        `Check 44: expected active dialog wait satisfied after browser_eval(alert), got: ${evalDlgWait.text}`,
      );
      m5EvalDlgGen = evalDlgWait.json?.delta?.dialog?.dialogGeneration;
    }
    assert(m5EvalDlgGen, `Check 44: expected active dialogGeneration after browser_eval(alert), got: ${m5EvalRes.text}`);
    await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: activeRedSession,
      dialogGeneration: m5EvalDlgGen,
      action: 'accept',
    });
    const evalDlgDismissWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'dialog', active: false },
      timeoutMs: 8_000,
    });
    assert(
      evalDlgDismissWait.json?.satisfied === true,
      `Check 44: expected eval dialog dismissal wait satisfied, got: ${evalDlgDismissWait.text}`,
    );
    const m5PostEvalRead = await mcp.callToolOk('browser_read_text', {
      tabId: redTabId,
      session: activeRedSession,
    });
    const m5PostEvalText = m5PostEvalRead.json?.content?.content || m5PostEvalRead.text;
    assert(
      m5PostEvalText.includes('EVAL_ROOT_OK'),
      `Check 44: expected EVAL_ROOT_OK after recovering from eval alert, got: ${m5PostEvalText}`,
    );

    await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/m5-srcdoc-dialog`,
      waitUntil: 'load',
    });
    const srcdocSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
    })).json;
    const srcdocBtnRef = findRefByName(srcdocSnap, 'Trigger Srcdoc Alert', { role: 'button' });
    assert(
      !srcdocBtnRef,
      `Check 44: expected about:srcdoc iframe ref to be omitted fail-closed from snapshot, got: ${JSON.stringify(srcdocBtnRef)}`,
    );
    // Click the real button inside the about:srcdoc iframe via cdpPipe (which triggers alert()).
    const srcdocClickTarget = (await cdpPipe.getTargets()).find(
      (t) => t.type === 'page' && t.url.includes('/m5-srcdoc-dialog'),
    );
    assert(srcdocClickTarget, 'Check 44: missing /m5-srcdoc-dialog page target for srcdoc button click');
    const srcdocClickSid = await cdpPipe.attach(srcdocClickTarget.targetId);
    try {
      await cdpPipe.send('Page.enable', {}, srcdocClickSid);
      const srcdocPt = await cdpPipe.evaluate(
        srcdocClickSid,
        `(() => {
          const frame = document.getElementById('srcdoc-dlg-frame');
          const btn = frame?.contentDocument?.getElementById('srcdoc-alert-btn');
          if (!frame || !btn) return null;
          const fr = frame.getBoundingClientRect();
          const br = btn.getBoundingClientRect();
          return {
            x: fr.left + (frame.clientLeft || 0) + br.left + br.width / 2,
            y: fr.top + (frame.clientTop || 0) + br.top + br.height / 2,
          };
        })()`,
        false,
      );
      assert(srcdocPt, 'Check 44: could not locate #srcdoc-alert-btn inside about:srcdoc iframe');
      // Dispatch click without awaiting JS alert completion.
      await Promise.race([
        cdpPipe.clickPoint(srcdocClickSid, srcdocPt.x, srcdocPt.y).catch(() => undefined),
        sleep(150),
      ]);
      const srcdocDlgWait = await mcp.callToolOk('browser_wait', {
        tabId: redTabId,
        session: activeRedSession,
        condition: { kind: 'dialog', active: true },
        timeoutMs: 8_000,
      });
      assert(
        srcdocDlgWait.json?.satisfied === true,
        `Check 44: expected active dialog wait satisfied after srcdoc button click, got: ${srcdocDlgWait.text}`,
      );
      const srcdocDlgGen = srcdocDlgWait.json?.delta?.dialog?.dialogGeneration;
      assert(
        srcdocDlgGen,
        `Check 44: expected active dialogGeneration after srcdoc button click, got: ${srcdocDlgWait.text}`,
      );
      await mcp.callToolExpectError(
        'browser_dialog',
        {
          tabId: redTabId,
          session: activeRedSession,
          dialogGeneration: srcdocDlgGen,
          action: 'accept',
        },
        'PROTECTED_ORIGIN',
      );
      // Dismiss the about:srcdoc alert via the same Page-enabled cdpPipe session.
      await cdpPipe.send('Page.handleJavaScriptDialog', { accept: true }, srcdocClickSid);
    } finally {
      await cdpPipe.detach(srcdocClickSid).catch(() => undefined);
    }
    const srcdocDlgDismissWait = await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'dialog', active: false },
      timeoutMs: 8_000,
    });
    assert(
      srcdocDlgDismissWait.json?.satisfied === true,
      `Check 44: expected srcdoc dialog dismissal wait satisfied, got: ${srcdocDlgDismissWait.text}`,
    );
    const srcdocRead = await mcp.callToolOk('browser_read_text', {
      tabId: redTabId,
      session: activeRedSession,
    });
    const srcdocReadText = srcdocRead.json?.content?.content || srcdocRead.text;
    let srcdocDoneVerified = srcdocReadText.includes('SRCDOC_DONE');
    if (!srcdocDoneVerified) {
      const srcdocPageTarget = (await cdpPipe.getTargets()).find(
        (t) => t.type === 'page' && t.url.includes('/m5-srcdoc-dialog'),
      );
      assert(srcdocPageTarget, 'Check 44: missing /m5-srcdoc-dialog page target for CDP verification');
      const srcdocPageSid = await cdpPipe.attach(srcdocPageTarget.targetId);
      try {
        const state = await cdpPipe.evaluate(
          srcdocPageSid,
          `(() => {
            const doc = document.getElementById('srcdoc-dlg-frame')?.contentDocument;
            return {
              done: doc?.body?.dataset?.done ?? null,
              text: doc?.body?.textContent ?? '',
            };
          })()`,
          false,
        );
        srcdocDoneVerified = state?.done === '1' && String(state?.text || '').includes('SRCDOC_DONE');
        assert(
          srcdocDoneVerified,
          `Check 44: expected SRCDOC_DONE in srcdoc iframe after dismissing dialog, got: ${JSON.stringify(state)}`,
        );
      } finally {
        await cdpPipe.detach(srcdocPageSid);
      }
    }
    step('Check 44: M5 browser_eval("alert(...)") + browser_dialog recovery and about:srcdoc iframe dialog fail-closed PROTECTED_ORIGIN + recovery');

    // Check 45: v0.1.3 compact snapshots, inline includeSnapshot flows,
    // bounded quiet-DOM settle, and dialog_active / post-dialog inline recovery.
    const v013Nav = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v013-inline-compact`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    assert(
      v013Nav?.delta?.snapshot && v013Nav?.delta?.snapshotSkippedReason === undefined,
      `Check 45a: expected inline snapshot on navigate, got: ${JSON.stringify(v013Nav?.delta)}`,
    );
    assert(
      Array.isArray(v013Nav.delta.snapshot.refs) && v013Nav.delta.snapshot.refs.length === 0,
      `Check 45a: expected empty refs array on inline snapshot`,
    );

    // (b) Multi-step fill_form + click using only inline delta.snapshot + compact matcher.
    const inlineNameRef = findCompactRefByName(v013Nav.delta.snapshot, 'Inline Name', { role: 'textbox' });
    assert(inlineNameRef, `Check 45b: missing Inline Name textbox ref in inline navigate snapshot`);
    const v013Fill = (await mcp.callToolOk('browser_fill_form', {
      tabId: redTabId,
      session: activeRedSession,
      fields: [
        {
          target: targetFromRef(v013Nav.delta.snapshot, inlineNameRef),
          kind: 'text',
          value: 'compact-ok',
        },
      ],
      includeSnapshot: true,
    })).json;
    assert(
      v013Fill?.delta?.snapshot && Array.isArray(v013Fill.delta.snapshot.refs) && v013Fill.delta.snapshot.refs.length === 0,
      `Check 45b: expected inline compact snapshot from browser_fill_form`,
    );
    assert(
      typeof v013Fill.delta.snapshotSettled === 'boolean' && v013Fill.delta.snapshotSkippedReason === undefined,
      `Check 45b: invalid three-state fields on browser_fill_form delta: ${JSON.stringify(v013Fill.delta)}`,
    );

    const inlineSubmitRef = findCompactRefByName(v013Fill.delta.snapshot, 'Inline Submit', { role: 'button' });
    assert(inlineSubmitRef, `Check 45b: missing Inline Submit ref in fill_form inline snapshot`);
    const v013Submit = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v013Fill.delta.snapshot, inlineSubmitRef),
      includeSnapshot: true,
    })).json;
    assert(
      v013Submit?.delta?.snapshot &&
        String(v013Submit.delta.snapshot.content?.content || '').includes('form=submitted:compact-ok'),
      `Check 45b: expected form=submitted:compact-ok in inline click snapshot`,
    );

    // (c) Delayed 100 ms / continuous 2000 ms DOM mutation settle fixture checking delta.snapshotSettled.
    const settle100Ref = findCompactRefByName(v013Submit.delta.snapshot, 'Trigger Settle 100ms', { role: 'button' });
    assert(settle100Ref, `Check 45c: missing Trigger Settle 100ms ref`);
    const settle100Res = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v013Submit.delta.snapshot, settle100Ref),
      includeSnapshot: true,
    })).json;
    assert(
      settle100Res?.delta?.snapshot && settle100Res.delta.snapshotSettled === true,
      `Check 45c: expected snapshotSettled===true for 100ms quiet fixture, got: ${JSON.stringify(settle100Res?.delta)}`,
    );
    assert(
      String(settle100Res.delta.snapshot.content?.content || '').includes('SETTLE_100_READY'),
      `Check 45c: expected SETTLE_100_READY on 100ms quiet fixture`,
    );

    const settle300Ref = findCompactRefByName(settle100Res.delta.snapshot, 'Trigger Settle 300ms', { role: 'button' });
    assert(settle300Ref, `Check 45c: missing Trigger Settle 300ms ref`);
    const settle300Res = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(settle100Res.delta.snapshot, settle300Ref),
      includeSnapshot: true,
    })).json;
    assert(
      settle300Res?.delta?.snapshot && typeof settle300Res.delta.snapshotSettled === 'boolean',
      `Check 45c: expected inline snapshot + snapshotSettled boolean for continuous mutation fixture`,
    );
    assert(
      settle300Res.delta.snapshotSettled === false,
      `Check 45c: expected snapshotSettled===false for continuous 2000ms mutation fixture, got: ${settle300Res.delta.snapshotSettled}`,
    );

    // (d) Click opening a JS confirm dialog with includeSnapshot: true -> dialog_active,
    // followed by browser_dialog accept with includeSnapshot: true (allowing tab_busy gracefully).
    const confirmBtnRef = findCompactRefByName(settle300Res.delta.snapshot, 'Open Confirm Dialog', { role: 'button' });
    assert(confirmBtnRef, `Check 45d: missing Open Confirm Dialog ref`);
    const confirmClickRes = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(settle300Res.delta.snapshot, confirmBtnRef),
      includeSnapshot: true,
    })).json;
    const confirmDlgGen = confirmClickRes?.delta?.dialog?.dialogGeneration;
    assert(
      confirmDlgGen,
      `Check 45d: expected delta.dialog.dialogGeneration from confirm click, got: ${JSON.stringify(confirmClickRes?.delta)}`,
    );
    assert(
      confirmClickRes.delta.snapshotSkippedReason === 'dialog_active' &&
        confirmClickRes.delta.snapshot === undefined &&
        confirmClickRes.delta.snapshotSettled === undefined,
      `Check 45d: expected snapshotSkippedReason='dialog_active' with snapshot fields omitted, got: ${JSON.stringify(confirmClickRes.delta)}`,
    );

    const dlgAcceptRes = (await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: activeRedSession,
      dialogGeneration: confirmDlgGen,
      action: 'accept',
      includeSnapshot: true,
    })).json;
    if (dlgAcceptRes?.delta?.snapshot) {
      assert(
        Array.isArray(dlgAcceptRes.delta.snapshot.refs) &&
          dlgAcceptRes.delta.snapshot.refs.length === 0 &&
          typeof dlgAcceptRes.delta.snapshotSettled === 'boolean' &&
          dlgAcceptRes.delta.snapshotSkippedReason === undefined,
        `Check 45d: invalid inline snapshot fields on browser_dialog delta: ${JSON.stringify(dlgAcceptRes.delta)}`,
      );
    } else {
      assert(
        dlgAcceptRes?.delta?.snapshotSkippedReason === 'tab_busy',
        `Check 45d: expected inline snapshot or snapshotSkippedReason='tab_busy' after accepting confirm dialog, got: ${JSON.stringify(dlgAcceptRes?.delta)}`,
      );
    }
    const postConfirmText = await pollForText(mcp, redTabId, activeRedSession, 'confirmed=true', 8_000);
    assert(
      postConfirmText.includes('confirmed=true'),
      `Check 45d: expected confirmed=true after accepting confirm dialog`,
    );

    // Run standalone full vs compact size comparison AFTER the inline ref chain
    // so standalone snapshots never retire inline delta.snapshot refs.
    const fullSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
      interactiveOnly: true,
    })).json;
    const compactSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
      interactiveOnly: true,
      compact: true,
    })).json;
    assert(
      Array.isArray(fullSnap?.refs) && fullSnap.refs.length >= 40,
      `Check 45a: expected non-compact snapshot to populate refs, got count=${fullSnap?.refs?.length}`,
    );
    assert(
      Array.isArray(compactSnap?.refs) && compactSnap.refs.length === 0,
      `Check 45a: expected compact snapshot refs=[], got length=${compactSnap?.refs?.length}`,
    );
    assert(
      compactSnap.nodeCount === fullSnap.nodeCount,
      `Check 45a: expected compact nodeCount (${compactSnap.nodeCount}) === full nodeCount (${fullSnap.nodeCount})`,
    );
    const fullSnapBytes = Buffer.byteLength(JSON.stringify(fullSnap), 'utf8');
    const compactSnapBytes = Buffer.byteLength(JSON.stringify(compactSnap), 'utf8');
    const shrinkRatio = 1 - compactSnapBytes / fullSnapBytes;
    assert(
      shrinkRatio > 0.55,
      `Check 45a: expected compact snapshot to shrink payload >55% (full=${fullSnapBytes}B, compact=${compactSnapBytes}B, shrink=${(shrinkRatio * 100).toFixed(1)}%)`,
    );
    step(`Check 45: v0.1.3 compact snapshot (${(shrinkRatio * 100).toFixed(1)}% smaller), inline navigate/fill_form/click, quiet-DOM settle, and confirm dialog_active/accept`);

    // Check 46: v0.1.4 AX pruning + modal fallback, click/dialog nav auto-follow
    // + slow-nav + blocked-origin, browser_tab_open(includeSnapshot: true) +
    // claim: false rejection, and favIconUrl omission.
    // (46a) Independent non-overflow StaticText cap + overflow modal-first interactive fallback.
    const v014CapRes = await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v014-static-text-cap`,
      waitUntil: 'load',
      includeSnapshot: true,
    });
    const v014CapNav = v014CapRes.json;
    const v014CapSnap = v014CapNav?.delta?.snapshot;
    assert(
      v014CapSnap && v014CapNav?.delta?.snapshotSkippedReason === undefined,
      `Check 46a: expected inline snapshot on /v014-static-text-cap, got: ${JSON.stringify(v014CapNav?.delta)}`,
    );
    const v014CapBytes = Buffer.byteLength(JSON.stringify(v014CapRes.raw), 'utf8');
    assert(
      v014CapBytes <= 10_240,
      `Check 46a: expected MCP-wrapped /v014-static-text-cap response <= 10240 B spill cutoff, got ${v014CapBytes} B`,
    );
    const v014CapPrefix = 'VERBOSE_TEXT_'.repeat(30).slice(0, 160);
    const v014CapText = String(v014CapSnap.content?.content || '');
    assert(
      v014CapSnap.truncated === true &&
        v014CapText.includes(`${v014CapPrefix}…`) &&
        !v014CapText.includes('VERBOSE_TEXT_'.repeat(16)),
      `Check 46a: expected retained 160-char StaticText truncation with '…' and truncated=true on /v014-static-text-cap, got truncated=${v014CapSnap.truncated} content=${JSON.stringify(v014CapText)}`,
    );

    const v014AxRes = await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v014-ax-modal`,
      waitUntil: 'load',
      includeSnapshot: true,
    });
    const v014AxNav = v014AxRes.json;
    const v014AxSnap = v014AxNav?.delta?.snapshot;
    assert(
      v014AxSnap && v014AxNav?.delta?.snapshotSkippedReason === undefined,
      `Check 46a: expected inline snapshot on /v014-ax-modal, got: ${JSON.stringify(v014AxNav?.delta)}`,
    );
    assert(
      Array.isArray(v014AxSnap.refs) && v014AxSnap.refs.length === 0,
      `Check 46a: expected refs=[] on inline snapshot`,
    );
    const v014AxBytes = Buffer.byteLength(JSON.stringify(v014AxRes.raw), 'utf8');
    assert(
      v014AxBytes <= 10_240,
      `Check 46a: expected MCP-wrapped inline response <= 10240 B spill cutoff, got ${v014AxBytes} B`,
    );
    const modalConfirmRef = findCompactRefByName(v014AxSnap, 'Modal Confirm Action', { role: 'button' });
    assert(
      modalConfirmRef,
      `Check 46a: expected modal-first fallback to retain Modal Confirm Action ref`,
    );

    // (46b) Click nav auto-follow, dialog accept nav auto-follow, slow-nav cap,
    // and blocked-origin redirect metadata protection.
    const navOrigin1 = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v014-nav-origin`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    const fastLinkRef = findCompactRefByName(navOrigin1?.delta?.snapshot, 'Go Fast Dest', { role: 'link' });
    assert(fastLinkRef, `Check 46b: missing Go Fast Dest link ref`);
    const fastClickRes = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(navOrigin1.delta.snapshot, fastLinkRef),
      includeSnapshot: true,
    })).json;
    assert(
      fastClickRes?.delta?.snapshot &&
        String(fastClickRes.delta.snapshot.content?.content || '').includes('NAV_DEST_READY') &&
        String(fastClickRes.delta.url || '').includes('/v014-nav-dest'),
      `Check 46b: expected click nav auto-follow to /v014-nav-dest, got: ${JSON.stringify(fastClickRes?.delta)}`,
    );

    const navOrigin2 = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v014-nav-origin`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    const dlgNavBtnRef = findCompactRefByName(navOrigin2?.delta?.snapshot, 'Confirm And Go', { role: 'button' });
    assert(dlgNavBtnRef, `Check 46b: missing Confirm And Go button ref`);
    const dlgNavClick = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(navOrigin2.delta.snapshot, dlgNavBtnRef),
      includeSnapshot: true,
    })).json;
    const dlgNavGen = dlgNavClick?.delta?.dialog?.dialogGeneration;
    assert(
      dlgNavGen && dlgNavClick?.delta?.snapshotSkippedReason === 'dialog_active',
      `Check 46b: expected dialog_active + dialogGeneration, got: ${JSON.stringify(dlgNavClick?.delta)}`,
    );
    const dlgNavAccept = (await mcp.callToolOk('browser_dialog', {
      tabId: redTabId,
      session: activeRedSession,
      dialogGeneration: dlgNavGen,
      action: 'accept',
      includeSnapshot: true,
    })).json;
    if (dlgNavAccept?.delta?.snapshot) {
      assert(
        String(dlgNavAccept.delta.snapshot.content?.content || '').includes('DLG_NAV_DEST_READY') &&
          String(dlgNavAccept.delta.url || '').includes('/v014-dlg-nav-dest'),
        `Check 46b: expected dialog accept nav auto-follow to /v014-dlg-nav-dest, got: ${JSON.stringify(dlgNavAccept.delta)}`,
      );
    } else {
      assert(
        dlgNavAccept?.delta?.snapshotSkippedReason === 'tab_busy',
        `Check 46b: expected dialog accept inline snapshot or tab_busy, got: ${JSON.stringify(dlgNavAccept?.delta)}`,
      );
      const dlgDestText = await pollForText(mcp, redTabId, activeRedSession, 'DLG_NAV_DEST_READY', 8_000);
      assert(dlgDestText.includes('DLG_NAV_DEST_READY'), `Check 46b: expected DLG_NAV_DEST_READY after dialog accept`);
    }

    const navOrigin3 = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v014-nav-origin`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    const slowLinkRef = findCompactRefByName(navOrigin3?.delta?.snapshot, 'Go Slow Dest', { role: 'link' });
    assert(slowLinkRef, `Check 46b: missing Go Slow Dest link ref`);
    const slowClickRes = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(navOrigin3.delta.snapshot, slowLinkRef),
      includeSnapshot: true,
    })).json;
    assert(
      slowClickRes?.delta?.snapshot === undefined &&
        (slowClickRes?.delta?.snapshotSkippedReason === 'navigation_pending' ||
          slowClickRes?.delta?.snapshotSkippedReason === 'deadline_insufficient'),
      `Check 46b: expected slow nav to skip with navigation_pending/deadline_insufficient, got: ${JSON.stringify(slowClickRes?.delta)}`,
    );
    const slowText = await pollForText(mcp, redTabId, activeRedSession, 'SLOW_NAV_READY', 8_000);
    assert(slowText.includes('SLOW_NAV_READY'), `Check 46b: expected slow nav to finish loading`);

    const navOrigin4 = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v014-nav-origin`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    const blockedLinkRef = findCompactRefByName(navOrigin4?.delta?.snapshot, 'Go Blocked Dest', { role: 'link' });
    assert(blockedLinkRef, `Check 46b: missing Go Blocked Dest link ref`);
    try {
      await updateSettingsViaSidePanel({
        allow: [colorServer.origin],
        block: [colorServer.churnChildOrigin],
      });
      const blockedClickRes = (await mcp.callToolOk('browser_click', {
        tabId: redTabId,
        session: activeRedSession,
        target: targetFromRef(navOrigin4.delta.snapshot, blockedLinkRef),
        includeSnapshot: true,
      })).json;
      assert(
        blockedClickRes?.delta?.snapshot === undefined &&
          blockedClickRes?.delta?.snapshotSkippedReason === 'blocked_origin',
        `Check 46b: expected blocked_origin skip on redirect to blocked origin, got: ${JSON.stringify(blockedClickRes?.delta)}`,
      );
      assert(
        !String(blockedClickRes?.delta?.url || '').includes(colorServer.churnChildOrigin),
        `Check 46b: blocked origin URL leaked into delta.url: ${blockedClickRes?.delta?.url}`,
      );
    } finally {
      await updateSettingsViaSidePanel({ allow: [], block: [] });
    }

    // (46c) browser_tab_open(includeSnapshot: true) + claim: false rejection.
    await mcp.callToolExpectError(
      'browser_tab_open',
      {
        url: `${colorServer.origin}/v014-nav-dest`,
        claim: false,
        includeSnapshot: true,
      },
      'INVALID_PARAMS',
    );
    const tabOpenSnapRes = (await mcp.callToolOk('browser_tab_open', {
      url: `${colorServer.origin}/v014-nav-dest`,
      claim: true,
      includeSnapshot: true,
    })).json;
    try {
      assert(tabOpenSnapRes?.lease?.sessionHandle, `Check 46c: expected lease from browser_tab_open`);
      assert(
        !('resumeCredential' in tabOpenSnapRes.lease),
        `Check 46c: resumeCredential must be stripped from MCP browser_tab_open response`,
      );
      assert(
        tabOpenSnapRes?.snapshot &&
          Array.isArray(tabOpenSnapRes.snapshot.refs) &&
          tabOpenSnapRes.snapshot.refs.length === 0 &&
          typeof tabOpenSnapRes.snapshotSettled === 'boolean' &&
          tabOpenSnapRes.snapshotSkippedReason === undefined &&
          String(tabOpenSnapRes.snapshot.content?.content || '').includes('NAV_DEST_READY'),
        `Check 46c: expected compact inline snapshot from browser_tab_open, got: ${JSON.stringify(tabOpenSnapRes)}`,
      );
      // (46d) favIconUrl omission on tab_open summary and tab_list summaries.
      assert(
        !('favIconUrl' in (tabOpenSnapRes.tab || {})),
        `Check 46d: expected favIconUrl omitted from browser_tab_open tab summary`,
      );
      const tabListRes = (await mcp.callToolOk('browser_tab_list', { includeAll: true })).json;
      assert(
        Array.isArray(tabListRes?.tabs) && tabListRes.tabs.every((t) => !('favIconUrl' in t)),
        `Check 46d: expected favIconUrl omitted from all browser_tab_list entries`,
      );
    } finally {
      if (tabOpenSnapRes?.tab?.tabId && tabOpenSnapRes?.lease?.sessionHandle) {
        await mcp.callToolOk('browser_tab_release', {
          tabId: tabOpenSnapRes.tab.tabId,
          session: tabOpenSnapRes.lease.sessionHandle,
          closeTab: true,
        });
      }
    }
    step('Check 46: v0.1.4 AX pruning/modal fallback, click+dialog nav auto-follow/slow-nav/blocked-origin, tab_open(includeSnapshot: true)+claim:false rejection, and favIconUrl omission');

    // Check 47: v0.1.5 card-link covered StaticText dedup, exact double-escape
    // prose budgeting, and blocked-origin metadata protection on default
    // includeSnapshot: false actions.
    // (47a) Card-link ancestor-covered StaticText dedup.
    const v015CardRes = await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v015-card-link`,
      waitUntil: 'load',
      includeSnapshot: true,
    });
    const v015CardSnap = v015CardRes.json?.delta?.snapshot;
    assert(
      v015CardSnap && v015CardRes.json?.delta?.snapshotSkippedReason === undefined,
      `Check 47a: expected inline snapshot on /v015-card-link, got: ${JSON.stringify(v015CardRes.json?.delta)}`,
    );
    const v015CardText = String(v015CardSnap.content?.content || '');
    const v015CardLines = v015CardText.split(/\r?\n/);
    const v015CardLinkRef = findCompactRefByName(v015CardSnap, 'Card Heading', { role: 'link' });
    assert(
      v015CardLinkRef && v015CardLinkRef.name.includes('Card body text'),
      `Check 47a: expected card link ref containing heading + body text, content=${JSON.stringify(v015CardText)}`,
    );
    const v015CardHeadingRef = findCompactRefByName(v015CardSnap, 'Card Heading', { role: 'heading' });
    assert(
      v015CardHeadingRef,
      `Check 47a: expected child heading ref to be retained under card link, content=${JSON.stringify(v015CardText)}`,
    );
    assert(
      !v015CardLines.some((line) => /^\s*(?:StaticText|text)\b.*Card body text/.test(line)),
      `Check 47a: expected duplicate StaticText "Card body text" to be suppressed under card link, content=${JSON.stringify(v015CardText)}`,
    );
    assert(
      v015CardText.includes('UNCOVERED_SIBLING_COPY'),
      `Check 47a: expected uncovered sibling StaticText to be retained, content=${JSON.stringify(v015CardText)}`,
    );

    // (47b) Prose page > 7,500 B inline content fits <= 10,240 B MCP-wrapped
    // .raw response via exact double-escape budgeting (single-capture path is
    // directly asserted in unit tests; MCP wire exposes final snapshot bytes).
    const v015ProseRes = await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v015-prose`,
      waitUntil: 'load',
      includeSnapshot: true,
    });
    const v015ProseSnap = v015ProseRes.json?.delta?.snapshot;
    assert(
      v015ProseSnap && v015ProseRes.json?.delta?.snapshotSkippedReason === undefined,
      `Check 47b: expected inline snapshot on /v015-prose, got: ${JSON.stringify(v015ProseRes.json?.delta)}`,
    );
    assert(
      Array.isArray(v015ProseSnap.refs) && v015ProseSnap.refs.length === 0,
      `Check 47b: expected refs=[] on inline prose snapshot`,
    );
    const v015ProseContentBytes = Buffer.byteLength(String(v015ProseSnap.content?.content || ''), 'utf8');
    const v015ProseRawBytes = Buffer.byteLength(JSON.stringify(v015ProseRes.raw), 'utf8');
    assert(
      v015ProseContentBytes > 7_500,
      `Check 47b: expected prose inline content > 7500 B with exact double-escape budgeting, got ${v015ProseContentBytes} B`,
    );
    assert(
      v015ProseRawBytes <= 10_240,
      `Check 47b: expected MCP-wrapped /v015-prose response <= 10240 B spill cutoff, got ${v015ProseRawBytes} B`,
    );

    // (47c) Default includeSnapshot: false click redirecting to a blocked origin
    // retains pre-action URL/title without leaking the blocked origin. Because
    // includeSnapshot: false does not wait for the HTTP 302 redirect, focusedRef
    // may either be omitted (redirect observed) or equal the clicked link ref.
    const v015BlockedOriginNav = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v014-nav-origin`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    const v015BlockedLinkRef = findCompactRefByName(
      v015BlockedOriginNav?.delta?.snapshot,
      'Go Blocked Dest',
      { role: 'link' },
    );
    assert(v015BlockedLinkRef, `Check 47c: missing Go Blocked Dest link ref`);
    try {
      await updateSettingsViaSidePanel({
        allow: [colorServer.origin],
        block: [colorServer.churnChildOrigin],
      });
      const v015BlockedClick = (await mcp.callToolOk('browser_click', {
        tabId: redTabId,
        session: activeRedSession,
        target: targetFromRef(v015BlockedOriginNav.delta.snapshot, v015BlockedLinkRef),
        includeSnapshot: false,
      })).json;
      assert(
        v015BlockedClick?.delta?.snapshot === undefined &&
          v015BlockedClick?.delta?.snapshotSettled === undefined &&
          v015BlockedClick?.delta?.snapshotSkippedReason === undefined,
        `Check 47c: expected no snapshot fields when includeSnapshot=false, got: ${JSON.stringify(v015BlockedClick?.delta)}`,
      );
      assert(
        !String(v015BlockedClick?.delta?.url || '').includes(colorServer.churnChildOrigin),
        `Check 47c: blocked origin URL leaked into delta.url: ${v015BlockedClick?.delta?.url}`,
      );
      assert(
        String(v015BlockedClick?.delta?.url || '').includes('/v014-nav-origin') &&
          String(v015BlockedClick?.delta?.title || '') === 'v0.1.4 Nav Origin',
        `Check 47c: expected pre-action URL/title retained on blocked redirect, got: ${JSON.stringify(v015BlockedClick?.delta)}`,
      );
      assert(
        v015BlockedClick?.delta?.focusedRef === undefined ||
          v015BlockedClick.delta.focusedRef === v015BlockedLinkRef.ref,
        `Check 47c: expected focusedRef omitted or equal to clicked link ref ${v015BlockedLinkRef.ref} on blocked redirect, got: ${JSON.stringify(v015BlockedClick?.delta)}`,
      );
    } finally {
      await updateSettingsViaSidePanel({ allow: [], block: [] });
    }
    step('Check 47: v0.1.5 card-link covered StaticText dedup, exact double-escape prose budget (>7.5 KB / <=10 KB .raw), and blocked-origin metadata protection with includeSnapshot=false');

    // Check 48: v0.1.7 Colab shadow-modal settle/piercing, alertdialog context
    // under interactiveOnly, 80-code-point inline value cap (+ '…'), and 280 ms
    // connected-ref visibility retry.
    const parseCompactRefLines = (snap) => {
      const text = typeof snap?.content?.content === 'string' ? snap.content.content : '';
      const lineRe = /^(\s*)\[(@e\d+)\]\s+([A-Za-z0-9_-]+)(?:\s+"((?:\\.|[^"\\])*)")?/;
      const out = [];
      for (const line of text.split(/\r?\n/)) {
        const match = lineRe.exec(line);
        if (!match) continue;
        let name = '';
        if (match[4] !== undefined) {
          try {
            name = JSON.parse(`"${match[4]}"`);
          } catch {
            name = match[4];
          }
        }
        out.push({
          indent: match[1].length,
          ref: match[2],
          role: match[3],
          name,
          raw: line,
          expectedAttachmentGeneration: snap?.attachmentGeneration,
          expectedDocumentGeneration: snap?.documentGeneration,
        });
      }
      return out;
    };

    // Navigate explicitly first and verify the tab settles on /v017-colab-sim
    // so any delayed blocked redirect from Check 47c is cleared before 48a starts.
    // (48a) Async open-shadow dialog settle + shadow table + light-DOM and
    // shadow-nested <x-icon-button> variants.
    const v017Nav = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v017-colab-sim`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    const v017SettledWait = (await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'v0.1.7 Colab Sim Fixture', present: true },
      timeoutMs: 5_000,
    })).json;
    assert(
      v017SettledWait?.satisfied === true,
      `Check 48 (47c->48 transition): expected /v017-colab-sim fixture text before 48a, got: ${JSON.stringify(v017SettledWait)}`,
    );
    await sleep(250);
    const v017UrlWait = (await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'url', pattern: '/v017-colab-sim' },
      timeoutMs: 5_000,
    })).json;
    assert(
      v017UrlWait?.satisfied === true,
      `Check 48 (47c->48 transition): expected tab to remain on /v017-colab-sim after delayed-redirect guard, got: ${JSON.stringify(v017UrlWait)}`,
    );
    const v017ManageRef = findCompactRefByName(
      v017Nav?.delta?.snapshot,
      'Manage sessions',
      { role: 'button' },
    );
    assert(v017ManageRef, `Check 48a: missing Manage sessions button ref`);
    const v017ManageClick = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017Nav.delta.snapshot, v017ManageRef),
      includeSnapshot: true,
    })).json;
    assert(
      v017ManageClick?.delta?.snapshot &&
        v017ManageClick?.delta?.snapshotSkippedReason === undefined,
      `Check 48a: expected inline delta.snapshot after opening Manage sessions, got: ${JSON.stringify(v017ManageClick?.delta)}`,
    );
    const v017Wait = (await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'Last execution', present: true },
      timeoutMs: 5_000,
    })).json;
    assert(
      v017Wait?.satisfied === true,
      `Check 48a: expected browser_wait(kind: "text", text: "Last execution") satisfied=true, got: ${JSON.stringify(v017Wait)}`,
    );
    const v017ShadowText = await readPageText(mcp, redTabId, activeRedSession);
    assert(
      v017ShadowText.includes('scratchpad') &&
        v017ShadowText.includes('scratchpad-shadow') &&
        v017ShadowText.includes('GPU') &&
        v017ShadowText.includes('Last execution'),
      `Check 48a: expected browser_read_text to pierce open-shadow table, got: ${JSON.stringify(v017ShadowText.slice(0, 600))}`,
    );
    const v017ModalSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
      compact: true,
      interactiveOnly: true,
    })).json;
    const v017ModalRefs = parseCompactRefLines(v017ModalSnap);
    const v017LightTermRefs = v017ModalRefs.filter(
      (r) => r.role.toLowerCase() === 'button' && r.name.toLowerCase() === 'terminate scratchpad',
    );
    const v017ShadowTermRefs = v017ModalRefs.filter(
      (r) =>
        r.role.toLowerCase() === 'button' &&
        r.name.toLowerCase() === 'terminate scratchpad shadow',
    );
    assert(
      v017LightTermRefs.length === 1,
      `Check 48a: expected exactly 1 @eN ref for light-DOM Terminate scratchpad icon button, got ${v017LightTermRefs.length}, content=${JSON.stringify(String(v017ModalSnap?.content?.content || '').slice(0, 1200))}`,
    );
    assert(
      v017ShadowTermRefs.length === 1,
      `Check 48a: expected exactly 1 @eN ref for shadow-nested Terminate scratchpad shadow icon button (no duplicate host ref), got ${v017ShadowTermRefs.length}, content=${JSON.stringify(String(v017ModalSnap?.content?.content || '').slice(0, 1200))}`,
    );
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017ModalSnap, v017LightTermRefs[0]),
      includeSnapshot: false,
    });
    const v017AfterLightTerm = await readPageText(mcp, redTabId, activeRedSession);
    assert(
      v017AfterLightTerm.includes('SESSION_TERMINATED=true'),
      `Check 48a: expected SESSION_TERMINATED=true after clicking light-DOM terminate ref, got: ${JSON.stringify(v017AfterLightTerm.slice(0, 600))}`,
    );
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017ModalSnap, v017ShadowTermRefs[0]),
      includeSnapshot: false,
    });
    const v017AfterShadowTerm = await readPageText(mcp, redTabId, activeRedSession);
    assert(
      v017AfterShadowTerm.includes('SHADOW_SESSION_TERMINATED=true'),
      `Check 48a: expected SHADOW_SESSION_TERMINATED=true after clicking shadow-nested terminate ref, got: ${JSON.stringify(v017AfterShadowTerm.slice(0, 600))}`,
    );

    // (48a budget variant) Primary AX nodes exhaust inline budget before open-shadow modal.
    // Assert directly on delta.snapshot (not only a follow-up standalone snapshot) that
    // the fallback contract holds and the modal / Terminate action is retained.
    const v017BudgetNav = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v017-colab-sim?mode=budget`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    const v017BudgetManageRef = findCompactRefByName(
      v017BudgetNav?.delta?.snapshot,
      'Manage sessions',
      { role: 'button' },
    );
    assert(v017BudgetManageRef, `Check 48a (budget): missing Manage sessions button ref`);
    const v017BudgetClickRes = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017BudgetNav.delta.snapshot, v017BudgetManageRef),
      includeSnapshot: true,
    });
    const v017BudgetClick = v017BudgetClickRes.json;
    const v017BudgetDeltaSnap = v017BudgetClick?.delta?.snapshot;
    assert(
      v017BudgetDeltaSnap &&
        v017BudgetClick?.delta?.snapshotSkippedReason === undefined,
      `Check 48a (budget): expected inline delta.snapshot on budget-exhausted fixture, got: ${JSON.stringify(v017BudgetClick?.delta)}`,
    );
    assert(
      Array.isArray(v017BudgetDeltaSnap.refs) && v017BudgetDeltaSnap.refs.length === 0,
      `Check 48a (budget): expected refs=[] on inline fallback delta.snapshot`,
    );
    assert(
      v017BudgetDeltaSnap.truncated === true,
      `Check 48a (budget): expected truncated=true on 220-node budget-exhausted inline delta.snapshot`,
    );
    const v017BudgetRawBytes = Buffer.byteLength(JSON.stringify(v017BudgetClickRes.raw), 'utf8');
    assert(
      v017BudgetRawBytes <= 10_240,
      `Check 48a (budget): expected inline response <= 10240 B .raw, got ${v017BudgetRawBytes} B`,
    );
    const v017BudgetInlineText = String(v017BudgetDeltaSnap.content?.content || '');
    assert(
      v017BudgetInlineText.includes('Active sessions'),
      `Check 48a (budget): expected delta.snapshot to retain Active sessions modal under AX budget exhaustion, content=${JSON.stringify(v017BudgetInlineText.slice(0, 1200))}`,
    );
    assert(
      v017BudgetInlineText.includes('Last execution'),
      `Check 48a (budget): expected deterministically populated delta.snapshot to include "Last execution" (not "Loading sessions"), content=${JSON.stringify(v017BudgetInlineText.slice(0, 1200))}`,
    );
    const hasExactButtonName = (text, label) => {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const matches = text.match(
        new RegExp(`^[ \\t]*\\[@e\\d+\\][ \\t]+button[ \\t]+"${escaped}"(?:[ \\t]|$)`, 'gim'),
      );
      return (matches?.length ?? 0) === 1;
    };
    assert(
      hasExactButtonName(v017BudgetInlineText, 'Terminate scratchpad') &&
        hasExactButtonName(v017BudgetInlineText, 'Terminate scratchpad shadow'),
      `Check 48a (budget): expected populated delta.snapshot to retain exactly one [@eN] button line each for "Terminate scratchpad" and "Terminate scratchpad shadow", content=${JSON.stringify(v017BudgetInlineText.slice(0, 1200))}`,
    );
    const v017BudgetWait = (await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'Last execution', present: true },
      timeoutMs: 5_000,
    })).json;
    assert(
      v017BudgetWait?.satisfied === true,
      `Check 48a (budget): expected browser_wait(kind: "text", text: "Last execution") satisfied=true`,
    );
    const v017BudgetText = await readPageText(mcp, redTabId, activeRedSession);
    assert(
      v017BudgetText.includes('scratchpad') &&
        v017BudgetText.includes('scratchpad-shadow') &&
        v017BudgetText.includes('Last execution'),
      `Check 48a (budget): expected browser_read_text to pierce open-shadow table after AX budget exhaustion`,
    );
    const v017BudgetSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
      compact: true,
      interactiveOnly: true,
    })).json;
    const v017BudgetRefs = parseCompactRefLines(v017BudgetSnap);
    const v017BudgetLightTermRefs = v017BudgetRefs.filter(
      (r) => r.role.toLowerCase() === 'button' && r.name.toLowerCase() === 'terminate scratchpad',
    );
    const v017BudgetShadowTermRefs = v017BudgetRefs.filter(
      (r) =>
        r.role.toLowerCase() === 'button' &&
        r.name.toLowerCase() === 'terminate scratchpad shadow',
    );
    assert(
      v017BudgetLightTermRefs.length === 1 && v017BudgetShadowTermRefs.length === 1,
      `Check 48a (budget): expected exactly 1 light-DOM and 1 shadow-nested Terminate ref, got light=${v017BudgetLightTermRefs.length} shadow=${v017BudgetShadowTermRefs.length}`,
    );
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017BudgetSnap, v017BudgetLightTermRefs[0]),
      includeSnapshot: false,
    });
    const v017BudgetAfterLightTerm = await readPageText(mcp, redTabId, activeRedSession);
    assert(
      v017BudgetAfterLightTerm.includes('SESSION_TERMINATED=true'),
      `Check 48a (budget): expected SESSION_TERMINATED=true after clicking light-DOM terminate ref`,
    );
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017BudgetSnap, v017BudgetShadowTermRefs[0]),
      includeSnapshot: false,
    });
    const v017BudgetAfterShadowTerm = await readPageText(mcp, redTabId, activeRedSession);
    assert(
      v017BudgetAfterShadowTerm.includes('SHADOW_SESSION_TERMINATED=true'),
      `Check 48a (budget): expected SHADOW_SESSION_TERMINATED=true after clicking shadow-nested terminate ref`,
    );

    // (48b) Open "Failed to assign a backend" alertdialog preserves modal header,
    // heading line, and StaticText body under interactiveOnly: true with @eN refs
    // assigned EXCLUSIVELY to More info, Cancel, and Connect inside the alertdialog.
    const v017ErrNav = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v017-colab-sim`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    const v017TriggerErrRef = findCompactRefByName(
      v017ErrNav?.delta?.snapshot,
      'Trigger Backend Error',
      { role: 'button' },
    );
    assert(v017TriggerErrRef, `Check 48b: missing Trigger Backend Error button ref`);
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017ErrNav.delta.snapshot, v017TriggerErrRef),
      includeSnapshot: false,
    });
    const v017ErrSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
      compact: true,
      interactiveOnly: true,
    })).json;
    const v017ErrContent = String(v017ErrSnap?.content?.content || '');
    const v017ErrLines = v017ErrContent.split(/\r?\n/);
    const v017AlertStartIdx = v017ErrLines.findIndex((line) =>
      /^\s*(?:\[@e\d+\]\s+)?alertdialog\b/.test(line),
    );
    assert(
      v017AlertStartIdx !== -1,
      `Check 48b: expected alertdialog modal header line under interactiveOnly=true, content=${JSON.stringify(v017ErrContent)}`,
    );
    const v017AlertIndent = (v017ErrLines[v017AlertStartIdx].match(/^\s*/) || [''])[0].length;
    const v017AlertLines = [v017ErrLines[v017AlertStartIdx]];
    for (let i = v017AlertStartIdx + 1; i < v017ErrLines.length; i += 1) {
      const line = v017ErrLines[i];
      if (!line.trim()) continue;
      const indent = (line.match(/^\s*/) || [''])[0].length;
      if (indent <= v017AlertIndent) break;
      v017AlertLines.push(line);
    }
    assert(
      !/^\s*\[@e\d+\]/.test(v017AlertLines[0]) &&
        v017AlertLines[0].includes('Failed to assign a backend'),
      `Check 48b: expected non-ref alertdialog header containing "Failed to assign a backend", got=${JSON.stringify(v017AlertLines[0])}`,
    );
    assert(
      v017AlertLines.some(
        (line) =>
          !/^\s*\[@e\d+\]/.test(line) &&
          /^\s*heading\s+"[^"]*Failed to assign a backend[^"]*"/.test(line),
      ),
      `Check 48b: expected non-ref heading line "Failed to assign a backend" inside alertdialog, block=${JSON.stringify(v017AlertLines)}`,
    );
    assert(
      v017AlertLines.some(
        (line) =>
          !/^\s*\[@e\d+\]/.test(line) &&
          /^\s*StaticText\s+"[^"]*No backend with GPU available[^"]*"/.test(line),
      ),
      `Check 48b: expected non-ref StaticText line "No backend with GPU available" inside alertdialog, block=${JSON.stringify(v017AlertLines)}`,
    );
    assert(
      !v017AlertLines.some(
        (line) =>
          /^\s*\[@e\d+\]\s+(?:alertdialog|heading|StaticText)\b/.test(line),
      ),
      `Check 48b: alertdialog/heading/StaticText lines must never receive @eN refs, block=${JSON.stringify(v017AlertLines)}`,
    );
    const v017AlertRefLines = parseCompactRefLines({
      ...v017ErrSnap,
      content: { ...v017ErrSnap.content, content: v017AlertLines.join('\n') },
    });
    const v017AlertRefSummary = v017AlertRefLines
      .map((r) => `${r.role}:${r.name}`)
      .sort();
    assert(
      JSON.stringify(v017AlertRefSummary) ===
        JSON.stringify(['button:Cancel', 'button:Connect', 'button:More info']),
      `Check 48b: expected exclusive 3 @eN refs (More info, Cancel, Connect) inside alertdialog, got=${JSON.stringify(v017AlertRefSummary)}, block=${JSON.stringify(v017AlertLines)}`,
    );
    const v017CancelRef = v017AlertRefLines.find(
      (r) => r.role === 'button' && r.name === 'Cancel',
    );
    assert(v017CancelRef, `Check 48b: missing Cancel button ref inside alertdialog`);
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017ErrSnap, v017CancelRef),
      includeSnapshot: false,
    });

    // (48c) Six 350-char Editor content textareas cap inline value="..." at
    // 80 Unicode code points + '…' (81 code points), set truncated === true,
    // stay <= 10,240 B .raw, and retain button "L4 (Python 3)".
    const v017CapClickBase = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
      compact: true,
      interactiveOnly: true,
    })).json;
    const v017RefreshRef = findCompactRefByName(
      v017CapClickBase,
      'Refresh Status',
      { role: 'button' },
    );
    assert(v017RefreshRef, `Check 48c: missing Refresh Status button ref`);
    const v017CapRes = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017CapClickBase, v017RefreshRef),
      includeSnapshot: true,
    });
    const v017CapSnap = v017CapRes.json?.delta?.snapshot;
    assert(
      v017CapSnap && v017CapRes.json?.delta?.snapshotSkippedReason === undefined,
      `Check 48c: expected inline delta.snapshot, got: ${JSON.stringify(v017CapRes.json?.delta)}`,
    );
    assert(
      v017CapSnap.truncated === true,
      `Check 48c: expected truncated === true when inline value previews are capped, got: ${JSON.stringify(v017CapSnap.truncated)}`,
    );
    const v017CapRawBytes = Buffer.byteLength(JSON.stringify(v017CapRes.raw), 'utf8');
    assert(
      v017CapRawBytes <= 10_240,
      `Check 48c: expected inline response <= 10240 B .raw, got ${v017CapRawBytes} B`,
    );
    const v017CapText = String(v017CapSnap.content?.content || '');
    const editorValueMatches = [
      ...v017CapText.matchAll(/\btextbox\s+"Editor content"\s+value="((?:\\.|[^"\\])*)"/g),
    ];
    assert(
      editorValueMatches.length === 6,
      `Check 48c: expected all 6 Editor content value="..." previews in delta.snapshot, got ${editorValueMatches.length}, content=${JSON.stringify(v017CapText.slice(0, 1600))}`,
    );
    let sawBoundarySurrogatePair = false;
    for (const m of editorValueMatches) {
      let decoded = m[1];
      try {
        decoded = JSON.parse(`"${m[1]}"`);
      } catch {
        // keep raw match
      }
      const codePointLen = Array.from(decoded).length;
      assert(
        codePointLen === 81 && decoded.endsWith('…'),
        `Check 48c: expected inline value preview capped at 80 code points + '…' (81 total), got len=${codePointLen} val=${JSON.stringify(decoded)}`,
      );
      assert(
        !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(decoded),
        `Check 48c: inline value preview must not contain lone UTF-16 surrogates, val=${JSON.stringify(decoded)}`,
      );
      if (decoded.endsWith('🚀🚀…')) {
        assert(
          decoded.length === 83,
          `Check 48c: expected supplementary-Unicode preview to be 83 UTF-16 code units (81 code points), got ${decoded.length} val=${JSON.stringify(decoded)}`,
        );
        sawBoundarySurrogatePair = true;
      }
    }
    assert(
      sawBoundarySurrogatePair,
      `Check 48c: expected at least one Editor content preview to end with "🚀🚀…" across the 80-code-point cap boundary`,
    );
    const v017RuntimeChip = findCompactRefByName(
      v017CapSnap,
      'L4 (Python 3)',
      { role: 'button' },
    );
    assert(
      v017RuntimeChip,
      `Check 48c: expected button "L4 (Python 3)" retained in delta.snapshot, content=${JSON.stringify(v017CapText.slice(-800))}`,
    );

    // (48d) Transient 200 ms display: none reflow on Manage sessions right before
    // browser_click on its existing @eN ref succeeds without ELEMENT_NOT_VISIBLE.
    // Note: live MCP IPC timing between the Trigger Reflow click and the Manage
    // sessions click is best-effort; wall-clock epochs from #reflow-status record
    // whether dispatch fell inside the 200 ms hide window without flaking on CI jitter.
    const v017ReflowSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
      compact: true,
      interactiveOnly: true,
    })).json;
    const v017ReflowBtnRef = findCompactRefByName(
      v017ReflowSnap,
      'Trigger Reflow',
      { role: 'button' },
    );
    const v017ReflowManageRef = findCompactRefByName(
      v017ReflowSnap,
      'Manage sessions',
      { role: 'button' },
    );
    assert(
      v017ReflowBtnRef && v017ReflowManageRef,
      `Check 48d: missing Trigger Reflow or Manage sessions ref`,
    );
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017ReflowSnap, v017ReflowBtnRef),
      includeSnapshot: false,
    });
    const v017ReflowClickSentEpoch = Date.now();
    const v017ReflowClick = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v017ReflowSnap, v017ReflowManageRef),
      includeSnapshot: false,
    })).json;
    assert(
      v017ReflowClick?.delta?.error === undefined,
      `Check 48d: expected click during 200 ms reflow to succeed without ELEMENT_NOT_VISIBLE, got: ${JSON.stringify(v017ReflowClick)}`,
    );
    const v017ReflowText = await readPageText(mcp, redTabId, activeRedSession);
    assert(
      v017ReflowText.includes('sessions_modal_open=true'),
      `Check 48d: expected sessions_modal_open=true after clicking Manage sessions across 200 ms reflow, got: ${JSON.stringify(v017ReflowText.slice(0, 600))}`,
    );
    const reflowMeta = {
      count: Number((v017ReflowText.match(/reflow_count=(\d+)/) || [])[1] || 0),
      startEpoch: Number((v017ReflowText.match(/reflow_start_epoch=(\d+)/) || [])[1] || 0),
      endEpoch: Number((v017ReflowText.match(/reflow_end_epoch=(\d+)/) || [])[1] || 0),
      durationMs: Number((v017ReflowText.match(/reflow_duration_ms=(\d+)/) || [])[1] || 0),
      clickEpoch: Number((v017ReflowText.match(/manage_click_epoch=(\d+)/) || [])[1] || 0),
      afterReflow: /manage_click_after_reflow=true/.test(v017ReflowText),
    };
    assert(
      reflowMeta.count === 1 && reflowMeta.durationMs >= 180 && reflowMeta.afterReflow,
      `Check 48d: expected 200 ms reflow to complete before click fired, got: ${JSON.stringify(reflowMeta)}`,
    );
    const v017ReflowOverlapped =
      reflowMeta.startEpoch > 0 &&
      v017ReflowClickSentEpoch >= reflowMeta.startEpoch &&
      v017ReflowClickSentEpoch < reflowMeta.endEpoch;
    const v017ReflowNote = v017ReflowOverlapped
      ? `dispatch_overlapped_hide=true, duration_ms=${reflowMeta.durationMs}`
      : `WARNING: INCONCLUSIVE for retry proof (dispatch_overlapped_hide=false; click arrived after 200 ms hide window), duration_ms=${reflowMeta.durationMs}`;
    step(
      `Check 48: v0.1.7 open-shadow dialog settle/piercing (light-DOM + shadow-nested icon button, +budget delta.snapshot), alertdialog interactiveOnly context (exclusive 3 refs), 6x 80+1 inline value cap (truncated=true, supplementary Unicode surrogate pair), and 200 ms reflow retry (${v017ReflowNote})`,
    );

    // Check 49: v0.1.8 slotted Colab modal hierarchy (MD-DIALOG#sessions-dialog[open]
    // -> DIALOG[open] + <slot name="headline|content|actions"> -> FORM[slot="content"]
    // -> COLAB-SESSIONS-DIALOG open shadow root behind >64 background shadow buttons),
    // separate populated / delayed (160 ms) / empty fixtures, COLAB-STATUS-BAR survival
    // under inline truncation, and 360 ms reflow click recovery.
    const openV018Fixture = async (fixture, label) => {
      const nav = (await mcp.callToolOk('browser_navigate', {
        tabId: redTabId,
        session: activeRedSession,
        action: 'goto',
        url: `${colorServer.origin}/v018-colab-slotted-sim?fixture=${fixture}`,
        waitUntil: 'load',
        includeSnapshot: true,
      })).json;
      const readyWait = (await mcp.callToolOk('browser_wait', {
        tabId: redTabId,
        session: activeRedSession,
        condition: {
          kind: 'text',
          text: `v0.1.8 Colab Slotted Modal Fixture (${fixture})`,
          present: true,
        },
        timeoutMs: 5_000,
      })).json;
      assert(
        readyWait?.satisfied === true,
        `${label}: expected fixture heading text before opening modal, got: ${JSON.stringify(readyWait)}`,
      );
      const manageRef = findCompactRefByName(
        nav?.delta?.snapshot,
        'Manage sessions',
        { role: 'button' },
      );
      assert(manageRef, `${label}: missing Manage sessions button ref`);
      await mcp.callToolOk('browser_click', {
        tabId: redTabId,
        session: activeRedSession,
        target: targetFromRef(nav.delta.snapshot, manageRef),
        includeSnapshot: false,
      });
    };

    const verifyV018PopulatedAndTerminate = async (label) => {
      const waitRes = (await mcp.callToolOk('browser_wait', {
        tabId: redTabId,
        session: activeRedSession,
        condition: { kind: 'text', text: 'Last execution', present: true },
        timeoutMs: 5_000,
      })).json;
      assert(
        waitRes?.satisfied === true,
        `${label}: expected browser_wait(kind: "text", text: "Last execution", present: true) satisfied=true, got: ${JSON.stringify(waitRes)}`,
      );
      const snap = (await mcp.callToolOk('browser_snapshot', {
        tabId: redTabId,
        session: activeRedSession,
        compact: true,
        interactiveOnly: true,
      })).json;
      const refs = parseCompactRefLines(snap);
      const termRefs = refs.filter(
        (r) => r.role.toLowerCase() === 'button' && r.name.toLowerCase() === 'terminate notebook-alpha',
      );
      assert(
        termRefs.length === 1,
        `${label}: expected exactly 1 @eN ref for Terminate notebook-alpha MD-ICON-BUTTON, got ${termRefs.length}, content=${JSON.stringify(String(snap?.content?.content || '').slice(0, 1200))}`,
      );
      await mcp.callToolOk('browser_click', {
        tabId: redTabId,
        session: activeRedSession,
        target: targetFromRef(snap, termRefs[0]),
        includeSnapshot: false,
      });
      const afterText = await readPageText(mcp, redTabId, activeRedSession);
      assert(
        afterText.includes('V018_SESSION_TERMINATED=true'),
        `${label}: expected V018_SESSION_TERMINATED=true after clicking terminate ref, got: ${JSON.stringify(afterText.slice(0, 600))}`,
      );
    };

    // (49a) Deterministic populated slotted modal fixture.
    await openV018Fixture('populated', 'Check 49a');
    await verifyV018PopulatedAndTerminate('Check 49a');

    // (49b) Delayed populated (160 ms) slotted modal fixture.
    await openV018Fixture('delayed', 'Check 49b');
    await verifyV018PopulatedAndTerminate('Check 49b');

    // (49c) Empty slotted modal fixture.
    await openV018Fixture('empty', 'Check 49c');
    const v018EmptyWait = (await mcp.callToolOk('browser_wait', {
      tabId: redTabId,
      session: activeRedSession,
      condition: { kind: 'text', text: 'Last execution', present: true },
      timeoutMs: 1_200,
    })).json;
    assert(
      v018EmptyWait?.satisfied === false,
      `Check 49c: expected browser_wait(kind: "text", text: "Last execution", present: true) satisfied=false on empty fixture, got: ${JSON.stringify(v018EmptyWait)}`,
    );
    const v018EmptySnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
      compact: true,
      interactiveOnly: true,
    })).json;
    const v018EmptyContent = String(v018EmptySnap?.content?.content || '');
    assert(
      v018EmptyContent.includes('No active sessions.'),
      `Check 49c: expected empty modal message "No active sessions." in compact interactive snapshot, content=${JSON.stringify(v018EmptyContent.slice(0, 1200))}`,
    );
    const v018EmptyTermRefs = parseCompactRefLines(v018EmptySnap).filter(
      (r) => r.role.toLowerCase() === 'button' && r.name.toLowerCase().includes('terminate'),
    );
    assert(
      v018EmptyTermRefs.length === 0,
      `Check 49c: expected zero terminate refs on empty modal fixture, got ${v018EmptyTermRefs.length}`,
    );

    // (49d) COLAB-STATUS-BAR (role="region", aria-label="Runtime status bar")
    // survives inline snapshot truncation behind 120 filler rows + 80 shadow buttons.
    const v018StatusNav = (await mcp.callToolOk('browser_navigate', {
      tabId: redTabId,
      session: activeRedSession,
      action: 'goto',
      url: `${colorServer.origin}/v018-colab-slotted-sim?fixture=populated`,
      waitUntil: 'load',
      includeSnapshot: true,
    })).json;
    const v018RefreshRef = findCompactRefByName(
      v018StatusNav?.delta?.snapshot,
      'Refresh Status',
      { role: 'button' },
    );
    assert(v018RefreshRef, `Check 49d: missing Refresh Status button ref`);
    const v018StatusClickRes = await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v018StatusNav.delta.snapshot, v018RefreshRef),
      includeSnapshot: true,
    });
    const v018StatusSnap = v018StatusClickRes.json?.delta?.snapshot;
    assert(
      v018StatusSnap && v018StatusClickRes.json?.delta?.snapshotSkippedReason === undefined,
      `Check 49d: expected inline delta.snapshot, got: ${JSON.stringify(v018StatusClickRes.json?.delta)}`,
    );
    assert(
      v018StatusSnap.truncated === true,
      `Check 49d: expected truncated === true on 120-cell + 80-shadow-button fixture, got: ${JSON.stringify(v018StatusSnap.truncated)}`,
    );
    const v018StatusRawBytes = Buffer.byteLength(JSON.stringify(v018StatusClickRes.raw), 'utf8');
    assert(
      v018StatusRawBytes <= 10_240,
      `Check 49d: expected inline response <= 10240 B .raw, got ${v018StatusRawBytes} B`,
    );
    const v018StatusText = String(v018StatusSnap.content?.content || '');
    assert(
      v018StatusText.includes('Runtime status bar'),
      `Check 49d: expected "Runtime status bar" landmark retained under inline truncation, content=${JSON.stringify(v018StatusText.slice(-800))}`,
    );
    const v018RuntimeChip = findCompactRefByName(
      v018StatusSnap,
      'L4 (Python 3)',
      { role: 'button' },
    );
    assert(
      v018RuntimeChip,
      `Check 49d: expected button "L4 (Python 3)" retained inside COLAB-STATUS-BAR under inline truncation, content=${JSON.stringify(v018StatusText.slice(-800))}`,
    );

    // (49e) 360 ms transient display: none reflow click recovery (within v0.1.8
    // 500 ms visibility retry budget, beyond v0.1.7 280 ms cap).
    const v018ReflowSnap = (await mcp.callToolOk('browser_snapshot', {
      tabId: redTabId,
      session: activeRedSession,
      compact: true,
      interactiveOnly: true,
    })).json;
    const v018ReflowBtnRef = findCompactRefByName(
      v018ReflowSnap,
      'Trigger 360ms Reflow',
      { role: 'button' },
    );
    const v018ReflowManageRef = findCompactRefByName(
      v018ReflowSnap,
      'Manage sessions',
      { role: 'button' },
    );
    assert(
      v018ReflowBtnRef && v018ReflowManageRef,
      `Check 49e: missing Trigger 360ms Reflow or Manage sessions ref`,
    );
    await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v018ReflowSnap, v018ReflowBtnRef),
      includeSnapshot: false,
    });
    const v018ReflowClickSentEpoch = Date.now();
    const v018ReflowClick = (await mcp.callToolOk('browser_click', {
      tabId: redTabId,
      session: activeRedSession,
      target: targetFromRef(v018ReflowSnap, v018ReflowManageRef),
      includeSnapshot: false,
    })).json;
    assert(
      v018ReflowClick?.delta?.error === undefined,
      `Check 49e: expected click during 360 ms reflow to succeed without ELEMENT_NOT_VISIBLE, got: ${JSON.stringify(v018ReflowClick)}`,
    );
    const v018ReflowText = await readPageText(mcp, redTabId, activeRedSession);
    assert(
      v018ReflowText.includes('v018_sessions_modal_open=true'),
      `Check 49e: expected v018_sessions_modal_open=true after clicking Manage sessions across 360 ms reflow, got: ${JSON.stringify(v018ReflowText.slice(0, 600))}`,
    );
    const v018ReflowMeta = {
      count: Number((v018ReflowText.match(/reflow_count=(\d+)/) || [])[1] || 0),
      startEpoch: Number((v018ReflowText.match(/reflow_start_epoch=(\d+)/) || [])[1] || 0),
      endEpoch: Number((v018ReflowText.match(/reflow_end_epoch=(\d+)/) || [])[1] || 0),
      durationMs: Number((v018ReflowText.match(/reflow_duration_ms=(\d+)/) || [])[1] || 0),
      clickEpoch: Number((v018ReflowText.match(/manage_click_epoch=(\d+)/) || [])[1] || 0),
      afterReflow: /manage_click_after_reflow=true/.test(v018ReflowText),
    };
    assert(
      v018ReflowMeta.count === 1 && v018ReflowMeta.durationMs >= 330 && v018ReflowMeta.afterReflow,
      `Check 49e: expected 360 ms reflow to complete before click fired, got: ${JSON.stringify(v018ReflowMeta)}`,
    );
    const v018ReflowOverlapped =
      v018ReflowMeta.startEpoch > 0 &&
      v018ReflowClickSentEpoch >= v018ReflowMeta.startEpoch &&
      v018ReflowClickSentEpoch < v018ReflowMeta.endEpoch;
    const v018ReflowNote = v018ReflowOverlapped
      ? `dispatch_overlapped_hide=true, duration_ms=${v018ReflowMeta.durationMs}`
      : `WARNING: INCONCLUSIVE for retry proof (dispatch_overlapped_hide=false; click arrived after 360 ms hide window), duration_ms=${v018ReflowMeta.durationMs}`;
    step(
      `Check 49: v0.1.8 slotted Colab modal hierarchy (populated, 160 ms delayed, empty behind 80 shadow buttons), COLAB-STATUS-BAR survival under inline truncation, and 360 ms reflow retry (${v018ReflowNote})`,
    );

    // Release primary tab cleanly.
    const redRelease = await mcp.callToolOk('browser_tab_release', {
      tabId: redTabId,
      session: activeRedSession,
      closeTab: true,
    });
    assert(redRelease.json?.released === true, `expected red tab released: ${redRelease.text}`);
    step('cleanup release of leased RED tab');

    summaryPayload = {
      status: 'pass',
      checksPassed: passed.length,
      browserBinary: discovery.binary,
      browserKind,
      remoteDebuggingPortUsed: false,
      hostGenerationBefore: String(prevGen),
      hostGenerationAfter: String(hostAfter2.hostGeneration),
    };
    process.exitCode = 0;
  } finally {
    try {
      await cleanup();
    } finally {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
  }
  if (summaryPayload) {
    console.log(JSON.stringify(summaryPayload, null, 2));
  }
}

await main();
