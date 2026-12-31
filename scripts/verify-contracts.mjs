import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(REPO_ROOT, "extension", "dist");
const DIST_CWS_DIR = path.join(REPO_ROOT, "extension", "dist-cws");
const FIXTURES_DIR = path.join(REPO_ROOT, "protocol", "fixtures");
const VALIDATORS_PATH = path.join(
  REPO_ROOT,
  "extension",
  "src",
  "shared",
  "generated",
  "validators.js",
);

const REQUIRED_FIXTURES = [
  "envelopes.json",
  "commands.json",
  "errors.json",
  "settings.json",
  "invalid.json",
];

const REQUIRED_PERMISSIONS = [
  "nativeMessaging",
  "debugger",
  "tabs",
  "tabGroups",
  "scripting",
  "webNavigation",
  "storage",
  "alarms",
  "sidePanel",
  "downloads",
  "notifications",
  "contextMenus",
];

const FORBIDDEN_PATTERNS = [
  { name: "dynamic import()", regex: /(?<![A-Za-z0-9_$.])import\s*\(/ },
  { name: "eval()", regex: /(?<![A-Za-z0-9_$.])eval\s*\(/ },
  { name: "new Function()", regex: /\bnew\s+Function\s*\(/ },
];

function fail(errors) {
  console.error("[verify-contracts] FAILED:");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

function listJsFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listJsFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      results.push(full);
    }
  }
  return results.sort();
}

function scanTextForForbidden(label, content, errors) {
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.regex.test(content)) {
      errors.push(`Forbidden construct ${pattern.name} found in ${label}.`);
    }
  }
}

function validateManifestCommon(manifestPath, label, errors) {
  if (!fs.existsSync(manifestPath)) {
    errors.push(`Missing built manifest: ${path.relative(REPO_ROOT, manifestPath)}`);
    return null;
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.manifest_version !== 3) {
    errors.push(`${label}: manifest_version must be 3 (got ${manifest.manifest_version})`);
  }
  if (manifest.minimum_chrome_version !== "125") {
    errors.push(
      `${label}: minimum_chrome_version must be "125" (got ${JSON.stringify(manifest.minimum_chrome_version)})`,
    );
  }

  const csp = manifest.content_security_policy?.extension_pages;
  const expectedCsp = "script-src 'self'; object-src 'none'; connect-src 'none';";
  if (csp !== expectedCsp) {
    errors.push(
      `${label}: invalid extension_pages CSP: expected "${expectedCsp}", got ${JSON.stringify(csp)}`,
    );
  }

  const perms = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  if (perms.includes("activeTab")) {
    errors.push(`${label}: permissions must not include redundant "activeTab".`);
  }
  for (const req of REQUIRED_PERMISSIONS) {
    if (!perms.includes(req)) {
      errors.push(`${label}: permissions missing required permission "${req}".`);
    }
  }

  const hostPerms = Array.isArray(manifest.host_permissions) ? manifest.host_permissions : [];
  if (!hostPerms.includes("<all_urls>")) {
    errors.push(`${label}: host_permissions must include "<all_urls>".`);
  }

  if (manifest.background?.service_worker !== "background.js") {
    errors.push(`${label}: background.service_worker must be "background.js".`);
  }
  if (manifest.background?.type !== "module") {
    errors.push(`${label}: background.type must be "module".`);
  }
  if (!manifest.commands?.["emergency-stop"]) {
    errors.push(`${label}: commands["emergency-stop"] is required.`);
  }
  return manifest;
}

function checkManifests(errors) {
  const unpacked = validateManifestCommon(
    path.join(DIST_DIR, "manifest.json"),
    "dist/manifest.json",
    errors,
  );
  if (unpacked && process.env.AGY_EXTENSION_PUBLIC_KEY?.trim()) {
    if (
      typeof unpacked.key !== "string" ||
      unpacked.key.trim() !== process.env.AGY_EXTENSION_PUBLIC_KEY.trim()
    ) {
      errors.push(
        "dist/manifest.json must embed AGY_EXTENSION_PUBLIC_KEY when set for unpacked builds.",
      );
    }
  }

  if (!fs.existsSync(DIST_CWS_DIR)) {
    errors.push(
      `Missing CWS build directory: ${path.relative(REPO_ROOT, DIST_CWS_DIR)}. Run \`npm --prefix extension run build:cws\` first.`,
    );
    console.log("[verify-contracts] manifest checks passed (dist); dist-cws missing.");
    return;
  }

  const cws = validateManifestCommon(
    path.join(DIST_CWS_DIR, "manifest.json"),
    "dist-cws/manifest.json",
    errors,
  );
  if (cws && "key" in cws) {
    errors.push('dist-cws/manifest.json must omit "key".');
  }
  console.log("[verify-contracts] manifest checks passed (dist + dist-cws).");
}

