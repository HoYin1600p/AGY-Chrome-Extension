import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from './fixture-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.join(__dirname, 'spike-ext');

const EXPECTED_SPIKE_IDS = [
  'oopif_flattened_session',
  'two_lane_dialogs',
  'worker_offscreen_canvas',
  'sw_state_reconciliation_simulated',
];

const EXPECTED_DIALOG_BTN_IDS = [
  'btn-alert',
  'btn-confirm',
  'btn-prompt',
  'oopif-alert-btn',
];

function parseArgs(argv) {
  const opts = {
    selfTest: false,
    headed: false,
    requireBrowser: false,
    timeoutMs: 30000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-test') {
      opts.selfTest = true;
    } else if (arg === '--headed') {
      opts.headed = true;
    } else if (arg === '--require-browser') {
      opts.requireBrowser = true;
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        opts.timeoutMs = parsed;
      }
      i += 1;
    }
  }
  return opts;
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
      if (firstLine && isFile(firstLine.trim()) && !isHeadlessShellName(path.basename(firstLine.trim()))) {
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
  // 1. Explicit override via AGY_CFT_BIN.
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
        error: 'AGY_CFT_BIN points to chrome-headless-shell, which does not support full MV3 extensions/CDP spikes. Use Chrome for Testing, Chromium, or Brave.',
        brandedChromeFound: false,
      };
    }
    return {
      binary: envBin,
      source: 'AGY_CFT_BIN',
      brandedChromeFound: false,
    };
  }

  // 2. PATH lookup for --load-extension-capable full browsers (exclude branded google-chrome and headless-shell).
  const pathCandidates = process.platform === 'win32'
    ? ['chromium.exe', 'brave.exe']
    : ['chromium', 'chromium-browser', 'brave', 'brave-browser'];

  const fromPath = findOnPath(pathCandidates);
  if (fromPath) {
    return {
      binary: fromPath,
      source: 'PATH',
      brandedChromeFound: false,
    };
  }

  // 3. Common CfT / Playwright / Puppeteer / Chromium / Brave install locations (headless-shell excluded).
  const home = os.homedir();
  const exeNames = process.platform === 'win32'
    ? ['chrome.exe', 'brave.exe']
    : ['chrome', 'chromium', 'Brave Browser'];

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
      path.join(programFilesX86, 'BraveSoftware', 'Brave-Browser', 'Application')
    );
  } else if (process.platform === 'darwin') {
    cacheRoots.push(
      path.join(home, '.cache', 'puppeteer', 'chrome'),
      path.join(home, 'Library', 'Caches', 'ms-playwright'),
      '/Applications/Chromium.app/Contents/MacOS',
      '/Applications/Brave Browser.app/Contents/MacOS'
    );
  } else {
    cacheRoots.push(
      path.join(home, '.cache', 'puppeteer', 'chrome'),
      path.join(home, '.cache', 'ms-playwright'),
      '/usr/lib/chromium',
      '/usr/lib/chromium-browser',
      '/opt/brave.com/brave'
    );
  }

  for (const root of cacheRoots) {
    const found = scanChildExecutables(root, 4, exeNames);
    if (found) {
      return {
        binary: found,
        source: 'cache',
        brandedChromeFound: false,
      };
    }
  }

  // 4. Detect branded Google Chrome solely to report the Chrome 137+ --load-extension caveat.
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

  return {
    binary: null,
    source: null,
    brandedChromeFound,
  };
}

