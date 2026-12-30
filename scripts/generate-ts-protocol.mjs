import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  GENERATED_FILES,
  LIMITS_FILE,
  SCHEMA_SPECS,
  buildValidatorsDts,
  collectFormats,
  compareCodeUnit,
  generateLimitsTs,
  mergeGeneratedTypes,
  normalizeForTsCodegen,
  normalizeLineEndings,
  stripDescriptions,
} from "./generate-ts-protocol-helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SCHEMA_DIR = path.join(REPO_ROOT, "protocol", "schema");
const OUT_DIR = path.join(REPO_ROOT, "extension", "src", "shared", "generated");
const CHECK_MODE = process.argv.includes("--check");

function loadExtensionDeps() {
  const req = createRequire(path.join(REPO_ROOT, "extension", "package.json"));
  const { compile } = req("json-schema-to-typescript");
  const Ajv2020 = req("ajv/dist/2020").default ?? req("ajv/dist/2020");
  const standaloneCode =
    req("ajv/dist/standalone").default ?? req("ajv/dist/standalone");
  const addFormats = req("ajv-formats").default ?? req("ajv-formats");
  const ts = req("typescript");
  return { compile, Ajv2020, standaloneCode, addFormats, ts };
}

function buildInlineRuntimeHelpers(needsUcs2Length, needsEqual) {
  const inlineHelpers = [];
  if (needsUcs2Length) {
    inlineHelpers.push(
      "function __agy_ucs2length(str) {",
      "  const len = str.length;",
      "  let length = 0;",
      "  let pos = 0;",
      "  while (pos < len) {",
      "    length++;",
      "    let value = str.charCodeAt(pos++);",
      "    if (value >= 0xd800 && value <= 0xdbff && pos < len) {",
      "      value = str.charCodeAt(pos);",
      "      if ((value & 0xfc00) === 0xdc00) pos++;",
      "    }",
      "  }",
      "  return length;",
      "}",
      "const __agy_ucs2length_mod = { default: __agy_ucs2length };",
    );
  }
  if (needsEqual) {
    inlineHelpers.push(
      "function __agy_equal(a, b) {",
      "  if (a === b) return true;",
      "  if (a && b && typeof a === 'object' && typeof b === 'object') {",
      "    if (a.constructor !== b.constructor) return false;",
      "    if (Array.isArray(a)) {",
      "      if (a.length !== b.length) return false;",
      "      for (let i = a.length; i-- !== 0;) if (!__agy_equal(a[i], b[i])) return false;",
      "      return true;",
      "    }",
      "    const keys = Object.keys(a);",
      "    if (keys.length !== Object.keys(b).length) return false;",
      "    for (let i = keys.length; i-- !== 0;) if (!Object.prototype.hasOwnProperty.call(b, keys[i])) return false;",
      "    for (let i = keys.length; i-- !== 0;) if (!__agy_equal(a[keys[i]], b[keys[i]])) return false;",
      "    return true;",
      "  }",
      "  return a !== a && b !== b;",
      "}",
      "const __agy_equal_mod = { default: __agy_equal };",
    );
  }
  return inlineHelpers;
}