function checkBundles(errors) {
  const required = ["background.js", "content/overlay.js"];
  for (const rel of required) {
    if (!fs.existsSync(path.join(DIST_DIR, rel))) {
      errors.push(`Missing built bundle: extension/dist/${rel}`);
    }
    if (!fs.existsSync(path.join(DIST_CWS_DIR, rel))) {
      errors.push(`Missing built bundle: extension/dist-cws/${rel}`);
    }
  }

  const distJs = listJsFilesRecursive(DIST_DIR);
  for (const full of distJs) {
    const rel = path.relative(REPO_ROOT, full);
    scanTextForForbidden(rel, fs.readFileSync(full, "utf8"), errors);
  }

  const cwsJs = listJsFilesRecursive(DIST_CWS_DIR);
  for (const full of cwsJs) {
    const rel = path.relative(REPO_ROOT, full);
    scanTextForForbidden(rel, fs.readFileSync(full, "utf8"), errors);
  }

  const totalScanned = distJs.length + cwsJs.length;
  console.log(`[verify-contracts] bundle safety checks passed (${totalScanned} JS file(s) scanned).`);
}

async function checkValidatorsBundleSmoke(errors) {
  if (!fs.existsSync(VALIDATORS_PATH)) return;

  const req = createRequire(path.join(REPO_ROOT, "extension", "package.json"));
  let esbuild;
  try {
    esbuild = req("esbuild");
  } catch {
    const vitePath = req.resolve("vite");
    const viteReq = createRequire(vitePath);
    esbuild = viteReq("esbuild");
  }

  const result = await esbuild.build({
    entryPoints: [VALIDATORS_PATH],
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    target: "es2022",
    platform: "browser",
    minify: true,
  });

  const startErrorCount = errors.length;
  const bundled = result.outputFiles[0]?.text ?? "";
  scanTextForForbidden("bundled validators.js", bundled, errors);
  if (/(?<![A-Za-z0-9_$.])require\s*\(/.test(bundled)) {
    errors.push("Forbidden require() found in bundled validators.js.");
  }

  const inputKeys = Object.keys(result.metafile?.inputs ?? {});
  if (inputKeys.length !== 1) {
    errors.push(
      `validators.js must be self-contained with zero extra inputs (got ${inputKeys.length}: ${inputKeys.join(", ")}).`,
    );
  }
  for (const key of inputKeys) {
    if (key.includes("ajv-formats")) {
      errors.push(`validators.js unexpectedly depends on ajv-formats (${key}).`);
    }
    const imports = result.metafile.inputs[key]?.imports ?? [];
    if (imports.length > 0) {
      errors.push(
        `validators.js must have zero imports (found ${imports.map((i) => i.path).join(", ")}).`,
      );
    }
  }

  const rawBytes = fs.statSync(VALIDATORS_PATH).size;
  const minBytes = Buffer.byteLength(bundled, "utf8");
  const gzipBytes = zlib.gzipSync(bundled, { level: 9 }).byteLength;
  if (errors.length === startErrorCount) {
    console.log(
      `[verify-contracts] validators.js bundle smoke OK (raw: ${rawBytes} B, min: ${minBytes} B, gzip: ${gzipBytes} B, 0 imports, 0 ajv-formats).`,
    );
  }
}

function formatAjvErrors(errs) {
  if (!Array.isArray(errs) || errs.length === 0) return "unknown validation error";
  return errs
    .slice(0, 5)
    .map((e) => `${e.instancePath || "/"} ${e.message || e.keyword || ""}`.trim())
    .join("; ");
}

function validateSamples(label, samples, validator, errors) {
  let count = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    count++;
    if (!validator(sample)) {
      errors.push(`${label}[${i}] failed validation: ${formatAjvErrors(validator.errors)}`);
    }
  }
  return count;
}