function validateSpikeEvidence(id, detail) {
  const errors = [];
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
    return [`Spike ${id} is missing evidence detail object`];
  }

  if (id === 'oopif_flattened_session') {
    if (detail.sessionIdPresent !== true) errors.push('oopif_flattened_session: sessionIdPresent !== true');
    if (detail.isTrusted !== true) errors.push('oopif_flattened_session: isTrusted !== true');
    if (detail.parentReceivedClickMessage !== true) errors.push('oopif_flattened_session: parentReceivedClickMessage !== true');
  } else if (id === 'two_lane_dialogs') {
    if (!Array.isArray(detail.handleErrors) || detail.handleErrors.length !== 0) {
      errors.push('two_lane_dialogs: handleErrors must be an empty array');
    }
    if (!Array.isArray(detail.results)) {
      errors.push('two_lane_dialogs: results must be an array');
    } else {
      const seenBtnIds = new Set();
      for (const entry of detail.results) {
        const btnId = entry?.btnId;
        if (typeof btnId !== 'string' || btnId.length === 0) {
          errors.push('two_lane_dialogs: result entry missing string btnId');
          continue;
        }
        if (!EXPECTED_DIALOG_BTN_IDS.includes(btnId)) {
          errors.push(`two_lane_dialogs: unexpected dialog case: ${btnId}`);
        }
        if (seenBtnIds.has(btnId)) {
          errors.push(`two_lane_dialogs: duplicate btnId in results: ${btnId}`);
        }
        seenBtnIds.add(btnId);
        if (entry.ok !== true || entry.handledOk !== true) {
          errors.push(`two_lane_dialogs: ${btnId} must have ok === true && handledOk === true`);
        }
      }
      if (detail.results.length !== EXPECTED_DIALOG_BTN_IDS.length) {
        errors.push(
          `two_lane_dialogs: expected exactly ${EXPECTED_DIALOG_BTN_IDS.length} dialog results, got ${detail.results.length}`
        );
      }
      for (const expectedBtnId of EXPECTED_DIALOG_BTN_IDS) {
        if (!seenBtnIds.has(expectedBtnId)) {
          errors.push(`two_lane_dialogs: missing expected dialog case: ${expectedBtnId}`);
        }
      }
    }
  } else if (id === 'worker_offscreen_canvas') {
    if (detail.dimensionsMatch !== true) errors.push('worker_offscreen_canvas: dimensionsMatch !== true');
    if (detail.hasJpegMagic !== true) errors.push('worker_offscreen_canvas: hasJpegMagic !== true');
    if (detail.nonBlank !== true) errors.push('worker_offscreen_canvas: nonBlank !== true');
  } else if (id === 'sw_state_reconciliation_simulated') {
    if (detail.exactUrlMatch !== true) errors.push('sw_state_reconciliation_simulated: exactUrlMatch !== true');
    if (detail.matchedAttachedPageTarget !== true) errors.push('sw_state_reconciliation_simulated: matchedAttachedPageTarget !== true');
    if (detail.postReconcileCommandable !== true) errors.push('sw_state_reconciliation_simulated: postReconcileCommandable !== true');
  }

  return errors;
}

