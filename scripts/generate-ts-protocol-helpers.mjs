export const LIMITS_FILE = "limits.json";

export const SCHEMA_SPECS = [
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

export const EXPECTED_LIMIT_KEYS = [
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

export const GENERATED_FILES = ["limits.ts", "protocol.ts", "validators.js", "validators.d.ts"];

export function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, "\n");
}

export function compareCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function generateLimitsTs(limitsObj) {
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

export function mergeGeneratedTypes(ts, chunks) {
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

export function normalizeForTsCodegen(node) {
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

const PRESERVE_MAP_KEYS = new Set([
  "properties",
  "$defs",
  "patternProperties",
  "dependentSchemas",
]);

export function stripDescriptions(node, parentKey = null) {
  if (Array.isArray(node)) return node.map((item) => stripDescriptions(item, null));
  if (!node || typeof node !== "object") return node;

  const keys = Object.keys(node).sort(compareCodeUnit);
  const isMapParent = PRESERVE_MAP_KEYS.has(parentKey);
  // In JSON Schema Draft 2020-12 `default` is a non-validating annotation; normalizing
  // `{ default: null }` -> `true` (exact equivalent to `Option<Value>` in Serialize schemas)
  // lets identical input/output envelope schemas share a single compiled validator.
  if (!isMapParent && keys.length === 1 && keys[0] === "default" && node.default === null) {
    return true;
  }
  const out = {};
  for (const key of keys) {
    if (key === "description" && !isMapParent) continue;
    out[key] = stripDescriptions(node[key], key);
  }
  return out;
}

export function collectFormats(node, found, currentPath = "#") {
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

export function buildValidatorsDts() {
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