function resolveValidator(validators, target) {
  switch (target) {
    case "envelope.input":
    case "envelopeInput":
    case "envelope_input":
    case "envelope":
      return validators.validateEnvelopeInput;
    case "envelope.output":
    case "envelopeOutput":
    case "envelope_output":
      return validators.validateEnvelopeOutput;
    case "commands.input":
    case "commandsInput":
    case "commands_input":
    case "commandRequest":
      return validators.validateCommandsInput;
    case "commands.output":
    case "commandsOutput":
    case "commands_output":
    case "commandResponse":
      return validators.validateCommandsOutput;
    case "settings":
      return validators.validateSettings;
    default:
      return null;
  }
}

async function checkFixtures(errors) {
  if (!fs.existsSync(VALIDATORS_PATH)) {
    errors.push(
      `Missing compiled standalone validators: ${path.relative(REPO_ROOT, VALIDATORS_PATH)}. Run \`npm run codegen\` first.`,
    );
    return;
  }

  const validatorsSource = fs.readFileSync(VALIDATORS_PATH, "utf8");
  scanTextForForbidden("extension/src/shared/generated/validators.js", validatorsSource, errors);

  if (!fs.existsSync(FIXTURES_DIR)) {
    errors.push(`Missing fixtures directory: ${path.relative(REPO_ROOT, FIXTURES_DIR)}.`);
    return;
  }

  for (const file of REQUIRED_FIXTURES) {
    if (!fs.existsSync(path.join(FIXTURES_DIR, file))) {
      errors.push(`Missing required fixture file: protocol/fixtures/${file}`);
    }
  }
  if (errors.length > 0 && REQUIRED_FIXTURES.some((f) => !fs.existsSync(path.join(FIXTURES_DIR, f)))) {
    return;
  }

  const validators = await import(pathToFileURL(VALIDATORS_PATH).href);
  let totalValid = 0;
  let totalInvalidRejected = 0;

  // settings.json
  {
    const data = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "settings.json"), "utf8"));
    let samples;
    if (Array.isArray(data)) {
      samples = data;
    } else if (data && typeof data === "object" && ("default" in data || "configured" in data)) {
      samples = [];
      if ("default" in data) samples.push(data.default);
      if ("configured" in data) samples.push(data.configured);
    } else {
      samples = [data];
    }
    totalValid += validateSamples("settings.json", samples, validators.validateSettings, errors);
  }

  // errors.json (wrapped as canonical ResponseBody error envelopes)
  {
    const data = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "errors.json"), "utf8"));
    const samples = (Array.isArray(data) ? data : [data]).map((err, i) => ({
      v: 1,
      kind: "response",
      id: `fixture-err-${i}`,
      body: {
        status: "error",
        error: err,
      },
    }));
    totalValid += validateSamples(
      "errors.json",
      samples,
      validators.validateEnvelopeOutput,
      errors,
    );
  }

  // envelopes.json: validate strictly against direction-appropriate validator(s)
  {
    const data = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "envelopes.json"), "utf8"));
    const samples = Array.isArray(data) ? data : Object.values(data);
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      const kind = sample?.kind;
      // Check direction explicitly instead of permissive okIn || okOut.
      if (
        kind === "hello" ||
        kind === "auth_response" ||
        kind === "request" ||
        kind === "cancel" ||
        kind === "stage_files_request" ||
        kind === "resume_sessions_request" ||
        kind === "client_disconnected"
      ) {
        totalValid += validateSamples(
          `envelopes.json[${i}](${kind})`,
          [sample],
          validators.validateEnvelopeInput,
          errors,
        );
      } else if (
        kind === "hello_ack" ||
        kind === "auth_challenge" ||
        kind === "auth_error" ||
        kind === "upload_dispatch" ||
        kind === "stage_files_response" ||
        kind === "resume_sessions_response" ||
        kind === "response" ||
        kind === "event" ||
        kind === "session_closed"
      ) {
        totalValid += validateSamples(
          `envelopes.json[${i}](${kind})`,
          [sample],
          validators.validateEnvelopeOutput,
          errors,
        );
      } else {
        // Bidirectional control frames (ping/pong) must satisfy BOTH schemas.
        totalValid += validateSamples(
          `envelopes.json[${i}](${String(kind)}:in)`,
          [sample],
          validators.validateEnvelopeInput,
          errors,
        );
        validateSamples(
          `envelopes.json[${i}](${String(kind)}:out)`,
          [sample],
          validators.validateEnvelopeOutput,
          errors,
        );
      }
    }
  }

  // commands.json
  {
    const data = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "commands.json"), "utf8"));
    if (!Array.isArray(data) || data.length === 0) {
      errors.push("commands.json must be a non-empty array of { request, response } pairs.");
    } else {
      for (let i = 0; i < data.length; i++) {
        const entry = data[i];
        if (!entry || typeof entry !== "object" || !("request" in entry) || !("response" in entry)) {
          errors.push(`commands.json[${i}] must contain both "request" and "response".`);
          continue;
        }
        totalValid += validateSamples(
          `commands.json[${i}].request`,
          [entry.request],
          validators.validateCommandsInput,
          errors,
        );
        totalValid += validateSamples(
          `commands.json[${i}].response`,
          [entry.response],
          validators.validateCommandsOutput,
          errors,
        );
      }
    }
  }

  // invalid.json: every case MUST be rejected by the compiled Ajv standalone validator.
  {
    const data = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, "invalid.json"), "utf8"));
    const cases = [];
    if (Array.isArray(data)) {
      for (const item of data) cases.push(item);
    } else if (data && typeof data === "object") {
      for (const [category, items] of Object.entries(data)) {
        if (Array.isArray(items)) {
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item && typeof item === "object" && "value" in item) {
              cases.push({ name: item.name ?? `${category}[${i}]`, schema: item.schema ?? category, value: item.value });
            } else {
              cases.push({ name: `${category}[${i}]`, schema: category, value: item });
            }
          }
        }
      }
    }

    if (cases.length === 0) {
      errors.push("invalid.json must contain at least one invalid test case.");
    }

    let totalRustOnlySkipped = 0;
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const name = c.id ?? c.name ?? `invalid[${i}]`;
      const schemaKey = c.schema ?? c.target ?? c.validator;
      if (schemaKey === "envelope.rust_only") {
        // Also exercise semantic rejection directly against generated limits.json.
        const payload = "value" in c ? c.value : c.payload;
        if (payload && payload.kind === "hello") {
          const minV = payload.minProtocolVersion;
          const maxV = payload.maxProtocolVersion;
          const limits = JSON.parse(
            fs.readFileSync(path.join(REPO_ROOT, "protocol", "schema", "limits.json"), "utf8"),
          );
          const invalidRange =
            typeof minV !== "number" ||
            typeof maxV !== "number" ||
            minV > maxV ||
            minV > limits.PROTOCOL_VERSION_MAX ||
            maxV < limits.PROTOCOL_VERSION_MIN;
          if (!invalidRange) {
            errors.push(`invalid.json semantic case "${name}" was unexpectedly ACCEPTED (min=${minV}, max=${maxV}).`);
          } else {
            totalInvalidRejected++;
          }
          continue;
        }
        totalRustOnlySkipped++;
        continue;
      }
      const validator = resolveValidator(validators, schemaKey);
      if (!validator) {
        errors.push(`invalid.json case "${name}" specifies unknown schema/target "${String(schemaKey)}".`);
        continue;
      }
      const payload = "value" in c ? c.value : c.payload;
      if (validator(payload)) {
        errors.push(`invalid.json case "${name}" was unexpectedly ACCEPTED by ${schemaKey}.`);
      } else {
        totalInvalidRejected++;
      }
    }
    if (totalRustOnlySkipped > 0) {
      console.log(
        `[verify-contracts] skipped ${totalRustOnlySkipped} rust-only semantic invalid case(s) (enforced in Rust validate_for_v1/validate_for_transport).`,
      );
    }
  }

  console.log(
    `[verify-contracts] validated ${totalValid} valid sample(s) and rejected ${totalInvalidRejected} invalid sample(s) via Ajv standalone.`,
  );
}

async function main() {
  const errors = [];
  checkManifests(errors);
  checkBundles(errors);
  await checkValidatorsBundleSmoke(errors);
  await checkFixtures(errors);

  if (errors.length > 0) {
    fail(errors);
  }
  console.log("[verify-contracts] ALL CHECKS PASSED.");
}

main().catch((err) => {
  console.error(
    `[verify-contracts] UNEXPECTED ERROR: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