export function validateSpikeReport(report, expectedRunId) {
  const errors = [];
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { valid: false, errors: ['Report is not a JSON object'] };
  }
  if (report.runId !== expectedRunId) {
    errors.push(`Expected runId=${expectedRunId}, got ${String(report.runId)}`);
  }
  if (report.ok !== true) {
    errors.push(`Expected report.ok === true, got ${String(report.ok)}`);
  }
  if (!Array.isArray(report.spikes)) {
    errors.push('Report is missing spikes array');
    return { valid: false, errors };
  }

  const seen = new Set();
  for (const spike of report.spikes) {
    const id = spike?.id;
    if (typeof id !== 'string' || id.length === 0) {
      errors.push('Encountered spike entry without string id');
      continue;
    }
    if (seen.has(id)) {
      errors.push(`Duplicate spike id in report: ${id}`);
    }
    seen.add(id);
    if (!EXPECTED_SPIKE_IDS.includes(id)) {
      errors.push(`Unexpected spike id in report: ${id}`);
    }
    if (spike.status !== 'pass') {
      errors.push(`Spike ${id} did not pass (status=${String(spike.status)})`);
    } else {
      errors.push(...validateSpikeEvidence(id, spike.detail));
    }
  }

  for (const expectedId of EXPECTED_SPIKE_IDS) {
    if (!seen.has(expectedId)) {
      errors.push(`Missing expected spike id in report: ${expectedId}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

async function verifyFixtureRoutes(fixture, runSecuritySelfChecks) {
  const checks = [
    { origin: fixture.originA, path: '/health', expect: '"ok": true' },
    { origin: fixture.originB, path: '/health', expect: '"ok": true' },
    { origin: fixture.originA, path: '/', expect: 'M0 CDP Fixture Server' },
    { origin: fixture.originA, path: '/oopif.html', expect: fixture.originB },
    { origin: fixture.originB, path: '/frame.html', expect: 'oopif-btn' },
    { origin: fixture.originA, path: '/dialogs.html', expect: 'btn-prompt' },
    { origin: fixture.originA, path: '/shadow-and-forms.html', expect: 'closed-shadow-host' },
    { origin: fixture.originA, path: '/canvas-check.html', expect: 'canvas-pattern' },
    { origin: fixture.originA, path: '/__spike_start', expect: 'M0 CDP Spike Runner' },
  ];

  const results = [];
  for (const check of checks) {
    const url = `${check.origin}${check.path}`;
    const res = await fetch(url);
    const body = await res.text();
    const ok = res.status === 200 && body.includes(check.expect);
    results.push({ url, status: res.status, ok });
    if (!ok) {
      throw new Error(`Fixture check failed for ${url} (status=${res.status})`);
    }
  }

  if (!runSecuritySelfChecks) {
    return { results, securityChecks: null };
  }

  const selfTestRunId = crypto.randomUUID();
  fixture.setExpectedRunId(selfTestRunId);

  // 1. originB must reject /__spike_report.
  const originBPost = await fetch(`${fixture.originB}/__spike_report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ok: true, runId: selfTestRunId }),
  });
  if (originBPost.status !== 403 && originBPost.status !== 404) {
    throw new Error(`Expected originB POST /__spike_report rejection (403/404), got ${originBPost.status}`);
  }

  // 2. originA must reject mismatched or missing runId.
  const mismatchPost = await fetch(`${fixture.originA}/__spike_report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ok: true }),
  });
  if (mismatchPost.status !== 400) {
    throw new Error(`Expected originA POST /__spike_report without runId to return 400, got ${mismatchPost.status}`);
  }

  // 3. Report validator must reject bare { ok: true } without matching runId and all 4 spikes.
  const bareValidation = validateSpikeReport({ ok: true }, selfTestRunId);
  if (bareValidation.valid) {
    throw new Error('validateSpikeReport erroneously accepted bare { ok: true }');
  }

  // 4. Valid synthetic report must pass HTTP storage and report validation (including evidence fields).
  const validDetails = {
    oopif_flattened_session: {
      sessionIdPresent: true,
      isTrusted: true,
      parentReceivedClickMessage: true,
    },
    two_lane_dialogs: {
      handleErrors: [],
      results: [
        { btnId: 'btn-alert', ok: true, handledOk: true },
        { btnId: 'btn-confirm', ok: true, handledOk: true },
        { btnId: 'btn-prompt', ok: true, handledOk: true },
        { btnId: 'oopif-alert-btn', ok: true, handledOk: true },
      ],
    },
    worker_offscreen_canvas: {
      dimensionsMatch: true,
      hasJpegMagic: true,
      nonBlank: true,
    },
    sw_state_reconciliation_simulated: {
      exactUrlMatch: true,
      matchedAttachedPageTarget: true,
      postReconcileCommandable: true,
    },
  };

  // 4a. Passing status with missing/false essential evidence (isTrusted: false) must be REJECTED.
  const untrustedOopifReport = {
    ok: true,
    runId: selfTestRunId,
    timestamp: new Date().toISOString(),
    spikes: EXPECTED_SPIKE_IDS.map((id) => ({
      id,
      status: 'pass',
      detail: id === 'oopif_flattened_session'
        ? { ...validDetails[id], isTrusted: false }
        : validDetails[id],
    })),
  };
  const untrustedValidation = validateSpikeReport(untrustedOopifReport, selfTestRunId);
  if (untrustedValidation.valid) {
    throw new Error('validateSpikeReport erroneously accepted oopif_flattened_session with isTrusted: false');
  }

  // 4b. Duplicate dialog btnId entries (e.g., 4× btn-alert) must be REJECTED.
  const duplicateDialogReport = {
    ok: true,
    runId: selfTestRunId,
    timestamp: new Date().toISOString(),
    spikes: EXPECTED_SPIKE_IDS.map((id) => ({
      id,
      status: 'pass',
      detail: id === 'two_lane_dialogs'
        ? {
            handleErrors: [],
            results: [
              { btnId: 'btn-alert', ok: true, handledOk: true },
              { btnId: 'btn-alert', ok: true, handledOk: true },
              { btnId: 'btn-alert', ok: true, handledOk: true },
              { btnId: 'btn-alert', ok: true, handledOk: true },
            ],
          }
        : validDetails[id],
    })),
  };
  const duplicateDialogValidation = validateSpikeReport(duplicateDialogReport, selfTestRunId);
  if (duplicateDialogValidation.valid) {
    throw new Error('validateSpikeReport erroneously accepted 4 duplicate btn-alert entries');
  }

  // 4c. Verify waitForReport cancellation clears timer cleanly.
  const cancelController = new AbortController();
  const cancelledWait = fixture.waitForReport(30000, cancelController.signal).then(
    () => {
      throw new Error('waitForReport should have rejected on abort');
    },
    (err) => ({ cancelled: true, message: err instanceof Error ? err.message : String(err) })
  );
  cancelController.abort();
  const cancelOutcome = await cancelledWait;
  if (!cancelOutcome.cancelled) {
    throw new Error('waitForReport abort cancellation check failed');
  }

  // 4d. Verify extra unknown 5th dialog case is REJECTED (exact 4-case set equality).
  const extraDialogReport = {
    ok: true,
    runId: selfTestRunId,
    timestamp: new Date().toISOString(),
    spikes: EXPECTED_SPIKE_IDS.map((id) => ({
      id,
      status: 'pass',
      detail: id === 'two_lane_dialogs'
        ? {
            handleErrors: [],
            results: [
              ...validDetails.two_lane_dialogs.results,
              { btnId: 'btn-unknown-extra', ok: true, handledOk: true },
            ],
          }
        : validDetails[id],
    })),
  };
  const extraDialogValidation = validateSpikeReport(extraDialogReport, selfTestRunId);
  if (extraDialogValidation.valid) {
    throw new Error('validateSpikeReport erroneously accepted 5-entry dialog results with unknown btnId');
  }

  // 4e. Verify fixture.close() cancels and settles pending waiters cleanly with no leaked timer,
  // and post-close waitForReport() rejects immediately without registering a timer.
  const tempFixture = await startFixtureServer();
  const closedWait = tempFixture.waitForReport(30000).then(
    () => {
      throw new Error('waitForReport should have rejected when fixture closed');
    },
    (err) => ({ cancelled: true, message: err instanceof Error ? err.message : String(err) })
  );
  await tempFixture.close();
  const closeCancelOutcome = await closedWait;
  if (!closeCancelOutcome.cancelled || !closeCancelOutcome.message.includes('closed')) {
    throw new Error(`fixture.close() waiter cancellation check failed: ${JSON.stringify(closeCancelOutcome)}`);
  }
  const postCloseWaitOutcome = await tempFixture.waitForReport(30000).then(
    () => {
      throw new Error('post-close waitForReport should have rejected immediately');
    },
    (err) => ({ rejected: true, message: err instanceof Error ? err.message : String(err) })
  );
  if (!postCloseWaitOutcome.rejected || !postCloseWaitOutcome.message.includes('closed')) {
    throw new Error(`post-close waitForReport check failed: ${JSON.stringify(postCloseWaitOutcome)}`);
  }

  const validReport = {
    ok: true,
    runId: selfTestRunId,
    timestamp: new Date().toISOString(),
    spikes: EXPECTED_SPIKE_IDS.map((id) => ({ id, status: 'pass', detail: validDetails[id] })),
  };
  const postRes = await fetch(`${fixture.originA}/__spike_report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(validReport),
  });
  if (postRes.status !== 200) {
    throw new Error(`POST /__spike_report failed with status ${postRes.status}`);
  }
  const stored = fixture.getLastReport();
  const storedValidation = validateSpikeReport(stored, selfTestRunId);
  if (!storedValidation.valid) {
    throw new Error(`Valid self-test report failed validation: ${storedValidation.errors.join('; ')}`);
  }

  fixture.resetReport();
  fixture.setExpectedRunId(null);

  return {
    results,
    securityChecks: {
      originBReportRejected: originBPost.status,
      missingRunIdRejected: mismatchPost.status,
      bareOkTrueRejected: !bareValidation.valid,
      bareOkTrueErrors: bareValidation.errors,
      untrustedOopifRejected: !untrustedValidation.valid,
      untrustedOopifErrors: untrustedValidation.errors,
      duplicateDialogBtnIdsRejected: !duplicateDialogValidation.valid,
      duplicateDialogBtnIdsErrors: duplicateDialogValidation.errors,
      extraDialogBtnIdRejected: !extraDialogValidation.valid,
      extraDialogBtnIdErrors: extraDialogValidation.errors,
      waitForReportCancelClean: cancelOutcome.cancelled,
      fixtureCloseCancelsWaiters: closeCancelOutcome.cancelled,
      postCloseWaitRejectedImmediately: postCloseWaitOutcome.rejected,
      validReportAccepted: storedValidation.valid,
    },
  };
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null) {
    return;
  }
  try {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // Process already exited.
  }
}

