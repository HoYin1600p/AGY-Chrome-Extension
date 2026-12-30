import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SCHEMA_DIR = path.join(REPO_ROOT, "protocol", "schema");
const LIMITS_FILE = "limits.json";
const OUT_DIR = path.join(REPO_ROOT, "extension", "src", "shared", "generated");
const CHECK_MODE = process.argv.includes("--check");

const SCHEMA_SPECS = [
  {
    file: "envelope.input.schema.json",
    schemaKey: "envelopeInput",
    validatorName: "validateEnvelopeInput",
  },
  {
    file: "envelope.output.schema.json",
    schemaKey: "envelopeOutput",
    validatorName: "validateEnvelopeOutput",
  },
  {
    file: "commands.input.schema.json",
    schemaKey: "commandsInput",
    validatorName: "validateCommandsInput",
  },
  {
    file: "commands.output.schema.json",
    schemaKey: "commandsOutput",
    validatorName: "validateCommandsOutput",
  },
  {
    file: "settings.schema.json",
    schemaKey: "settings",
    validatorName: "validateSettings",
  },
  {
    file: "approval.schema.json",
    schemaKey: "approvalPendingDetails",
    validatorName: "validateApprovalPendingDetails",
  },
];

const EXPECTED_LIMIT_KEYS = [
  "PROTOCOL_VERSION_MIN",
  "PROTOCOL_VERSION_MAX",
  "MAX_NATIVE_TO_EXT_BYTES",
  "MAX_EXT_TO_NATIVE_BYTES",
  "MAX_IPC_FRAME_BYTES",
  "DEFAULT_MCP_OUTPUT_BUDGET_BYTES",
  "DEFAULT_MAX_CONCURRENT_SCREENSHOTS",
  "MAX_QUEUED_BYTES_PER_CLIENT",
  "MAX_GLOBAL_QUEUED_BYTES",
  "MAX_SAFE_INT",
  "MAX_TAB_METADATA_LEN",
  "MAX_UPLOAD_FILES_PER_REQUEST",
  "DEFAULT_COMMAND_DEADLINE_MS",
];

const GENERATED_FILES = ["limits.ts", "protocol.ts", "validators.js", "validators.d.ts"];

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, "\n");
}

function compareCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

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

function generateLimitsTs(limitsObj) {
  if (!limitsObj || typeof limitsObj !== "object" || Array.isArray(limitsObj)) {
    throw new Error(`${LIMITS_FILE} must be a JSON object mapping constant names to integers.`);
  }

  for (const key of EXPECTED_LIMIT_KEYS) {
    if (!(key in limitsObj)) {
      throw new Error(`${LIMITS_FILE} is missing required constant "${key}".`);
    }
    const val = limitsObj[key];
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
      throw new Error(
        `${LIMITS_FILE} constant "${key}" must be a non-negative safe integer (got ${JSON.stringify(val)}).`,
      );
    }
  }

  const lines = [
    "// GENERATED FILE - DO NOT EDIT.",
    "// Source: protocol/schema/limits.json via scripts/generate-ts-protocol.mjs",
    "// Run `npm run codegen:ts` to regenerate.",
    "",
  ];
  for (const key of EXPECTED_LIMIT_KEYS) {
    lines.push(`export const ${key} = ${limitsObj[key]};`);
  }
  lines.push("");
  return normalizeLineEndings(lines.join("\n"));
}

