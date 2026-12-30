import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PARSE_FAILED,
  advancePastRustLiteral,
  extractToolNameFromAttrBody,
  findToolAttrCloseParen,
  isPlainObject,
  listFilesRecursive,
  parseFrontmatter,
  parseJsonFile,
  readTextIfExists,
  stripRustComments,
  validateMcpConfigFile,
} from "./verify-plugin-helpers.mjs";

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

const SECRET_CONTENT_CHECKS = [
  { regex: /\/Users\/[A-Za-z0-9._-]+/, message: "Hardcoded macOS user path" },
  { regex: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/, message: "Hardcoded Windows user path" },
  { regex: /\/home\/[A-Za-z0-9._-]+/, message: "Hardcoded Linux home path" },
  { regex: /BEGIN [A-Z0-9 ]*PRIVATE KEY/, message: "Private key header" },
  { regex: /\.pem\b/i, message: "Disallowed .pem reference" },
];

function fail(errors) {
  console.error("[verify-plugin] FAILED:");
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

function extractMcpToolNames(serverRsPath, errors) {
  const raw = readTextIfExists(serverRsPath, REPO_ROOT, errors);
  if (raw === null) return [];

  const label = "crates/agy-mcp/src/server.rs";
  const stripped = stripRustComments(raw, errors, label);
  if (stripped === null) return [];

  let toolAttrCount = 0;
  const names = [];
  const seen = new Set();
  let i = 0;

  while (i < stripped.length) {
    const litEnd = advancePastRustLiteral(stripped, i);
    if (litEnd === -2) {
      errors.push(`Unclosed string literal in ${label}`);
      return [];
    }
    if (litEnd >= 0) {
      i = litEnd;
      continue;
    }

    if (stripped[i] === "#" && stripped[i + 1] === "[") {
      const match = stripped.slice(i).match(/^#\[\s*tool\s*\(/);
      if (match) {
        toolAttrCount++;
        const argsStart = i + match[0].length;
        const j = findToolAttrCloseParen(stripped, argsStart);
        if (j === -2) {
          errors.push(`Unclosed string literal inside #[tool(...)] in ${label}`);
          return [];
        }
        if (j === -1) {
          errors.push(`Unclosed #[tool(...)] attribute in ${label}`);
          return [];
        }
        const extracted = extractToolNameFromAttrBody(stripped.slice(argsStart, j - 1));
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

function verifyLogoCaseSegments(logoValue, errors) {
  let currentDir = PLUGIN_DIR;
  for (const segment of logoValue.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (currentDir === PLUGIN_DIR) {
        errors.push(`plugin.json logo resolves outside the plugin directory: ${JSON.stringify(logoValue)}`);
        return false;
      }
      currentDir = path.dirname(currentDir);
      continue;
    }
    let entries;
    try {
      entries = fs.readdirSync(currentDir);
    } catch {
      errors.push(`plugin.json logo file does not exist: ${JSON.stringify(logoValue)}`);
      return false;
    }
    if (!entries.includes(segment)) {
      const ciMatch = entries.find((entry) => entry.toLowerCase() === segment.toLowerCase());
      errors.push(
        ciMatch
          ? `plugin.json logo path segment case mismatch: expected "${ciMatch}" on disk, got "${segment}" in ${JSON.stringify(logoValue)}`
          : `plugin.json logo file does not exist: ${JSON.stringify(logoValue)}`,
      );
      return false;
    }
    currentDir = path.join(currentDir, segment);
  }
  return true;
}

function isOutsidePluginDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return !rel || rel.startsWith("..") || path.isAbsolute(rel);
}

function isBlankString(val) {
  return typeof val !== "string" || val.trim() === "";
}

function resolvePluginLogoPath(logoValue, errors) {
  if (isBlankString(logoValue)) {
    errors.push("plugin.json logo must be a non-empty string");
    return null;
  }
  if (logoValue.includes("\\")) {
    errors.push(
      `plugin.json logo must use POSIX "/" relative path separators (backslashes are disallowed), got ${JSON.stringify(logoValue)}`,
    );
    return null;
  }
  if (logoValue.startsWith("/") || /^[A-Za-z]:/.test(logoValue)) {
    errors.push(`plugin.json logo must be a relative path inside the plugin directory, got ${JSON.stringify(logoValue)}`);
    return null;
  }
  const candidate = path.resolve(PLUGIN_DIR, logoValue);
  if (isOutsidePluginDir(PLUGIN_DIR, candidate)) {
    errors.push(`plugin.json logo resolves outside the plugin directory: ${JSON.stringify(logoValue)}`);
    return null;
  }
  if (!verifyLogoCaseSegments(logoValue, errors)) return null;

  let lstat;
  let realPluginDir;
  let realLogoPath;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    errors.push(`plugin.json logo file does not exist: ${JSON.stringify(logoValue)}`);
    return null;
  }
  try {
    realPluginDir = fs.realpathSync(PLUGIN_DIR);
    realLogoPath = fs.realpathSync(candidate);
  } catch {
    errors.push(`plugin.json logo could not be resolved (broken symlink or inaccessible): ${JSON.stringify(logoValue)}`);
    return null;
  }
  if (isOutsidePluginDir(realPluginDir, realLogoPath)) {
    errors.push(
      `plugin.json logo escapes the plugin directory${lstat.isSymbolicLink() ? " via symlink" : ""}: ${JSON.stringify(logoValue)}`,
    );
    return null;
  }
  try {
    if (!fs.statSync(realLogoPath).isFile()) {
      errors.push(`plugin.json logo must point to a regular file: ${JSON.stringify(logoValue)}`);
      return null;
    }
  } catch {
    errors.push(`plugin.json logo file could not be inspected: ${JSON.stringify(logoValue)}`);
    return null;
  }
  return realLogoPath;
}

function readCargoWorkspaceVersion(errors) {
  const raw = readTextIfExists(path.join(REPO_ROOT, "Cargo.toml"), REPO_ROOT, errors);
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

function validatePluginJson(pluginJson, cargoVersion, rootPkg, extPkg, errors) {
  if (pluginJson === PARSE_FAILED) return null;
  if (!isPlainObject(pluginJson)) {
    errors.push("plugin.json root must be a JSON object");
    return null;
  }
  for (const key of Object.keys(pluginJson)) {
    if (!ALLOWED_PLUGIN_KEYS.has(key)) {
      errors.push(`plugin.json has disallowed top-level key: "${key}"`);
    }
  }
  if (pluginJson.name !== "agy-chrome-control") {
    errors.push(`plugin.json name must be "agy-chrome-control", got ${JSON.stringify(pluginJson.name)}`);
  }
  const ver = pluginJson.version;
  for (const field of ["displayName", "description", "version"]) {
    if (isBlankString(pluginJson[field])) {
      errors.push(`plugin.json ${field} must be a non-empty string`);
    }
  }
  if (!isBlankString(ver)) {
    if (cargoVersion && ver !== cargoVersion) {
      errors.push(`plugin.json version "${ver}" does not match Cargo.toml "${cargoVersion}"`);
    }
    for (const [label, pkg] of [
      ["package.json", rootPkg],
      ["extension/package.json", extPkg],
    ]) {
      if (pkg === PARSE_FAILED) continue;
      if (!isPlainObject(pkg) || isBlankString(pkg.version)) {
        errors.push(`${label} must be a JSON object with a non-empty version string`);
      } else if (ver !== pkg.version) {
        errors.push(`plugin.json version "${ver}" does not match ${label} "${pkg.version}"`);
      }
    }
  }
  const logoPath = resolvePluginLogoPath(pluginJson.logo, errors);
  if (!Array.isArray(pluginJson.suggestedPrompts) || pluginJson.suggestedPrompts.length !== 3) {
    errors.push("plugin.json suggestedPrompts must be an array of exactly 3 strings");
  } else {
    for (const [idx, prompt] of pluginJson.suggestedPrompts.entries()) {
      if (isBlankString(prompt)) {
        errors.push(`plugin.json suggestedPrompts[${idx}] must be a non-empty string`);
      }
    }
  }
  return logoPath;
}

function reportMissing(items, allowedSet, prefix, suffix, errors) {
  for (const item of items) {
    if (!allowedSet.has(item)) errors.push(`${prefix}${item}${suffix}`);
  }
}

function validateSkillDoc(expectedMcpTools, errors) {
  const skillRaw = readTextIfExists(
    path.join(PLUGIN_DIR, "skills", "agy-chrome-control", "SKILL.md"),
    REPO_ROOT,
    errors,
  );
  if (skillRaw === null) return;

  const parsed = parseFrontmatter(skillRaw.replace(/^\uFEFF/, ""));
  if (!parsed) {
    errors.push("skills/agy-chrome-control/SKILL.md must have valid --- YAML frontmatter");
  } else {
    for (const field of ["name", "description"]) {
      if (!parsed.fields.get(field)) {
        errors.push(`skills/agy-chrome-control/SKILL.md frontmatter must define non-empty ${field}`);
      }
    }
    if (parsed.body.trim().length === 0) {
      errors.push("skills/agy-chrome-control/SKILL.md body must not be empty");
    }
  }

  const expectedToolSet = new Set(expectedMcpTools);
  const normalizedSkill = skillRaw.replace(/\r\n/g, "\n");
  const bulletTools = new Set();
  for (const match of normalizedSkill.matchAll(/^- `(browser_[a-z0-9_]+)`/gm)) {
    if (bulletTools.has(match[1])) {
      errors.push(`skills/agy-chrome-control/SKILL.md has duplicate tool-reference bullet row for "${match[1]}"`);
    }
    bulletTools.add(match[1]);
  }
  const skillPrefix = "skills/agy-chrome-control/SKILL.md ";
  reportMissing(expectedMcpTools, bulletTools, `${skillPrefix}is missing tool-reference bullet row for "`, '"', errors);
  reportMissing(bulletTools, expectedToolSet, `${skillPrefix}has extra/stale tool-reference bullet row for "`, '"', errors);
  const documentedBacktickTools = new Set();
  for (const match of normalizedSkill.matchAll(/`(browser_[a-z0-9_]+)(?:\s*\([^`\n]*\))?`/g)) {
    documentedBacktickTools.add(match[1]);
  }
  reportMissing(documentedBacktickTools, expectedToolSet, `${skillPrefix}references stale/unknown MCP tool "\``, '\`"', errors);
}

function scanPluginBundleSecrets(errors) {
  for (const filePath of listFilesRecursive(PLUGIN_DIR)) {
    const rel = path.relative(REPO_ROOT, filePath);
    if (filePath.toLowerCase().endsWith(".pem")) {
      errors.push(`Disallowed .pem file present in plugin bundle: ${rel}`);
      continue;
    }
    const content = fs.readFileSync(filePath, "utf8");
    for (const check of SECRET_CONTENT_CHECKS) {
      if (check.regex.test(content)) errors.push(`${check.message} found in ${rel}`);
    }
  }
}

const errors = [];

const pluginJson = parseJsonFile(path.join(PLUGIN_DIR, "plugin.json"), REPO_ROOT, errors);
const cargoVersion = readCargoWorkspaceVersion(errors);
const rootPkg = parseJsonFile(path.join(REPO_ROOT, "package.json"), REPO_ROOT, errors);
const extPkg = parseJsonFile(path.join(REPO_ROOT, "extension", "package.json"), REPO_ROOT, errors);
const expectedMcpTools = extractMcpToolNames(
  path.join(REPO_ROOT, "crates", "agy-mcp", "src", "server.rs"),
  errors,
);

const resolvedLogoPath = validatePluginJson(pluginJson, cargoVersion, rootPkg, extPkg, errors);
validateMcpConfigFile(parseJsonFile(path.join(PLUGIN_DIR, "mcp_config.json"), REPO_ROOT, errors), errors);

if (resolvedLogoPath !== null) {
  const logoRel = path.relative(REPO_ROOT, resolvedLogoPath);
  const logoRaw = fs.readFileSync(resolvedLogoPath, "utf8");
  if (!logoRaw.includes("<svg")) errors.push(`${logoRel} must contain an <svg element`);
  if (/<script\b/i.test(logoRaw)) errors.push(`${logoRel} must not contain <script>`);
  const withoutStandardXmlns = logoRaw.replaceAll('xmlns="http://www.w3.org/2000/svg"', "");
  if (/https?:\/\//i.test(withoutStandardXmlns)) {
    errors.push(`${logoRel} must not contain external http/https references`);
  }
}

const agentsRaw = readTextIfExists(path.join(PLUGIN_DIR, "rules", "AGENTS.md"), REPO_ROOT, errors);
if (agentsRaw !== null) {
  if (agentsRaw.trim().length === 0) errors.push("rules/AGENTS.md must not be empty");
  if (agentsRaw.replace(/^\uFEFF/, "").startsWith("---")) {
    errors.push("rules/AGENTS.md must NOT start with YAML frontmatter (---)");
  }
}

validateSkillDoc(expectedMcpTools, errors);

const readmeRaw = readTextIfExists(path.join(PLUGIN_DIR, "README.md"), REPO_ROOT, errors);
if (readmeRaw !== null && readmeRaw.trim().length === 0) {
  errors.push("plugins/agy-chrome-control/README.md must not be empty");
}

scanPluginBundleSecrets(errors);

if (errors.length > 0) fail(errors);

console.log(
  `[verify-plugin] OK — plugin v${pluginJson.version} matches Cargo.toml, package.json, and extension/package.json, ${expectedMcpTools.length} MCP tools derived from crates/agy-mcp/src/server.rs are documented, all checks passed.`,
);