function normalizeStandaloneEsm(code, aliases) {
  let out = normalizeLineEndings(code);

  // Strip leading "use strict"; since ESM is always strict.
  out = out.replace(/^"use strict";\s*/, "");

  // Convert any CommonJS require("...") emitted by Ajv/ajv-formats into static default ESM imports.
  // Inline tiny pure Ajv runtime helpers (ucs2length, equal) so validators.js stays 100% zero-import / zero-CJS.
  const hoistedImports = new Map();
  let importCounter = 0;
  let needsUcs2Length = false;
  let needsEqual = false;

  out = out.replace(/require\("([^"]+)"\)/g, (_match, rawSpecifier) => {
    let specifier = rawSpecifier;
    if (
      specifier === "ajv/dist/runtime/ucs2length" ||
      specifier === "ajv/dist/runtime/ucs2length.js"
    ) {
      needsUcs2Length = true;
      return "__agy_ucs2length_mod";
    }
    if (
      specifier === "ajv/dist/runtime/equal" ||
      specifier === "ajv/dist/runtime/equal.js"
    ) {
      needsEqual = true;
      return "__agy_equal_mod";
    }
    if (
      (specifier.startsWith("ajv/dist/runtime/") ||
        specifier === "ajv-formats/dist/formats") &&
      !specifier.endsWith(".js")
    ) {
      specifier = `${specifier}.js`;
    }
    let ident = hoistedImports.get(specifier);
    if (!ident) {
      ident = `__agy_rt_${importCounter++}`;
      hoistedImports.set(specifier, ident);
    }
    return ident;
  });

  // Also ensure any existing ESM imports from ajv runtime / ajv-formats carry explicit .js extension.
  out = out.replace(
    /from\s+"(ajv\/dist\/runtime\/[^"]+)"/g,
    (match, specifier) => (specifier.endsWith(".js") ? match : `from "${specifier}.js"`),
  );
  out = out.replace(/from\s+"(ajv-formats\/dist\/formats)"/g, 'from "$1.js"');

  // Hard security invariant: standalone output must not use dynamic code generation or require().
  if (
    /(?<![A-Za-z0-9_$.])eval\s*\(/.test(out) ||
    /\bnew\s+Function\s*\(/.test(out) ||
    /(?<![A-Za-z0-9_$.])require\s*\(/.test(out)
  ) {
    throw new Error(
      "Generated Ajv standalone validators contain forbidden eval/new Function/require.",
    );
  }

  const inlineHelpers = buildInlineRuntimeHelpers(needsUcs2Length, needsEqual);
  const aliasLines = aliases.map(
    ({ exportName, targetName }) => `export const ${exportName} = ${targetName};`,
  );
  const importLines = [...hoistedImports.entries()]
    .sort(([a], [b]) => compareCodeUnit(a, b))
    .map(([specifier, ident]) => `import ${ident} from "${specifier}";`);

  const banner = [
    "// GENERATED FILE - DO NOT EDIT.",
    "// Source: protocol/schema/*.json via scripts/generate-ts-protocol.mjs",
    "// Compiled with Ajv Draft 2020-12 standalone mode (allErrors: false, zero eval/new Function).",
    ...importLines,
    ...inlineHelpers,
    "",
  ].join("\n");

  const trailer = aliasLines.length > 0 ? `\n${aliasLines.join("\n")}\n` : "\n";
  return normalizeLineEndings(banner + out.trimEnd() + trailer);
}

function verifyOrWriteFiles(outputs) {
  if (CHECK_MODE) {
    const problems = [];
    for (const [fileName, expected] of Object.entries(outputs)) {
      const targetPath = path.join(OUT_DIR, fileName);
      if (!fs.existsSync(targetPath)) {
        problems.push(`missing: ${path.relative(REPO_ROOT, targetPath)}`);
        continue;
      }
      const actual = normalizeLineEndings(fs.readFileSync(targetPath, "utf8"));
      if (actual !== expected) {
        problems.push(`stale: ${path.relative(REPO_ROOT, targetPath)}`);
      }
    }
    if (problems.length > 0) {
      console.error("Protocol codegen drift detected:");
      for (const p of problems) console.error(`  - ${p}`);
      console.error("Run `npm run codegen:ts` to update generated files.");
      process.exit(1);
    }
    console.log(
      `[generate-ts-protocol] check passed (${Object.keys(outputs).length} files up to date).`,
    );
    return;
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const [fileName, content] of Object.entries(outputs)) {
    const targetPath = path.join(OUT_DIR, fileName);
    fs.writeFileSync(targetPath, content, "utf8");
    console.log(`[generate-ts-protocol] wrote ${path.relative(REPO_ROOT, targetPath)}`);
  }
}

function ensureSchemaDirReady() {
  if (!fs.existsSync(SCHEMA_DIR)) {
    const msg =
      `[generate-ts-protocol] ${path.relative(REPO_ROOT, SCHEMA_DIR)} does not exist yet. ` +
      "Run `npm run codegen:rust` first once agy-schema-gen is available.";
    if (CHECK_MODE) {
      console.error(msg);
      process.exit(1);
    }
    console.log(msg);
    return false;
  }

  const available = SCHEMA_SPECS.filter((s) =>
    fs.existsSync(path.join(SCHEMA_DIR, s.file)),
  );
  if (available.length === 0) {
    const msg =
      `[generate-ts-protocol] No schema files found in ${path.relative(REPO_ROOT, SCHEMA_DIR)}. ` +
      "Run `npm run codegen:rust` first.";
    if (CHECK_MODE) {
      console.error(msg);
      process.exit(1);
    }
    console.log(msg);
    return false;
  }

  const missingFiles = [
    ...SCHEMA_SPECS.map((s) => s.file),
    LIMITS_FILE,
  ].filter((file) => !fs.existsSync(path.join(SCHEMA_DIR, file)));
  if (missingFiles.length > 0) {
    throw new Error(
      `Incomplete schema set in ${path.relative(REPO_ROOT, SCHEMA_DIR)}; missing: ${missingFiles.join(", ")}`,
    );
  }
  return true;
}

async function main() {
  if (!ensureSchemaDirReady()) return;

  const { compile, Ajv2020, standaloneCode, addFormats, ts } = loadExtensionDeps();

  const limitsJson = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_DIR, LIMITS_FILE), "utf8"),
  );
  const limitsTs = generateLimitsTs(limitsJson);

  const loadedSchemas = [];
  const allFormats = [];
  for (const spec of SCHEMA_SPECS) {
    const schemaPath = path.join(SCHEMA_DIR, spec.file);
    const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
    loadedSchemas.push({ spec, schema });
    collectFormats(schema, allFormats, spec.file);
  }

  const hasFormats = allFormats.length > 0;
  const ajv = new Ajv2020({
    code: { source: true, esm: true },
    allErrors: false,
    strict: false,
    strictNumbers: true,
    validateFormats: hasFormats,
  });

  if (hasFormats) {
    addFormats(ajv);
    const unknown = allFormats.filter(({ format }) => !(format in ajv.formats));
    if (unknown.length > 0) {
      const details = unknown
        .slice(0, 10)
        .map((u) => `"${u.format}" at ${u.path}`)
        .join(", ");
      throw new Error(
        `Unknown JSON Schema format(s) found (not supported by ajv-formats): ${details}. ` +
          "Transform numeric formats to minimum/maximum bounds in agy-schema-gen.rs.",
      );
    }
  }

  const exportMap = {};
  const aliases = [];
  const canonicalSchemaOwners = new Map();
  const tsChunks = [];

  for (const { spec, schema } of loadedSchemas) {
    const stripped = stripDescriptions(schema);
    // Compare canonical body ignoring $id so identical input/output schemas share one validator.
    const bodyWithoutId = { ...stripped };
    delete bodyWithoutId.$id;
    const bodyHash = JSON.stringify(bodyWithoutId);

    const existingOwner = canonicalSchemaOwners.get(bodyHash);
    if (existingOwner) {
      aliases.push({
        exportName: spec.validatorName,
        targetName: existingOwner.validatorName,
      });
    } else {
      const refKey =
        typeof stripped.$id === "string" && stripped.$id.length > 0
          ? stripped.$id
          : spec.schemaKey;
      ajv.addSchema(stripped, refKey);
      exportMap[spec.validatorName] = refKey;
      canonicalSchemaOwners.set(bodyHash, spec);
    }

    const compiledTs = await compile(normalizeForTsCodegen(schema), spec.schemaKey, {
      bannerComment: "",
      additionalProperties: false,
      unreachableDefinitions: true,
      format: true,
      style: { semi: true, singleQuote: false },
    });
    tsChunks.push({ sourceFile: spec.file, tsCode: compiledTs });
  }

  const protocolTs = mergeGeneratedTypes(ts, tsChunks);
  const rawStandalone = standaloneCode(ajv, exportMap);
  const validatorsJs = normalizeStandaloneEsm(rawStandalone, aliases);
  const validatorsDts = buildValidatorsDts();

  verifyOrWriteFiles({
    [GENERATED_FILES[0]]: limitsTs,
    [GENERATED_FILES[1]]: protocolTs,
    [GENERATED_FILES[2]]: validatorsJs,
    [GENERATED_FILES[3]]: validatorsDts,
  });
}

main().catch((err) => {
  console.error(
    `[generate-ts-protocol] FAILED: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exit(1);
});