async function runBrowserSpikes(fixture, discovery, opts, runId) {
  fixture.resetReport();
  fixture.setExpectedRunId(runId);

  const tempUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-m0-spike-'));
  const startUrl =
    `${fixture.originA}/__spike_start?autorun=1` +
    `&originA=${encodeURIComponent(fixture.originA)}` +
    `&originB=${encodeURIComponent(fixture.originB)}` +
    `&runId=${encodeURIComponent(runId)}`;

  const args = [
    `--user-data-dir=${tempUserDataDir}`,
    `--disable-extensions-except=${EXTENSION_DIR}`,
    `--load-extension=${EXTENSION_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--window-size=1280,900',
  ];

  // Intentionally NO --remote-debugging-port.
  if (!opts.headed) {
    args.push('--headless=new');
  }
  args.push(startUrl);

  const child = spawn(discovery.binary, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (chunk) => {
    if (stderrBuf.length < 4096) {
      stderrBuf += chunk.toString('utf8');
    }
  });

  let reportArrived = false;
  const waitAbort = new AbortController();
  const childFailurePromise = new Promise((_, reject) => {
    child.once('error', (err) => {
      if (!reportArrived) {
        waitAbort.abort();
        reject(new Error(`Browser process failed to spawn: ${err.message}`));
      }
    });
    child.once('exit', (code, signal) => {
      if (!reportArrived) {
        waitAbort.abort();
        const preview = stderrBuf.trim().slice(0, 500);
        reject(new Error(
          `Browser exited prematurely before posting report (code=${String(code)}, signal=${String(signal)})` +
          (preview ? `: ${preview}` : '')
        ));
      }
    });
  });

  const cleanup = () => {
    waitAbort.abort();
    killProcessTree(child);
    fixture.setExpectedRunId(null);
    try {
      fs.rmSync(tempUserDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Best-effort temp profile cleanup.
    }
  };

  const onSignal = () => {
    cleanup();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const reportPromise = fixture.waitForReport(opts.timeoutMs, waitAbort.signal).then((r) => {
    reportArrived = true;
    return r;
  });

  try {
    const report = await Promise.race([
      reportPromise,
      childFailurePromise,
    ]);
    return { report, stderrPreview: stderrBuf.trim().slice(0, 500) };
  } finally {
    waitAbort.abort();
    // Prevent unhandled rejection from the losing branch of Promise.race.
    reportPromise.catch(() => {});
    childFailurePromise.catch(() => {});
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    cleanup();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fixture = await startFixtureServer();

  try {
    const { results: fixtureChecks, securityChecks } = await verifyFixtureRoutes(fixture, opts.selfTest);

    if (opts.selfTest) {
      console.log(JSON.stringify({
        mode: 'self-test',
        status: 'pass',
        originA: fixture.originA,
        originB: fixture.originB,
        checkedRoutes: fixtureChecks.length,
        reportRoundTrip: true,
        securityChecks,
      }, null, 2));
      process.exitCode = 0;
      return;
    }

    const discovery = discoverBrowserBinary();
    if (discovery.error) {
      console.log(JSON.stringify({
        mode: 'browser-spikes',
        status: 'fail',
        error: discovery.error,
      }, null, 2));
      process.exitCode = 1;
      return;
    }

    if (!discovery.binary) {
      const status = opts.requireBrowser ? 'fail' : 'skipped';
      console.log(JSON.stringify({
        mode: 'browser-spikes',
        status,
        reason: 'No --load-extension-capable Chromium/CfT/Brave binary found.',
        brandedChromeFound: discovery.brandedChromeFound,
        requireBrowser: opts.requireBrowser,
        note: 'Chrome 137+ removed --load-extension from branded Google Chrome, and chrome-headless-shell is excluded.',
        howToRun: [
          'Install Chrome for Testing (e.g., npx @puppeteer/browsers install chrome@stable) or Chromium/Brave.',
          'Set AGY_CFT_BIN=/path/to/cft-chrome-binary and re-run: node spikes/m0-cdp-spikes/run-spikes.mjs',
          'Or run fixture-server.mjs standalone and load spikes/m0-cdp-spikes/spike-ext manually via chrome://extensions -> Load unpacked.',
        ],
        fixtureSelfTest: 'pass',
        checkedRoutes: fixtureChecks.length,
      }, null, 2));
      process.exitCode = opts.requireBrowser ? 1 : 0;
      return;
    }

    const runId = crypto.randomUUID();
    const { report, stderrPreview } = await runBrowserSpikes(fixture, discovery, opts, runId);
    const validation = validateSpikeReport(report, runId);

    console.log(JSON.stringify({
      mode: 'browser-spikes',
      status: validation.valid ? 'pass' : 'fail',
      runId,
      browserBinary: discovery.binary,
      browserSource: discovery.source,
      remoteDebuggingPortUsed: false,
      ...(validation.valid ? {} : { validationErrors: validation.errors }),
      report,
      ...(stderrPreview ? { stderrPreview } : {}),
    }, null, 2));

    process.exitCode = validation.valid ? 0 : 1;
  } catch (err) {
    console.log(JSON.stringify({
      mode: opts.selfTest ? 'self-test' : 'browser-spikes',
      status: 'fail',
      error: err instanceof Error ? err.message : String(err),
    }, null, 2));
    process.exitCode = 1;
  } finally {
    await fixture.close();
  }
}

await main();