function parseTopLevelDeclarations(ts, tsSource, sourceFile) {
  const normalized = normalizeLineEndings(tsSource);
  const sf = ts.createSourceFile(
    sourceFile,
    normalized,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const blocks = [];

  for (const stmt of sf.statements) {
    const startWithComments = stmt.getStart(sf, true);
    const bodyStart = stmt.getStart(sf, false);
    const end = stmt.getEnd();

    const doc = normalized.slice(startWithComments, bodyStart).trim();
    const fullText = normalized.slice(startWithComments, end).trim();
    const structuralKey = normalizeLineEndings(
      printer.printNode(ts.EmitHint.Unspecified, stmt, sf),
    ).trim();

    let name = null;
    if (
      (ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      name = stmt.name.text;
    }

    blocks.push({ name, doc, text: fullText, structuralKey });
  }

  return blocks;
}

function isBoilerplateDoc(doc) {
  return doc.includes("This interface was referenced by");
}

function mergeGeneratedTypes(ts, chunks) {
  const named = new Map();
  const unnamed = [];

  for (const { sourceFile, tsCode } of chunks) {
    const blocks = parseTopLevelDeclarations(ts, tsCode, sourceFile);
    for (const block of blocks) {
      if (!block.name) {
        if (!unnamed.includes(block.text)) unnamed.push(block.text);
        continue;
      }
      const existing = named.get(block.name);
      if (!existing) {
        named.set(block.name, {
          doc: block.doc,
          text: block.text,
          structuralKey: block.structuralKey,
          sourceFile,
        });
      } else if (existing.structuralKey !== block.structuralKey) {
        throw new Error(
          `Conflicting generated TypeScript declaration for "${block.name}" between ${existing.sourceFile} and ${sourceFile}.`,
        );
      } else if (isBoilerplateDoc(existing.doc) && !isBoilerplateDoc(block.doc)) {
        named.set(block.name, {
          doc: block.doc,
          text: block.text,
          structuralKey: block.structuralKey,
          sourceFile,
        });
      }
    }
  }

  const sortedNames = [...named.keys()].sort(compareCodeUnit);
  const parts = [
    "// GENERATED FILE - DO NOT EDIT.",
    "// Source: protocol/schema/*.json via scripts/generate-ts-protocol.mjs",
    "// Run `npm run codegen:ts` to regenerate.",
    "",
  ];

  for (const text of unnamed) {
    parts.push(text, "");
  }
  for (const name of sortedNames) {
    parts.push(named.get(name).text, "");
  }

  return normalizeLineEndings(parts.join("\n"));
}

function normalizeForTsCodegen(node) {
  if (Array.isArray(node)) return node.map(normalizeForTsCodegen);
  if (node && typeof node === "object") {
    const keys = Object.keys(node);
    // schemars emits `{ "default": null }` for `Option<serde_json::Value>` in Deserialize
    // contracts vs `true` in Serialize contracts; normalize for json-schema-to-typescript
    // only so both emit `unknown` instead of `{ [k: string]: unknown }`.
    if (keys.length === 1 && keys[0] === "default" && node.default === null) {
      return true;
    }
    const out = {};
    for (const key of keys) {
      out[key] = normalizeForTsCodegen(node[key]);
    }
    return out;
  }
  return node;
}

function stripDescriptions(node, parentKey = null) {
  if (Array.isArray(node)) return node.map((item) => stripDescriptions(item, null));
  if (node && typeof node === "object") {
    const keys = Object.keys(node).sort(compareCodeUnit);
    // In JSON Schema Draft 2020-12 `default` is a non-validating annotation; normalizing
    // `{ default: null }` -> `true` (exact equivalent to `Option<Value>` in Serialize schemas)
    // lets identical input/output envelope schemas share a single compiled validator.
    if (
      parentKey !== "properties" &&
      parentKey !== "$defs" &&
      parentKey !== "patternProperties" &&
      parentKey !== "dependentSchemas" &&
      keys.length === 1 &&
      keys[0] === "default" &&
      node.default === null
    ) {
      return true;
    }
    const out = {};
    const preserveDescription =
      parentKey === "properties" ||
      parentKey === "$defs" ||
      parentKey === "patternProperties" ||
      parentKey === "dependentSchemas";
    for (const key of keys) {
      if (key === "description" && !preserveDescription) continue;
      out[key] = stripDescriptions(node[key], key);
    }
    return out;
  }
  return node;
}

function collectFormats(node, found, currentPath = "#") {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      collectFormats(node[i], found, `${currentPath}[${i}]`);
    }
    return;
  }
  if (!node || typeof node !== "object") return;
  if (typeof node.format === "string") {
    found.push({ format: node.format, path: currentPath });
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === "format" || k === "const" || k === "enum" || k === "default") continue;
    collectFormats(v, found, `${currentPath}/${k}`);
  }
}

function buildValidatorsDts() {
  const lines = [
    "// GENERATED FILE - DO NOT EDIT.",
    "// Source: protocol/schema/*.json via scripts/generate-ts-protocol.mjs",
    "// Run `npm run codegen:ts` to regenerate.",
    "",
    "export interface ValidationErrorObject {",
    "  instancePath?: string;",
    "  schemaPath?: string;",
    "  keyword?: string;",
    "  params?: Record<string, unknown>;",
    "  message?: string;",
    "}",
    "",
    "export interface StandaloneValidator {",
    "  (data: unknown): boolean;",
    "  errors?: ValidationErrorObject[] | null;",
    "}",
    "",
  ];

  for (const spec of SCHEMA_SPECS) {
    lines.push(`export const ${spec.validatorName}: StandaloneValidator;`);
  }
  lines.push("");
  return normalizeLineEndings(lines.join("\n"));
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
  out = out.replace(
    /from\s+"(ajv-formats\/dist\/formats)"/g,
    'from "$1.js"',
  );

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

async function main() {
  if (!fs.existsSync(SCHEMA_DIR)) {
    const msg =
      `[generate-ts-protocol] ${path.relative(REPO_ROOT, SCHEMA_DIR)} does not exist yet. ` +
      "Run `npm run codegen:rust` first once agy-schema-gen is available.";
    if (CHECK_MODE) {
      console.error(msg);
      process.exit(1);
    }
    console.log(msg);
    return;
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
    return;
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

  const { compile, Ajv2020, standaloneCode, addFormats, ts } = loadExtensionDeps();

  // Generate limits.ts from protocol/schema/limits.json
  const limitsJson = JSON.parse(
    fs.readFileSync(path.join(SCHEMA_DIR, LIMITS_FILE), "utf8"),
  );
  const limitsTs = generateLimitsTs(limitsJson);

  // Load schemas and inspect declared JSON Schema formats strictly.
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
