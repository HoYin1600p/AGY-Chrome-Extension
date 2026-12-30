import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const PLUGIN_DIR = path.join(REPO_ROOT, "plugins", "agy-chrome-control");

const ALLOWED_PLUGIN_KEYS = new Set([
  "name",
  "displayName",
  "version",
  "description",
  "logo",
  "author",
  "homepage",
  "repository",
  "suggestedPrompts",
]);

const PERSONAL_PATH_PATTERNS = [
  { name: "macOS user path", regex: /\/Users\/[A-Za-z0-9._-]+/ },
  { name: "Windows user path", regex: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/ },
  { name: "Linux home path", regex: /\/home\/[A-Za-z0-9._-]+/ },
];

const PRIVATE_KEY_PATTERN = /BEGIN [A-Z0-9 ]*PRIVATE KEY/;
const PEM_REF_PATTERN = /\.pem\b/i;

function fail(errors) {
  console.error("[verify-plugin] FAILED:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

function readTextIfExists(filePath, errors) {
  if (!fs.existsSync(filePath)) {
    errors.push(`Missing file: ${path.relative(REPO_ROOT, filePath)}`);
    return null;
  }
  return fs.readFileSync(filePath, "utf8");
}

const PARSE_FAILED = Symbol("parse_failed");

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonFile(filePath, errors) {
  const raw = readTextIfExists(filePath, errors);
  if (raw === null) return PARSE_FAILED;
  try {
    return JSON.parse(raw);
  } catch (err) {
    errors.push(`Invalid JSON in ${path.relative(REPO_ROOT, filePath)}: ${err.message}`);
    return PARSE_FAILED;
  }
}

function isRustIdentContinue(ch) {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function matchRustRawStringEnd(src, start) {
  // Check r"...", r#"..."#, br#"..."#, cr#"..."#
  const ch = src[start];
  let idx = start;
  if (ch === "b" || ch === "c") {
    if (isRustIdentContinue(src[start - 1])) return -1;
    if (src[start + 1] !== "r") return -1;
    idx = start + 2;
  } else if (ch === "r") {
    if (isRustIdentContinue(src[start - 1])) return -1;
    idx = start + 1;
  } else {
    return -1;
  }
  let hashes = 0;
  while (idx < src.length && src[idx] === "#") {
    hashes++;
    idx++;
  }
  if (src[idx] !== '"') return -1;
  const closing = '"' + "#".repeat(hashes);
  const endIdx = src.indexOf(closing, idx + 1);
  if (endIdx === -1) return -2; // unclosed raw string
  return endIdx + closing.length;
}

function matchRustCharLiteralEnd(src, start) {
  if (src[start] !== "'" || start + 1 >= src.length) return -1;
  if (src[start + 1] === "\\") {
    const esc = src[start + 2];
    if (esc === undefined) return -1;
    if (
      esc === "n" ||
      esc === "r" ||
      esc === "t" ||
      esc === "0" ||
      esc === "\\" ||
      esc === "'" ||
      esc === '"'
    ) {
      return src[start + 3] === "'" ? start + 4 : -1;
    }
    if (esc === "x") {
      if (
        /[0-9A-Fa-f]{2}/.test(src.slice(start + 3, start + 5)) &&
        src[start + 5] === "'"
      ) {
        return start + 6;
      }
      return -1;
    }
    if (esc === "u" && src[start + 3] === "{") {
      let j = start + 4;
      let hexCount = 0;
      while (j < src.length && src[j] !== "}") {
        if (src[j] === "_") {
          j++;
          continue;
        }
        if (!/[0-9A-Fa-f]/.test(src[j])) return -1;
        hexCount++;
        j++;
      }
      if (hexCount >= 1 && hexCount <= 6 && src[j] === "}" && src[j + 1] === "'") {
        return j + 2;
      }
      return -1;
    }
    return -1;
  }
  const next = src[start + 1];
  if (next === "\n" || next === "\r" || next === "'") return -1;
  const cp = src.codePointAt(start + 1);
  const step = cp !== undefined && cp > 0xffff ? 2 : 1;
  return src[start + 1 + step] === "'" ? start + 1 + step + 1 : -1;
}

function skipRustNormalString(src, start) {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === '"') {
      return i + 1;
    }
    i++;
  }
  return -2; // unclosed string literal
}

function stripRustComments(src, errors, label) {
  const len = src.length;
  let out = "";
  let i = 0;

  while (i < len) {
    const ch = src[i];

    // Raw string literals (r"...", r#"..."#, br#"..."#, cr#"..."#)
    const rawEnd = matchRustRawStringEnd(src, i);
    if (rawEnd === -2) {
      errors.push(`Unclosed raw string literal in ${label}`);
      return null;
    }
    if (rawEnd >= 0) {
      out += src.slice(i, rawEnd);
      i = rawEnd;
      continue;
    }

    // Normal string literals ("...", b"...", c"...")
    if (ch === '"') {
      const strEnd = skipRustNormalString(src, i);
      if (strEnd === -2) {
        errors.push(`Unclosed string literal in ${label}`);
        return null;
      }
      out += src.slice(i, strEnd);
      i = strEnd;
      continue;
    }

    // Char literals (e.g. '"', '\'', '\\', '\u{27}') — skip lifetimes like 'a
    if (ch === "'") {
      const charEnd = matchRustCharLiteralEnd(src, i);
      if (charEnd >= 0) {
        out += src.slice(i, charEnd);
        i = charEnd;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    // Line comments (preserve trailing newline)
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < len && src[i] !== "\n") i++;
      continue;
    }

    // Block comments (nested; replace with space to prevent token fusion)
    if (ch === "/" && src[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      if (depth !== 0) {
        errors.push(`Unclosed block comment in ${label}`);
        return null;
      }
      out += " ";
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

function extractToolNameFromAttrBody(attrBody) {
  const names = [];
  const len = attrBody.length;
  let i = 0;
  let depth = 0;

  while (i < len) {
    // Skip whitespace and commas between top-level fields
    while (i < len && (/\s/.test(attrBody[i]) || attrBody[i] === ",")) i++;
    if (i >= len) break;

    const fieldStart = i;
    let sawNameMatch = null;
    while (i < len) {
      const ch = attrBody[i];
      if (ch === "," && depth === 0) break;

      const rawEnd = matchRustRawStringEnd(attrBody, i);
      if (rawEnd >= 0) {
        i = rawEnd;
        continue;
      }
      if (ch === '"') {
        const strEnd = skipRustNormalString(attrBody, i);
        if (strEnd < 0) return { error: "Unclosed string literal inside #[tool(...)]" };
        i = strEnd;
        continue;
      }
      if (ch === "'") {
        const charEnd = matchRustCharLiteralEnd(attrBody, i);
        if (charEnd >= 0) {
          i = charEnd;
          continue;
        }
      }
      if (ch === "(" || ch === "[" || ch === "{") {
        depth++;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth--;
      }
      i++;
    }

    const segment = attrBody.slice(fieldStart, i).trim();
    sawNameMatch = segment.match(/^name\s*=\s*"([^"]+)"$/);
    if (sawNameMatch) {
      names.push(sawNameMatch[1].trim());
    } else if (/^name\s*=/.test(segment)) {
      return { error: `#[tool(...)] name field must be a double-quoted string literal: ${segment.slice(0, 80)}` };
    }
    if (attrBody[i] === ",") i++;
  }

  if (names.length !== 1) {
    return {
      error: `#[tool(...)] attribute expected exactly 1 name field, found ${names.length}: ${attrBody.trim().slice(0, 80)}`,
    };
  }
  return { name: names[0] };
}

function extractMcpToolNames(serverRsPath, errors) {
  const raw = readTextIfExists(serverRsPath, errors);
  if (raw === null) return [];

  const label = "crates/agy-mcp/src/server.rs";
  const stripped = stripRustComments(raw, errors, label);
  if (stripped === null) return [];

  let toolAttrCount = 0;
  const names = [];
  const seen = new Set();
  const len = stripped.length;
  let i = 0;

  while (i < len) {
    const ch = stripped[i];

    // Skip raw string literals
    const rawEnd = matchRustRawStringEnd(stripped, i);
    if (rawEnd >= 0) {
      i = rawEnd;
      continue;
    }

    // Skip normal string literals
    if (ch === '"') {
      const strEnd = skipRustNormalString(stripped, i);
      if (strEnd < 0) {
        errors.push(`Unclosed string literal in ${label}`);
        return [];
      }
      i = strEnd;
      continue;
    }

    // Skip char literals (e.g. '"')
    if (ch === "'") {
      const charEnd = matchRustCharLiteralEnd(stripped, i);
      if (charEnd >= 0) {
        i = charEnd;
        continue;
      }
    }

    // Match #[tool(...)] strictly outside comments and literals (excluding #[tool_router] / #[tool_handler(...)])
    if (ch === "#" && stripped[i + 1] === "[") {
      const match = stripped.slice(i).match(/^#\[\s*tool\s*\(/);
      if (match) {
        toolAttrCount++;
        const argsStart = i + match[0].length;
        let j = argsStart;
        let parenDepth = 1;
        while (j < len && parenDepth > 0) {
          const inner = stripped[j];
          const innerRawEnd = matchRustRawStringEnd(stripped, j);
          if (innerRawEnd >= 0) {
            j = innerRawEnd;
            continue;
          }
          if (inner === '"') {
            const innerStrEnd = skipRustNormalString(stripped, j);
            if (innerStrEnd < 0) {
              errors.push(`Unclosed string literal inside #[tool(...)] in ${label}`);
              return [];
            }
            j = innerStrEnd;
            continue;
          }
          if (inner === "'") {
            const innerCharEnd = matchRustCharLiteralEnd(stripped, j);
            if (innerCharEnd >= 0) {
              j = innerCharEnd;
              continue;
            }
          }
          if (inner === "(") parenDepth++;
          else if (inner === ")") parenDepth--;
          j++;
        }
        if (parenDepth !== 0) {
          errors.push(`Unclosed #[tool(...)] attribute in ${label}`);
          return [];
        }
        const attrBody = stripped.slice(argsStart, j - 1);
        const extracted = extractToolNameFromAttrBody(attrBody);
        if (extracted.error) {
          errors.push(`${extracted.error} in ${label}`);
          return [];
        }
        const toolName = extracted.name;
        if (!/^[a-z][a-z0-9_]*$/.test(toolName)) {
          errors.push(`Invalid MCP tool name "${toolName}" in ${label}`);
          return [];
        }
        if (seen.has(toolName)) {
          errors.push(`Duplicate MCP tool name "${toolName}" in ${label}`);
          return [];
        }
        seen.add(toolName);
        names.push(toolName);
        i = j;
        continue;
      }
    }
    i++;
  }

  if (names.length !== toolAttrCount) {
    errors.push(
      `Parsed ${names.length} #[tool(...)] attribute(s), but lexer found ${toolAttrCount} #[tool( attribute start(s) in ${label}`,
    );
  }
  if (names.length < 1) {
    errors.push(`Failed to derive any #[tool(...)] names from ${label}`);
  }
  return names;
}

function resolvePluginLogoPath(logoValue, errors) {
  if (typeof logoValue !== "string" || logoValue.trim() === "") {
    errors.push("plugin.json logo must be a non-empty string");
    return null;
  }
  if (logoValue.includes("\\")) {
    errors.push(
      `plugin.json logo must use POSIX "/" relative path separators (backslashes are disallowed), got ${JSON.stringify(logoValue)}`,
    );
    return null;
  }
  if (
    path.isAbsolute(logoValue) ||
    path.win32.isAbsolute(logoValue) ||
    path.posix.isAbsolute(logoValue) ||
    /^[A-Za-z]:/.test(logoValue)
  ) {
    errors.push(`plugin.json logo must be a relative path inside the plugin directory, got ${JSON.stringify(logoValue)}`);
    return null;
  }
  const candidate = path.resolve(PLUGIN_DIR, logoValue);
  const rel = path.relative(PLUGIN_DIR, candidate);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    errors.push(`plugin.json logo resolves outside the plugin directory: ${JSON.stringify(logoValue)}`);
    return null;
  }
  // Enforce exact-case matching against actual on-disk directory entry names
  // (catches mismatches like assets/LOGO.svg on case-insensitive Windows/macOS).
  let currentDir = PLUGIN_DIR;
  for (const segment of logoValue.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (currentDir === PLUGIN_DIR) {
        errors.push(`plugin.json logo resolves outside the plugin directory: ${JSON.stringify(logoValue)}`);
        return null;
      }
      currentDir = path.dirname(currentDir);
      continue;
    }
    let entries;
    try {
      entries = fs.readdirSync(currentDir);
    } catch {
      errors.push(`plugin.json logo file does not exist: ${JSON.stringify(logoValue)}`);
      return null;
    }
    if (!entries.includes(segment)) {
      const ciMatch = entries.find((entry) => entry.toLowerCase() === segment.toLowerCase());
      if (ciMatch) {
        errors.push(
          `plugin.json logo path segment case mismatch: expected "${ciMatch}" on disk, got "${segment}" in ${JSON.stringify(logoValue)}`,
        );
      } else {
        errors.push(`plugin.json logo file does not exist: ${JSON.stringify(logoValue)}`);
      }
      return null;
    }
    currentDir = path.join(currentDir, segment);
  }
  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    errors.push(`plugin.json logo file does not exist: ${JSON.stringify(logoValue)}`);
    return null;
  }
  let realPluginDir;
  let realLogoPath;
  try {
    realPluginDir = fs.realpathSync(PLUGIN_DIR);
    realLogoPath = fs.realpathSync(candidate);
  } catch {
    errors.push(`plugin.json logo could not be resolved (broken symlink or inaccessible): ${JSON.stringify(logoValue)}`);
    return null;
  }
  const realRel = path.relative(realPluginDir, realLogoPath);
  if (realRel === "" || realRel.startsWith("..") || path.isAbsolute(realRel)) {
    errors.push(
      `plugin.json logo escapes the plugin directory${lstat.isSymbolicLink() ? " via symlink" : ""}: ${JSON.stringify(logoValue)}`,
    );
    return null;
  }
  let realStat;
  try {
    realStat = fs.statSync(realLogoPath);
  } catch {
    errors.push(`plugin.json logo file could not be inspected: ${JSON.stringify(logoValue)}`);
    return null;
  }
  if (!realStat.isFile()) {
    errors.push(`plugin.json logo must point to a regular file: ${JSON.stringify(logoValue)}`);
    return null;
  }
  return realLogoPath;
}

function readCargoWorkspaceVersion(errors) {
  const cargoPath = path.join(REPO_ROOT, "Cargo.toml");
  const raw = readTextIfExists(cargoPath, errors);
  if (raw === null) return null;
  const sectionMatch = raw.match(/\[workspace\.package\]([\s\S]*?)(\n\[|$)/);
  if (!sectionMatch) {
    errors.push("Cargo.toml missing [workspace.package] section");
    return null;
  }
  const versionMatch = sectionMatch[1].match(/^\s*version\s*=\s*"([^"]+)"/m);
  if (!versionMatch) {
    errors.push("Cargo.toml [workspace.package] missing version");
    return null;
  }
  return versionMatch[1];
}

function listFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

function parseFrontmatter(content) {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return null;
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return null;
  }
  const block = normalized.slice(4, endIdx);
  const fields = new Map();
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon === -1) return null;
    const key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (!key) return null;
    fields.set(key, value);
  }
  return { fields, body: normalized.slice(endIdx + 5) };
}

