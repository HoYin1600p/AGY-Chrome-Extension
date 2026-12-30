import fs from "node:fs";
import path from "node:path";

export const PARSE_FAILED = Symbol("parse_failed");

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readTextIfExists(filePath, repoRoot, errors) {
  if (!fs.existsSync(filePath)) {
    errors.push(`Missing file: ${path.relative(repoRoot, filePath)}`);
    return null;
  }
  return fs.readFileSync(filePath, "utf8");
}

export function parseJsonFile(filePath, repoRoot, errors) {
  const raw = readTextIfExists(filePath, repoRoot, errors);
  if (raw === null) return PARSE_FAILED;
  try {
    return JSON.parse(raw);
  } catch (err) {
    errors.push(`Invalid JSON in ${path.relative(repoRoot, filePath)}: ${err.message}`);
    return PARSE_FAILED;
  }
}

export function isRustIdentContinue(ch) {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

const RUST_RAW_STRING_OPEN = /[bc]?r(#*)"/y;

export function matchRustRawStringEnd(src, start) {
  if (isRustIdentContinue(src[start - 1])) return -1;
  RUST_RAW_STRING_OPEN.lastIndex = start;
  const open = RUST_RAW_STRING_OPEN.exec(src);
  if (!open) return -1;
  const closing = '"' + open[1];
  const endIdx = src.indexOf(closing, start + open[0].length);
  return endIdx === -1 ? -2 : endIdx + closing.length;
}

const RUST_CHAR_LITERAL =
  /^'(?:\\(?:[nrt0\\'"]|x[0-9A-Fa-f]{2}|u\{([0-9A-Fa-f_]+)\})|[^\n\r'\\])'/u;

export function matchRustCharLiteralEnd(src, start) {
  if (src[start] !== "'" || start + 1 >= src.length) return -1;
  const match = RUST_CHAR_LITERAL.exec(src.slice(start, start + 32));
  if (!match) return -1;
  const hexLen = match[1] ? match[1].replace(/_/g, "").length : 1;
  return hexLen >= 1 && hexLen <= 6 ? start + match[0].length : -1;
}

export function skipRustNormalString(src, start) {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === '"') return i + 1;
    i++;
  }
  return -2;
}

function skipRustBlockComment(src, start) {
  let depth = 1;
  let i = start + 2;
  while (i < src.length && depth > 0) {
    const pair = src.slice(i, i + 2);
    if (pair === "/*") {
      depth++;
      i += 2;
    } else if (pair === "*/") {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return depth === 0 ? i : -2;
}

export function stripRustComments(src, errors, label) {
  const len = src.length;
  let out = "";
  let i = 0;

  while (i < len) {
    const litEnd = advancePastRustLiteral(src, i);
    if (litEnd === -2) {
      errors.push(`Unclosed ${src[i] === '"' ? "string" : "raw string"} literal in ${label}`);
      return null;
    }
    if (litEnd >= 0) {
      out += src.slice(i, litEnd);
      i = litEnd;
      continue;
    }

    const pair = src.slice(i, i + 2);
    if (pair === "//") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? len : nl;
      continue;
    }
    if (pair === "/*") {
      const end = skipRustBlockComment(src, i);
      if (end === -2) {
        errors.push(`Unclosed block comment in ${label}`);
        return null;
      }
      out += " ";
      i = end;
      continue;
    }
    out += src[i++];
  }
  return out;
}

export function advancePastRustLiteral(src, i) {
  const rawEnd = matchRustRawStringEnd(src, i);
  if (rawEnd !== -1) return rawEnd;
  const ch = src[i];
  if (ch === '"') return skipRustNormalString(src, i);
  return ch === "'" ? matchRustCharLiteralEnd(src, i) : -1;
}

const OPEN_DELIMS = new Set(["(", "[", "{"]);
const CLOSE_DELIMS = new Set([")", "]", "}"]);

export function extractToolNameFromAttrBody(attrBody) {
  const names = [];
  let i = 0;
  let depth = 0;

  while (i < attrBody.length) {
    while (i < attrBody.length && /[\s,]/.test(attrBody[i])) i++;
    if (i >= attrBody.length) break;

    const fieldStart = i;
    while (i < attrBody.length && !(attrBody[i] === "," && depth === 0)) {
      const litEnd = advancePastRustLiteral(attrBody, i);
      if (litEnd === -2) return { error: "Unclosed string literal inside #[tool(...)]" };
      if (litEnd >= 0) {
        i = litEnd;
        continue;
      }
      const ch = attrBody[i++];
      if (OPEN_DELIMS.has(ch)) depth++;
      else if (CLOSE_DELIMS.has(ch)) depth--;
    }

    const segment = attrBody.slice(fieldStart, i++).trim();
    const match = segment.match(/^name\s*=\s*"([^"]+)"$/);
    if (match) names.push(match[1].trim());
    else if (/^name\s*=/.test(segment)) {
      return {
        error: `#[tool(...)] name field must be a double-quoted string literal: ${segment.slice(0, 80)}`,
      };
    }
  }

  return names.length === 1
    ? { name: names[0] }
    : {
        error: `#[tool(...)] attribute expected exactly 1 name field, found ${names.length}: ${attrBody.trim().slice(0, 80)}`,
      };
}

export function findToolAttrCloseParen(stripped, argsStart) {
  let j = argsStart;
  let parenDepth = 1;
  while (j < stripped.length && parenDepth > 0) {
    const litEnd = advancePastRustLiteral(stripped, j);
    if (litEnd === -2) return -2;
    if (litEnd >= 0) {
      j = litEnd;
      continue;
    }
    if (stripped[j] === "(") parenDepth++;
    else if (stripped[j] === ")") parenDepth--;
    j++;
  }
  return parenDepth === 0 ? j : -1;
}

export function validateMcpConfigFile(mcpConfig, errors) {
  if (mcpConfig === PARSE_FAILED) return;
  if (!isPlainObject(mcpConfig)) {
    errors.push("mcp_config.json root must be a JSON object");
    return;
  }
  const server = isPlainObject(mcpConfig.mcpServers)
    ? mcpConfig.mcpServers["agy-chrome-control"]
    : undefined;
  if (!isPlainObject(server)) {
    errors.push('mcp_config.json must define mcpServers["agy-chrome-control"]');
    return;
  }
  if (server.command !== "agy-chrome") {
    errors.push(`mcp_config.json server command must be "agy-chrome", got ${JSON.stringify(server.command)}`);
  }
  if (!Array.isArray(server.args) || server.args.length !== 1 || server.args[0] !== "mcp") {
    errors.push(`mcp_config.json server args must be ["mcp"], got ${JSON.stringify(server.args)}`);
  }
}

export function listFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

export function parseFrontmatter(content) {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(content.replace(/\r\n/g, "\n"));
  if (!m) return null;
  const fields = new Map();
  for (const rawLine of m[1].split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    const key = colon === -1 ? "" : line.slice(0, colon).trim();
    if (!key) return null;
    fields.set(key, line.slice(colon + 1).trim());
  }
  return { fields, body: m[2] };
}