const errors = [];

// 1. Validate plugin.json
const pluginJsonPath = path.join(PLUGIN_DIR, "plugin.json");
const pluginJson = parseJsonFile(pluginJsonPath, errors);
const cargoVersion = readCargoWorkspaceVersion(errors);
const rootPkg = parseJsonFile(path.join(REPO_ROOT, "package.json"), errors);
const extPkg = parseJsonFile(path.join(REPO_ROOT, "extension", "package.json"), errors);
const expectedMcpTools = extractMcpToolNames(
  path.join(REPO_ROOT, "crates", "agy-mcp", "src", "server.rs"),
  errors,
);

let resolvedLogoPath = null;

if (pluginJson !== PARSE_FAILED) {
  if (!isPlainObject(pluginJson)) {
    errors.push("plugin.json root must be a JSON object");
  } else {
    const keys = Object.keys(pluginJson);
    for (const key of keys) {
      if (!ALLOWED_PLUGIN_KEYS.has(key)) {
        errors.push(`plugin.json has disallowed top-level key: "${key}"`);
      }
    }
    if (pluginJson.name !== "agy-chrome-control") {
      errors.push(`plugin.json name must be "agy-chrome-control", got ${JSON.stringify(pluginJson.name)}`);
    }
    if (typeof pluginJson.displayName !== "string" || pluginJson.displayName.trim() === "") {
      errors.push("plugin.json displayName must be a non-empty string");
    }
    if (typeof pluginJson.description !== "string" || pluginJson.description.trim() === "") {
      errors.push("plugin.json description must be a non-empty string");
    }
    if (typeof pluginJson.version !== "string" || pluginJson.version.trim() === "") {
      errors.push("plugin.json version must be a non-empty string");
    } else {
      if (cargoVersion && pluginJson.version !== cargoVersion) {
        errors.push(
          `plugin.json version "${pluginJson.version}" does not match Cargo.toml "${cargoVersion}"`,
        );
      }
      if (rootPkg !== PARSE_FAILED) {
        if (!isPlainObject(rootPkg) || typeof rootPkg.version !== "string" || rootPkg.version.trim() === "") {
          errors.push("package.json must be a JSON object with a non-empty version string");
        } else if (pluginJson.version !== rootPkg.version) {
          errors.push(
            `plugin.json version "${pluginJson.version}" does not match package.json "${rootPkg.version}"`,
          );
        }
      }
      if (extPkg !== PARSE_FAILED) {
        if (!isPlainObject(extPkg) || typeof extPkg.version !== "string" || extPkg.version.trim() === "") {
          errors.push("extension/package.json must be a JSON object with a non-empty version string");
        } else if (pluginJson.version !== extPkg.version) {
          errors.push(
            `plugin.json version "${pluginJson.version}" does not match extension/package.json "${extPkg.version}"`,
          );
        }
      }
    }
    resolvedLogoPath = resolvePluginLogoPath(pluginJson.logo, errors);
    if (!Array.isArray(pluginJson.suggestedPrompts) || pluginJson.suggestedPrompts.length !== 3) {
      errors.push("plugin.json suggestedPrompts must be an array of exactly 3 strings");
    } else {
      for (const [idx, prompt] of pluginJson.suggestedPrompts.entries()) {
        if (typeof prompt !== "string" || prompt.trim() === "") {
          errors.push(`plugin.json suggestedPrompts[${idx}] must be a non-empty string`);
        }
      }
    }
  }
}

// 2. Validate mcp_config.json
const mcpConfigPath = path.join(PLUGIN_DIR, "mcp_config.json");
const mcpConfig = parseJsonFile(mcpConfigPath, errors);
if (mcpConfig !== PARSE_FAILED) {
  if (!isPlainObject(mcpConfig)) {
    errors.push("mcp_config.json root must be a JSON object");
  } else {
    const server = isPlainObject(mcpConfig.mcpServers)
      ? mcpConfig.mcpServers["agy-chrome-control"]
      : undefined;
    if (!isPlainObject(server)) {
      errors.push('mcp_config.json must define mcpServers["agy-chrome-control"]');
    } else {
      if (server.command !== "agy-chrome") {
        errors.push(
          `mcp_config.json server command must be "agy-chrome", got ${JSON.stringify(server.command)}`,
        );
      }
      if (
        !Array.isArray(server.args) ||
        server.args.length !== 1 ||
        server.args[0] !== "mcp"
      ) {
        errors.push(
          `mcp_config.json server args must be ["mcp"], got ${JSON.stringify(server.args)}`,
        );
      }
    }
  }
}

// 3. Validate resolved plugin.json logo SVG
if (resolvedLogoPath !== null) {
  const logoRel = path.relative(REPO_ROOT, resolvedLogoPath);
  const logoRaw = fs.readFileSync(resolvedLogoPath, "utf8");
  if (!logoRaw.includes("<svg")) {
    errors.push(`${logoRel} must contain an <svg element`);
  }
  if (/<script\b/i.test(logoRaw)) {
    errors.push(`${logoRel} must not contain <script>`);
  }
  const withoutStandardXmlns = logoRaw.replaceAll('xmlns="http://www.w3.org/2000/svg"', "");
  if (/https?:\/\//i.test(withoutStandardXmlns)) {
    errors.push(`${logoRel} must not contain external http/https references`);
  }
}

// 4. Validate rules/AGENTS.md
const agentsPath = path.join(PLUGIN_DIR, "rules", "AGENTS.md");
const agentsRaw = readTextIfExists(agentsPath, errors);
if (agentsRaw !== null) {
  if (agentsRaw.trim().length === 0) {
    errors.push("rules/AGENTS.md must not be empty");
  }
  if (agentsRaw.replace(/^\uFEFF/, "").startsWith("---")) {
    errors.push("rules/AGENTS.md must NOT start with YAML frontmatter (---)");
  }
}

// 5. Validate skills/agy-chrome-control/SKILL.md
const skillPath = path.join(PLUGIN_DIR, "skills", "agy-chrome-control", "SKILL.md");
const skillRaw = readTextIfExists(skillPath, errors);
if (skillRaw !== null) {
  const parsed = parseFrontmatter(skillRaw.replace(/^\uFEFF/, ""));
  if (!parsed) {
    errors.push("skills/agy-chrome-control/SKILL.md must have valid --- YAML frontmatter");
  } else {
    if (!parsed.fields.get("name")) {
      errors.push("skills/agy-chrome-control/SKILL.md frontmatter must define non-empty name");
    }
    if (!parsed.fields.get("description")) {
      errors.push("skills/agy-chrome-control/SKILL.md frontmatter must define non-empty description");
    }
    if (parsed.body.trim().length === 0) {
      errors.push("skills/agy-chrome-control/SKILL.md body must not be empty");
    }
  }
  const expectedToolSet = new Set(expectedMcpTools);
  const normalizedSkill = skillRaw.replace(/\r\n/g, "\n");
  const bulletTools = new Set();
  const duplicateBulletTools = new Set();
  for (const line of normalizedSkill.split("\n")) {
    const rowMatch = line.match(/^- `(browser_[a-z0-9_]+)`/);
    if (rowMatch) {
      const tool = rowMatch[1];
      if (bulletTools.has(tool)) {
        duplicateBulletTools.add(tool);
      }
      bulletTools.add(tool);
    }
  }
  for (const tool of duplicateBulletTools) {
    errors.push(
      `skills/agy-chrome-control/SKILL.md has duplicate tool-reference bullet row for "${tool}"`,
    );
  }
  for (const tool of expectedMcpTools) {
    if (!bulletTools.has(tool)) {
      errors.push(
        `skills/agy-chrome-control/SKILL.md is missing tool-reference bullet row for "${tool}"`,
      );
    }
  }
  for (const tool of bulletTools) {
    if (!expectedToolSet.has(tool)) {
      errors.push(
        `skills/agy-chrome-control/SKILL.md has extra/stale tool-reference bullet row for "${tool}"`,
      );
    }
  }
  const documentedBacktickTools = new Set();
  for (const match of normalizedSkill.matchAll(/`(browser_[a-z0-9_]+)(?:\s*\([^`\n]*\))?`/g)) {
    documentedBacktickTools.add(match[1]);
  }
  for (const tool of documentedBacktickTools) {
    if (!expectedToolSet.has(tool)) {
      errors.push(
        `skills/agy-chrome-control/SKILL.md references stale/unknown MCP tool "\`${tool}\`"`,
      );
    }
  }
}

// 6. Validate README.md exists and is non-empty
const readmePath = path.join(PLUGIN_DIR, "README.md");
const readmeRaw = readTextIfExists(readmePath, errors);
if (readmeRaw !== null && readmeRaw.trim().length === 0) {
  errors.push("plugins/agy-chrome-control/README.md must not be empty");
}

// 7. Scan all plugin files for personal paths, .pem references, or private key headers
for (const filePath of listFilesRecursive(PLUGIN_DIR)) {
  const rel = path.relative(REPO_ROOT, filePath);
  if (filePath.toLowerCase().endsWith(".pem")) {
    errors.push(`Disallowed .pem file present in plugin bundle: ${rel}`);
    continue;
  }
  const content = fs.readFileSync(filePath, "utf8");
  for (const pattern of PERSONAL_PATH_PATTERNS) {
    if (pattern.regex.test(content)) {
      errors.push(`Hardcoded ${pattern.name} found in ${rel}`);
    }
  }
  if (PRIVATE_KEY_PATTERN.test(content)) {
    errors.push(`Private key header found in ${rel}`);
  }
  if (PEM_REF_PATTERN.test(content)) {
    errors.push(`Disallowed .pem reference found in ${rel}`);
  }
}

if (errors.length > 0) {
  fail(errors);
}

console.log(
  `[verify-plugin] OK — plugin v${pluginJson.version} matches Cargo.toml, package.json, and extension/package.json, ${expectedMcpTools.length} MCP tools derived from crates/agy-mcp/src/server.rs are documented, all checks passed.`,
);
