import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const LEGAL_FILES = ["LICENSE", "THIRD_PARTY_NOTICES.md"];

const EXTENSION_REQUIRED_FILES = [
  "manifest.json",
  "background.js",
  "content/overlay.js",
  "popup.html",
  "sidepanel.html",
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-48.png",
  "icons/icon-128.png",
];

const SUPPORTED_NATIVE_ARCHIVE_SUFFIXES = [
  "x86_64-pc-windows-msvc.zip",
  "aarch64-pc-windows-msvc.zip",
  "x86_64-apple-darwin.tar.gz",
  "aarch64-apple-darwin.tar.gz",
  "x86_64-unknown-linux-gnu.tar.gz",
  "aarch64-unknown-linux-gnu.tar.gz",
];

const ARCHIVE_CANDIDATE_PATTERN = /^agy-chrome-.*\.(zip|tar\.gz|tgz|tar|crx|7z|gz|xz|bz2)$/i;

const PLUGIN_ALLOWED_FILES = new Set([
  "README.md",
  "assets/logo.svg",
  "mcp_config.json",
  "plugin.json",
  "rules/AGENTS.md",
  "skills/agy-chrome-control/SKILL.md",
]);

const DISALLOWED_ARCHIVE_EXTENSIONS = [".pem", ".log", ".stackdump"];

// Fixed DOS timestamp: 1980-01-01 00:00:00 for deterministic ZIP archives.
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021;
const ZIP_UTF8_FLAG = 0x0800;

const GENERIC_USERNAMES = new Set([
  "root",
  "user",
  "admin",
  "runner",
  "build",
  "builder",
  "ubuntu",
  "runneradmin",
  "main",
  "test",
  "host",
]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function usage() {
  return [
    "Usage: node scripts/package-release.mjs [options]",
    "",
    "Options:",
    "  --out-dir <path>        Output directory (default: ../dist-release)",
    "  --skip-rust-build       Skip cargo release build and package existing binary",
    "  --skip-extension-build  Skip fresh extension build/build:cws runs",
    "  --allow-dirty           Allow packaging from a dirty git working tree",
    "  --allow-unpinned        Allow unpacked extension manifest without a pinned key",
    "  --target <triple>       Rust target triple (default: host triple from rustc -vV)",
    "  --help                  Show this help message",
  ].join("\n");
}

function parseArgs(argv) {
  let outDir = path.resolve(REPO_ROOT, "..", "dist-release");
  let skipRustBuild = false;
  let skipExtensionBuild = false;
  let allowDirty = false;
  let allowUnpinned = false;
  let targetArg = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    } else if (arg === "--skip-rust-build") {
      skipRustBuild = true;
    } else if (arg === "--skip-extension-build") {
      skipExtensionBuild = true;
    } else if (arg === "--allow-dirty") {
      allowDirty = true;
    } else if (arg === "--allow-unpinned") {
      allowUnpinned = true;
    } else if (arg === "--out-dir") {
      const value = argv[++i];
      if (!value) throw new Error("Missing value for --out-dir");
      outDir = path.resolve(value);
    } else if (arg.startsWith("--out-dir=")) {
      const value = arg.slice("--out-dir=".length);
      if (!value) throw new Error("Missing value for --out-dir");
      outDir = path.resolve(value);
    } else if (arg === "--target") {
      const value = argv[++i];
      if (!value) throw new Error("Missing value for --target");
      targetArg = value.trim();
    } else if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length).trim();
      if (!value) throw new Error("Missing value for --target");
      targetArg = value;
    } else {
      throw new Error(`Unknown argument: ${arg}\n${usage()}`);
    }
  }

  return {
    outDir,
    skipRustBuild,
    skipExtensionBuild,
    allowDirty,
    allowUnpinned,
    targetArg,
  };
}

function readJsonFile(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing required file (${label}): ${path.relative(REPO_ROOT, filePath)}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readCargoWorkspaceVersion(cargoTomlPath) {
  if (!fs.existsSync(cargoTomlPath)) {
    throw new Error(`Missing Cargo.toml: ${cargoTomlPath}`);
  }
  const raw = fs.readFileSync(cargoTomlPath, "utf8");
  const sectionMatch = raw.match(/^\[workspace\.package\][ \t]*\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/m);
  if (!sectionMatch) {
    throw new Error("Could not find [workspace.package] section in Cargo.toml");
  }
  const verMatch = sectionMatch[1].match(/^version\s*=\s*"([^"]+)"/m);
  if (!verMatch) {
    throw new Error("Could not parse [workspace.package] version in Cargo.toml");
  }
  return verMatch[1];
}

function verifyVersionParity() {
  const cargoVersion = readCargoWorkspaceVersion(path.join(REPO_ROOT, "Cargo.toml"));
  const rootPkgVersion = readJsonFile(path.join(REPO_ROOT, "package.json"), "package.json").version;
  const extPkgVersion = readJsonFile(
    path.join(REPO_ROOT, "extension", "package.json"),
    "extension/package.json",
  ).version;
  const pluginVersion = readJsonFile(
    path.join(REPO_ROOT, "plugins", "agy-chrome-control", "plugin.json"),
    "plugins/agy-chrome-control/plugin.json",
  ).version;

  const entries = [
    ["Cargo.toml", cargoVersion],
    ["package.json", rootPkgVersion],
    ["extension/package.json", extPkgVersion],
    ["plugins/agy-chrome-control/plugin.json", pluginVersion],
  ];

  for (const [label, value] of entries) {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`Invalid version in ${label}: ${JSON.stringify(value)}`);
    }
  }

  const mismatch = entries.some(([, value]) => value !== cargoVersion);
  if (mismatch) {
    const summary = entries.map(([label, value]) => `${label}=${value}`).join(", ");
    throw new Error(`Version mismatch across workspace manifests: ${summary}`);
  }

  if (!/^[0-9A-Za-z._+-]+$/.test(cargoVersion)) {
    throw new Error(`Version contains unsupported filename characters: ${cargoVersion}`);
  }

  return cargoVersion;
}

function ensureCleanGitTree(allowDirty) {
  if (allowDirty) {
    console.log("[package-release] Skipping clean git tree check (--allow-dirty).");
    return;
  }
  const status = execFileSync("git", ["status", "--porcelain"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
  if (status.length > 0) {
    throw new Error(
      "Git working tree is dirty. Commit/stash changes or re-run with --allow-dirty.",
    );
  }
}

function ensureLegalFilesExist() {
  const files = [];
  for (const relName of LEGAL_FILES) {
    const fullPath = path.join(REPO_ROOT, relName);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing required legal notice file: ${relName}`);
    }
    files.push({ name: relName, sourcePath: fullPath });
  }
  return files;
}

function detectHostTriple() {
  const output = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
  const match = output.match(/^host:\s*(\S+)$/m);
  if (!match) {
    throw new Error("Could not determine host target triple from `rustc -vV`");
  }
  return match[1];
}

function stripTrailingSeparators(rawPath) {
  const resolved = path.resolve(rawPath);
  if (resolved === path.parse(resolved).root) {
    return resolved;
  }
  return resolved.replace(/[\\/]+$/, "");
}

function buildRemapFlags(repoRoot, homeDir, cargoHome, rustupHome) {
  const mappings = [];
  if (homeDir) {
    mappings.push({ from: stripTrailingSeparators(homeDir), to: "/home/builder", priority: 0 });
  }
  if (cargoHome) {
    mappings.push({ from: stripTrailingSeparators(cargoHome), to: "/cargo", priority: 1 });
  }
  if (rustupHome) {
    mappings.push({ from: stripTrailingSeparators(rustupHome), to: "/rustup", priority: 1 });
  }
  if (repoRoot) {
    mappings.push({ from: stripTrailingSeparators(repoRoot), to: "/src", priority: 2 });
  }

  // rustc evaluates --remap-path-prefix as last-match-wins, so emit shorter
  // prefixes first and longer/more-specific prefixes last. That ensures
  // REPO_ROOT=/src, CARGO_HOME=/cargo, and RUSTUP_HOME=/rustup take precedence
  // when nested inside homeDir.
  mappings.sort((a, b) => {
    if (a.from.length !== b.from.length) return a.from.length - b.from.length;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return compareAscii(a.from, b.from);
  });

  const seen = new Set();
  const flags = [];
  for (const mapping of mappings) {
    if (!mapping.from || seen.has(mapping.from)) continue;
    seen.add(mapping.from);
    flags.push(`--remap-path-prefix=${mapping.from}=${mapping.to}`);
  }
  return flags;
}

function buildRustBinary(targetArg, targetTriple) {
  const homeDir = os.homedir();
  const cargoHome = process.env.CARGO_HOME || path.join(homeDir, ".cargo");
  const rustupHome = process.env.RUSTUP_HOME || path.join(homeDir, ".rustup");

  const remapFlags = buildRemapFlags(REPO_ROOT, homeDir, cargoHome, rustupHome);
  const rustFlagItems = [...remapFlags, "-C", "strip=symbols"];
  const env = {
    ...process.env,
    CARGO_PROFILE_RELEASE_STRIP: "true",
  };

  const hasWhitespace = rustFlagItems.some((flag) => /\s/.test(flag));
  if (hasWhitespace) {
    delete env.RUSTFLAGS;
    env.CARGO_ENCODED_RUSTFLAGS = rustFlagItems.join("\x1f");
  } else {
    delete env.CARGO_ENCODED_RUSTFLAGS;
    env.RUSTFLAGS = rustFlagItems.join(" ");
  }

  const cargoArgs = ["build", "--release", "--locked", "--bin", "agy-chrome"];
  if (targetArg) {
    cargoArgs.push("--target", targetArg);
  }

  console.log(`[package-release] Running cargo build for ${targetTriple}...`);
  execFileSync("cargo", cargoArgs, {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
  });
}

function buildExtensionBundles() {
  const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
  const npmOpts = {
    cwd: REPO_ROOT,
    stdio: "inherit",
    shell: process.platform === "win32",
  };

  console.log("[package-release] Building unpacked extension bundle...");
  execFileSync(npmCmd, ["--prefix", "extension", "run", "build"], npmOpts);

  console.log("[package-release] Building CWS extension bundle...");
  execFileSync(npmCmd, ["--prefix", "extension", "run", "build:cws"], npmOpts);
}

function codesignIfDarwin(binaryPath, targetTriple) {
  if (process.platform === "darwin" && targetTriple.includes("apple-darwin")) {
    console.log("[package-release] Ad-hoc codesigning macOS binary...");
    execFileSync("codesign", ["--force", "--sign", "-", binaryPath], { stdio: "inherit" });
    execFileSync("codesign", ["--verify", "--verbose=2", binaryPath], { stdio: "inherit" });
  }
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function scanBinaryForLeaks(binaryPath) {
  const bytes = fs.readFileSync(binaryPath);
  const latin1 = bytes.toString("latin1");

  const homeDir = os.homedir();
  const cargoHome = process.env.CARGO_HOME || path.join(homeDir, ".cargo");
  const rustupHome = process.env.RUSTUP_HOME || path.join(homeDir, ".rustup");

  const pathChecks = [];
  const addPathCheck = (category, rawPath) => {
    if (!rawPath || rawPath.length < 3) return;
    const normalized = stripTrailingSeparators(rawPath);
    const needles = new Set([normalized, normalized.replace(/\\/g, "/")]);
    for (const needle of needles) {
      if (needle.length >= 3) {
        pathChecks.push({ category, needle });
      }
    }
  };

  addPathCheck("repo_root", REPO_ROOT);
  addPathCheck("home_dir", homeDir);
  addPathCheck("cargo_home", cargoHome);
  addPathCheck("rustup_home", rustupHome);

  const matchedCategories = new Set();
  for (const check of pathChecks) {
    if (latin1.includes(check.needle)) {
      matchedCategories.add(check.category);
    }
  }

  let username = "";
  try {
    username = os.userInfo().username || "";
  } catch {
    username = "";
  }
  const trimmedUsername = username.trim();
  if (trimmedUsername.length >= 4 && !GENERIC_USERNAMES.has(trimmedUsername.toLowerCase())) {
    const escaped = escapeRegExp(trimmedUsername);
    const boundaryPattern = new RegExp(`(^|[^A-Za-z0-9_-])${escaped}([^A-Za-z0-9_-]|$)`, "i");
    if (boundaryPattern.test(latin1)) {
      matchedCategories.add("username");
    }
  }

  if (matchedCategories.size > 0) {
    const categories = Array.from(matchedCategories).sort(compareAscii).join(", ");
    throw new Error(
      `Release binary failed privacy/path leak scan. Matched categories: ${categories}`,
    );
  }

  console.log("[package-release] Binary leak scan passed.");
}

function validateZipEntryName(entryName) {
  if (typeof entryName !== "string" || entryName.length === 0) {
    throw new Error("ZIP entry name must be a non-empty string");
  }
  if (entryName.includes("\\")) {
    throw new Error(`ZIP entry contains backslash separator: ${entryName}`);
  }
  if (entryName.startsWith("/")) {
    throw new Error(`ZIP entry must not start with '/': ${entryName}`);
  }
  if (entryName.includes("\0")) {
    throw new Error(`ZIP entry contains NUL byte: ${JSON.stringify(entryName)}`);
  }
  const segments = entryName.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`ZIP entry contains parent traversal segment '..': ${entryName}`);
  }
  if (segments.some((seg) => seg === "" || seg === ".")) {
    throw new Error(`ZIP entry contains invalid path segment: ${entryName}`);
  }
}

function collectDirectoryFiles(srcDir, prefix = "") {
  const out = [];
  const dirents = fs.readdirSync(srcDir, { withFileTypes: true });
  dirents.sort((a, b) => compareAscii(a.name, b.name));

  for (const dirent of dirents) {
    const fullPath = path.join(srcDir, dirent.name);
    const relName = prefix ? `${prefix}/${dirent.name}` : dirent.name;
    if (dirent.isDirectory()) {
      out.push(...collectDirectoryFiles(fullPath, relName));
    } else if (dirent.isFile()) {
      validateZipEntryName(relName);
      out.push({ name: relName, sourcePath: fullPath });
    } else {
      throw new Error(`Unsupported non-regular filesystem entry in archive source: ${fullPath}`);
    }
  }
  return out;
}

function writeDeterministicZip(dstZip, fileEntries) {
  const resolvedDst = path.resolve(dstZip);
  fs.rmSync(resolvedDst, { force: true });

  if (fileEntries.length === 0) {
    throw new Error(`Refusing to create empty ZIP archive: ${resolvedDst}`);
  }
  if (fileEntries.length >= 0xffff) {
    throw new Error(`ZIP archive exceeds ZIP32 entry limit: ${fileEntries.length}`);
  }

  const byName = new Map();
  for (const entry of fileEntries) {
    validateZipEntryName(entry.name);
    if (byName.has(entry.name)) {
      const existing = byName.get(entry.name);
      const existingBytes = fs.readFileSync(existing.sourcePath);
      const candidateBytes = fs.readFileSync(entry.sourcePath);
      if (!existingBytes.equals(candidateBytes)) {
        throw new Error(`Conflicting duplicate ZIP entry "${entry.name}" for ${resolvedDst}`);
      }
      continue;
    }
    byName.set(entry.name, entry);
  }

  const sortedEntries = Array.from(byName.values()).sort((a, b) => compareAscii(a.name, b.name));
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of sortedEntries) {
    const rawData = fs.readFileSync(entry.sourcePath);
    const stat = fs.statSync(entry.sourcePath);
    const fileCrc = crc32(rawData);
    const deflated = zlib.deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.length < rawData.length;
    const method = useDeflate ? 8 : 0;
    const compData = useDeflate ? deflated : rawData;

    const nameBuf = Buffer.from(entry.name, "utf8");
    const isNonAscii = !/^[\x00-\x7f]*$/.test(entry.name);
    const flags = isNonAscii ? ZIP_UTF8_FLAG : 0;

    if (
      offset >= 0xffffffff ||
      compData.length >= 0xffffffff ||
      rawData.length >= 0xffffffff
    ) {
      throw new Error(`ZIP archive exceeds ZIP32 size limit at entry "${entry.name}"`);
    }

    const unixMode = (stat.mode & 0o111) !== 0 ? 0o100755 : 0o100644;
    const externalAttrs = (unixMode << 16) >>> 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(fileCrc, 14);
    localHeader.writeUInt32LE(compData.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compData);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(fileCrc, 16);
    centralHeader.writeUInt32LE(compData.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttrs, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compData.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const cdOffset = offset;
  const cdSize = centralDir.length;
  if (cdOffset >= 0xffffffff || cdSize >= 0xffffffff) {
    throw new Error(`ZIP archive central directory exceeds ZIP32 limit: ${resolvedDst}`);
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sortedEntries.length, 8);
  eocd.writeUInt16LE(sortedEntries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.writeFileSync(resolvedDst, Buffer.concat([...localParts, centralDir, eocd]));
}

function isDisallowedArchiveFilename(entryName) {
  const lower = entryName.toLowerCase();
  return DISALLOWED_ARCHIVE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function assertNoDisallowedArchiveFiles(entries, label) {
  const disallowed = [];
  for (const entry of entries) {
    if (isDisallowedArchiveFilename(entry.name)) {
      disallowed.push(entry.name);
    }
  }
  if (disallowed.length > 0) {
    throw new Error(
      `Disallowed file(s) found in ${label}: ${disallowed.sort(compareAscii).join(", ")}`,
    );
  }
}

function validateExtensionBundleFiles(extDir, files, label) {
  const filesByName = new Map(files.map((entry) => [entry.name, entry]));
  const missingCore = EXTENSION_REQUIRED_FILES.filter((name) => !filesByName.has(name));
  if (missingCore.length > 0) {
    throw new Error(
      `Missing required extension file(s) in ${label}: ${missingCore.join(", ")}`,
    );
  }

  const requiredEntries = new Set(EXTENSION_REQUIRED_FILES);
  const attrPattern = /(?<![\w-])(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

  for (const htmlName of ["popup.html", "sidepanel.html"]) {
    const htmlEntry = filesByName.get(htmlName);
    const htmlPath = htmlEntry ? htmlEntry.sourcePath : path.join(extDir, htmlName);
    const htmlContent = fs.readFileSync(htmlPath, "utf8").replace(/<!--[\s\S]*?-->/g, "");

    for (const match of htmlContent.matchAll(attrPattern)) {
      const rawValue = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      if (rawValue.length === 0 || rawValue.startsWith("#")) {
        continue;
      }
      const lower = rawValue.toLowerCase();
      if (
        lower.startsWith("http:") ||
        lower.startsWith("https:") ||
        lower.startsWith("data:") ||
        lower.startsWith("chrome-extension:")
      ) {
        continue;
      }

      const withoutQueryOrHash = rawValue.split(/[?#]/, 1)[0];
      if (withoutQueryOrHash.length === 0) {
        continue;
      }
      if (withoutQueryOrHash.includes("\\")) {
        throw new Error(
          `Asset path in ${label}/${htmlName} contains disallowed backslash: ${rawValue}`,
        );
      }

      let assetPath = withoutQueryOrHash;
      while (assetPath.startsWith("./") || assetPath.startsWith("/")) {
        assetPath = assetPath.startsWith("./") ? assetPath.slice(2) : assetPath.slice(1);
      }
      if (assetPath.length === 0) {
        continue;
      }

      const segments = assetPath.split("/");
      if (segments.some((seg) => seg === "..")) {
        throw new Error(
          `Asset path in ${label}/${htmlName} contains disallowed parent traversal '..': ${rawValue}`,
        );
      }

      if (!filesByName.has(assetPath)) {
        throw new Error(
          `Missing asset "${assetPath}" referenced by ${htmlName} in ${label} (from "${rawValue}")`,
        );
      }
      requiredEntries.add(assetPath);
    }
  }

  for (const legalName of LEGAL_FILES) {
    requiredEntries.add(legalName);
  }

  return Array.from(requiredEntries).sort(compareAscii);
}

function collectPluginFiles(pluginDir) {
  const allFiles = collectDirectoryFiles(pluginDir);
  assertNoDisallowedArchiveFiles(allFiles, "plugins/agy-chrome-control");

  const dotfiles = allFiles
    .filter((entry) => entry.name.split("/").some((seg) => seg.startsWith(".")))
    .map((entry) => entry.name);
  if (dotfiles.length > 0) {
    throw new Error(
      `Disallowed dotfile(s) found in plugins/agy-chrome-control: ${dotfiles.sort(compareAscii).join(", ")}`,
    );
  }

  const unexpected = allFiles
    .filter((entry) => !PLUGIN_ALLOWED_FILES.has(entry.name))
    .map((entry) => entry.name);
  if (unexpected.length > 0) {
    throw new Error(
      `Unexpected non-allowlisted file(s) in plugins/agy-chrome-control: ${unexpected.sort(compareAscii).join(", ")}`,
    );
  }

  const foundNames = new Set(allFiles.map((entry) => entry.name));
  const missing = Array.from(PLUGIN_ALLOWED_FILES)
    .filter((name) => !foundNames.has(name))
    .sort(compareAscii);
  if (missing.length > 0) {
    throw new Error(
      `Missing required allowlisted file(s) in plugins/agy-chrome-control: ${missing.join(", ")}`,
    );
  }

  return allFiles;
}

function runVerifyPlugin() {
  const verifyScript = path.join(REPO_ROOT, "scripts", "verify-plugin.mjs");
  if (!fs.existsSync(verifyScript)) {
    throw new Error(`Missing plugin verification script: ${path.relative(REPO_ROOT, verifyScript)}`);
  }
  console.log("[package-release] Running scripts/verify-plugin.mjs...");
  execFileSync(process.execPath, [verifyScript], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
}

function readZipEntryData(buf, entry, cdOffset, label) {
  const localOffset = entry.localHeaderOffset;
  if (localOffset + 30 > cdOffset) {
    throw new Error(
      `ZIP local header exceeds Central Directory offset for "${entry.name}" in ${label}`,
    );
  }
  if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
    throw new Error(`Invalid ZIP local header signature for "${entry.name}" in ${label}`);
  }

  const localFlags = buf.readUInt16LE(localOffset + 6);
  const localMethod = buf.readUInt16LE(localOffset + 8);
  const localCrc = buf.readUInt32LE(localOffset + 14);
  const localCompressedSize = buf.readUInt32LE(localOffset + 18);
  const localUncompressedSize = buf.readUInt32LE(localOffset + 22);
  const localNameLen = buf.readUInt16LE(localOffset + 26);
  const localExtraLen = buf.readUInt16LE(localOffset + 28);

  const localNameStart = localOffset + 30;
  const localNameEnd = localNameStart + localNameLen;
  const dataStart = localNameEnd + localExtraLen;
  if (dataStart > cdOffset) {
    throw new Error(
      `ZIP local header metadata exceeds Central Directory offset for "${entry.name}" in ${label}`,
    );
  }

  const localNameBytes = buf.subarray(localNameStart, localNameEnd);
  if (localNameBytes.length !== entry.nameBytes.length || !localNameBytes.equals(entry.nameBytes)) {
    throw new Error(
      `ZIP local header filename mismatch for "${entry.name}" in ${label}`,
    );
  }
  if ((entry.flags & ~ZIP_UTF8_FLAG) !== 0) {
    throw new Error(
      `Unsupported ZIP general-purpose bit flags 0x${entry.flags.toString(16)} for "${entry.name}" in ${label}`,
    );
  }
  if (localFlags !== entry.flags) {
    throw new Error(
      `ZIP local/central general-purpose bit flag mismatch for "${entry.name}" in ${label}: local=0x${localFlags.toString(16)}, central=0x${entry.flags.toString(16)}`,
    );
  }
  if (localMethod !== entry.method) {
    throw new Error(
      `ZIP local/central compression method mismatch for "${entry.name}" in ${label}: local=${localMethod}, central=${entry.method}`,
    );
  }
  if (localCrc !== entry.crc) {
    throw new Error(
      `ZIP local/central CRC-32 mismatch for "${entry.name}" in ${label}: local=0x${localCrc.toString(16)}, central=0x${entry.crc.toString(16)}`,
    );
  }
  if (localCompressedSize !== entry.compressedSize) {
    throw new Error(
      `ZIP local/central compressed size mismatch for "${entry.name}" in ${label}: local=${localCompressedSize}, central=${entry.compressedSize}`,
    );
  }
  if (localUncompressedSize !== entry.uncompressedSize) {
    throw new Error(
      `ZIP local/central uncompressed size mismatch for "${entry.name}" in ${label}: local=${localUncompressedSize}, central=${entry.uncompressedSize}`,
    );
  }

  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > cdOffset) {
    throw new Error(
      `ZIP entry data exceeds Central Directory offset for "${entry.name}" in ${label}`,
    );
  }

  const compData = buf.subarray(dataStart, dataEnd);
  let rawData;
  if (entry.method === 0) {
    rawData = compData;
  } else if (entry.method === 8) {
    rawData = zlib.inflateRawSync(compData);
  } else {
    throw new Error(
      `Unsupported ZIP compression method ${entry.method} for "${entry.name}" in ${label}`,
    );
  }
  if (rawData.length !== entry.uncompressedSize) {
    throw new Error(
      `ZIP size mismatch for "${entry.name}" in ${label}: expected ${entry.uncompressedSize}, got ${rawData.length}`,
    );
  }
  const actualCrc = crc32(rawData);
  if (actualCrc !== entry.crc) {
    throw new Error(`ZIP CRC-32 mismatch for "${entry.name}" in ${label}`);
  }
  return { rawData, dataEnd };
}

function verifyZipArchive(zipPath, { requiredEntries = [], manifestExpectation = null } = {}) {
  const label = path.basename(zipPath);
  const buf = fs.readFileSync(zipPath);
  if (buf.length < 22) {
    throw new Error(`ZIP archive too small to contain EOCD: ${label}`);
  }

  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error(`Missing or invalid End of Central Directory record in ${label}`);
  }

  const eocdCommentLen = buf.readUInt16LE(eocdOffset + 20);
  if (eocdOffset + 22 + eocdCommentLen !== buf.length) {
    throw new Error(`Trailing data detected beyond End of Central Directory in ${label}`);
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdDiskNum = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdDiskNum !== 0 || diskEntries !== totalEntries) {
    throw new Error(`Unsupported multi-disk ZIP structure in ${label}`);
  }
  if (totalEntries === 0) {
    throw new Error(`ZIP archive contains zero entries: ${label}`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error(`Central Directory exceeds archive bounds in ${label}`);
  }
  if (cdOffset + cdSize !== eocdOffset) {
    throw new Error(`Unexpected gap between Central Directory and EOCD in ${label}`);
  }

  const entries = new Map();
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > eocdOffset) {
      throw new Error(`Truncated Central Directory entry ${i} in ${label}`);
    }
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid Central Directory header signature at entry ${i} in ${label}`);
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const diskNumberStart = buf.readUInt16LE(cursor + 34);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > eocdOffset) {
      throw new Error(`Truncated Central Directory entry metadata at entry ${i} in ${label}`);
    }

    const nameBytes = buf.subarray(cursor + 46, cursor + 46 + nameLen);
    const name = nameBytes.toString("utf8");
    validateZipEntryName(name);
    if ((flags & ~ZIP_UTF8_FLAG) !== 0) {
      throw new Error(
        `Unsupported ZIP general-purpose bit flags 0x${flags.toString(16)} for "${name}" in ${label}`,
      );
    }
    if (diskNumberStart !== 0) {
      throw new Error(
        `Unsupported multi-disk entry (diskNumberStart=${diskNumberStart}) for "${name}" in ${label}`,
      );
    }
    if (entries.has(name)) {
      throw new Error(`Duplicate entry "${name}" found in ${label}`);
    }

    entries.set(name, {
      name,
      nameBytes,
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    cursor = headerEnd;
  }

  if (cursor !== cdOffset + cdSize) {
    throw new Error(`Central Directory size mismatch in ${label}`);
  }

  // Reconcile every Local File Header against Central Directory, enforce
  // non-overlapping bounds strictly before cdOffset, and decompress + verify
  // uncompressed size and CRC-32 for every entry.
  const entriesByOffset = Array.from(entries.values()).sort(
    (a, b) => a.localHeaderOffset - b.localHeaderOffset,
  );
  let prevEnd = 0;
  let manifestRaw = null;
  for (const entry of entriesByOffset) {
    if (entry.localHeaderOffset < prevEnd) {
      throw new Error(
        `Overlapping ZIP entry "${entry.name}" at offset ${entry.localHeaderOffset} (previous ended at ${prevEnd}) in ${label}`,
      );
    }
    const { rawData, dataEnd } = readZipEntryData(buf, entry, cdOffset, label);
    prevEnd = dataEnd;
    if (entry.name === "manifest.json") {
      manifestRaw = rawData;
    }
  }

  for (const required of requiredEntries) {
    if (!entries.has(required)) {
      throw new Error(`Missing required entry "${required}" in ${label}`);
    }
  }

  if (manifestExpectation) {
    if (manifestRaw === null) {
      throw new Error(`Missing manifest.json inside ${label}`);
    }
    const manifest = JSON.parse(manifestRaw.toString("utf8"));

    if (manifestExpectation.expectedVersion && manifest.version !== manifestExpectation.expectedVersion) {
      throw new Error(
        `manifest.json version mismatch inside ${label}: expected ${manifestExpectation.expectedVersion}, got ${manifest.version}`,
      );
    }
    if (manifestExpectation.forbidKey && "key" in manifest) {
      throw new Error(`CWS manifest.json inside ${label} must omit "key"`);
    }
    if (
      manifestExpectation.requireKey &&
      (typeof manifest.key !== "string" || manifest.key.trim().length === 0)
    ) {
      throw new Error(
        `Unpacked manifest.json inside ${label} must contain a non-empty string "key"`,
      );
    }
  }

  console.log(`[package-release] Verified ZIP archive ${label} (${entries.size} entries).`);
}

function zipFileWithLegal(srcFile, dstZip, legalFiles) {
  const resolvedSrc = path.resolve(srcFile);
  const entries = [
    { name: path.basename(resolvedSrc), sourcePath: resolvedSrc },
    ...legalFiles,
  ];
  writeDeterministicZip(dstZip, entries);
}

function tarGzFileWithLegal(srcFile, dstArchive, legalFiles) {
  const resolvedSrc = path.resolve(srcFile);
  const resolvedDst = path.resolve(dstArchive);
  fs.rmSync(resolvedDst, { force: true });

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-chrome-tar-"));
  try {
    const binName = path.basename(resolvedSrc);
    const stagedBin = path.join(stageDir, binName);
    fs.copyFileSync(resolvedSrc, stagedBin);
    fs.chmodSync(stagedBin, fs.statSync(resolvedSrc).mode);

    const archiveMembers = [binName];
    for (const legal of legalFiles) {
      const stagedLegal = path.join(stageDir, legal.name);
      fs.copyFileSync(legal.sourcePath, stagedLegal);
      archiveMembers.push(legal.name);
    }

    execFileSync("tar", ["-czf", resolvedDst, "-C", stageDir, ...archiveMembers], {
      stdio: "inherit",
    });
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function getRecognizedArchiveNames(version) {
  return new Set([
    ...SUPPORTED_NATIVE_ARCHIVE_SUFFIXES.map((suffix) => `agy-chrome-${version}-${suffix}`),
    `agy-chrome-extension-${version}-unpacked.zip`,
    `agy-chrome-extension-${version}-cws.zip`,
    `agy-chrome-control-plugin-${version}.zip`,
  ]);
}

function listArchiveCandidates(outDir) {
  return fs
    .readdirSync(outDir, { withFileTypes: true })
    .filter((dirent) => dirent.isFile() && ARCHIVE_CANDIDATE_PATTERN.test(dirent.name))
    .map((dirent) => dirent.name)
    .sort(compareAscii);
}

function assertNoStaleArchives(outDir, version) {
  if (!fs.existsSync(outDir)) {
    return [];
  }
  const recognized = getRecognizedArchiveNames(version);
  const candidates = listArchiveCandidates(outDir);
  const unrecognized = candidates.filter((name) => !recognized.has(name));
  if (unrecognized.length > 0) {
    throw new Error(
      `Unrecognized or stale-version archive(s) in ${outDir} (expected v${version}): ${unrecognized.join(", ")}`,
    );
  }
  return candidates;
}

function writeAndVerifyChecksums(outDir, version, createdNames = []) {
  const artifactNames = assertNoStaleArchives(outDir, version);
  if (artifactNames.length === 0) {
    throw new Error(`No recognized v${version} agy-chrome release artifacts found in ${outDir}`);
  }

  const createdSet = new Set(createdNames);
  const inherited = artifactNames.filter((name) => !createdSet.has(name));
  if (inherited.length > 0) {
    console.log(
      `[package-release] Note: inheriting pre-existing v${version} archive(s) into SHA256SUMS.txt: ${inherited.join(", ")}`,
    );
  }

  const lines = artifactNames.map((name) => `${sha256File(path.join(outDir, name))}  ${name}`);
  const checksumPath = path.join(outDir, "SHA256SUMS.txt");
  fs.writeFileSync(checksumPath, `${lines.join("\n")}\n`, "utf8");

  const written = fs.readFileSync(checksumPath, "utf8").trimEnd().split("\n");
  if (written.length !== artifactNames.length) {
    throw new Error(
      `SHA256SUMS.txt line count mismatch: expected ${artifactNames.length}, got ${written.length}`,
    );
  }

  for (let i = 0; i < written.length; i++) {
    const match = written[i].match(/^([0-9a-f]{64})  (.+)$/);
    if (!match) {
      throw new Error(`Invalid line format in SHA256SUMS.txt at line ${i + 1}`);
    }
    const [, expectedHash, filename] = match;
    if (filename !== artifactNames[i]) {
      throw new Error(
        `SHA256SUMS.txt entry order mismatch at line ${i + 1}: expected ${artifactNames[i]}, got ${filename}`,
      );
    }
    const actualHash = sha256File(path.join(outDir, filename));
    if (actualHash !== expectedHash) {
      throw new Error(`SHA-256 verification failed for ${filename}`);
    }
  }

  console.log(`[package-release] Verified SHA256SUMS.txt (${artifactNames.length} artifacts).`);
}

function main() {
  const {
    outDir,
    skipRustBuild,
    skipExtensionBuild,
    allowDirty,
    allowUnpinned,
    targetArg,
  } = parseArgs(process.argv.slice(2));

  ensureCleanGitTree(allowDirty);
  const legalFiles = ensureLegalFilesExist();
  const version = verifyVersionParity();
  const targetTriple = targetArg || detectHostTriple();
  const isWindowsTarget = targetTriple.includes("windows");
  const binName = isWindowsTarget ? "agy-chrome.exe" : "agy-chrome";
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(REPO_ROOT, "target");
  const binaryPath = targetArg
    ? path.join(targetDir, targetArg, "release", binName)
    : path.join(targetDir, "release", binName);

  if (!skipRustBuild) {
    buildRustBinary(targetArg, targetTriple);
  }

  if (!fs.existsSync(binaryPath)) {
    throw new Error(`Release binary not found: ${path.relative(REPO_ROOT, binaryPath)}`);
  }

  codesignIfDarwin(binaryPath, targetTriple);
  scanBinaryForLeaks(binaryPath);

  if (!skipExtensionBuild) {
    buildExtensionBundles();
  }

  const cwsDir = path.join(REPO_ROOT, "extension", "dist-cws");
  const cwsManifest = readJsonFile(
    path.join(cwsDir, "manifest.json"),
    "extension/dist-cws/manifest.json",
  );
  if ("key" in cwsManifest) {
    throw new Error('extension/dist-cws/manifest.json must omit "key"');
  }
  if (cwsManifest.version !== version) {
    throw new Error(
      `extension/dist-cws/manifest.json version mismatch: expected ${version}, got ${cwsManifest.version}`,
    );
  }

  const unpackedDir = path.join(REPO_ROOT, "extension", "dist");
  const unpackedManifest = readJsonFile(
    path.join(unpackedDir, "manifest.json"),
    "extension/dist/manifest.json",
  );
  if (unpackedManifest.version !== version) {
    throw new Error(
      `extension/dist/manifest.json version mismatch: expected ${version}, got ${unpackedManifest.version}`,
    );
  }
  const expectedPublicKey = process.env.AGY_EXTENSION_PUBLIC_KEY?.trim() || "";
  if (skipExtensionBuild && expectedPublicKey.length > 0) {
    if (
      typeof unpackedManifest.key !== "string" ||
      unpackedManifest.key.trim() !== expectedPublicKey
    ) {
      throw new Error(
        'extension/dist/manifest.json "key" does not match AGY_EXTENSION_PUBLIC_KEY ' +
          "(rebuild without --skip-extension-build or update AGY_EXTENSION_PUBLIC_KEY).",
      );
    }
  }

  const hasUnpackedKey =
    typeof unpackedManifest.key === "string" && unpackedManifest.key.trim().length > 0;
  if (!hasUnpackedKey) {
    if (!allowUnpinned) {
      throw new Error(
        'extension/dist/manifest.json must contain a non-empty string "key" (set AGY_EXTENSION_PUBLIC_KEY or pass --allow-unpinned).',
      );
    }
    console.warn(
      '[package-release] WARNING: --allow-unpinned is packaging extension/dist/manifest.json without a "key". ' +
        "The extension ID depends on the install folder and may change if a pinned public key is added later.",
    );
  }

  const cwsFiles = collectDirectoryFiles(cwsDir);
  assertNoDisallowedArchiveFiles(cwsFiles, "extension/dist-cws");
  const cwsRequiredEntries = validateExtensionBundleFiles(
    cwsDir,
    cwsFiles,
    "extension/dist-cws",
  );

  const unpackedFiles = collectDirectoryFiles(unpackedDir);
  assertNoDisallowedArchiveFiles(unpackedFiles, "extension/dist");
  const unpackedRequiredEntries = validateExtensionBundleFiles(
    unpackedDir,
    unpackedFiles,
    "extension/dist",
  );

  const pluginDir = path.join(REPO_ROOT, "plugins", "agy-chrome-control");
  const pluginManifest = readJsonFile(
    path.join(pluginDir, "plugin.json"),
    "plugins/agy-chrome-control/plugin.json",
  );
  if (pluginManifest.version !== version) {
    throw new Error(
      `plugins/agy-chrome-control/plugin.json version mismatch: expected ${version}, got ${pluginManifest.version}`,
    );
  }

  runVerifyPlugin();
  const pluginFiles = collectPluginFiles(pluginDir);

  assertNoStaleArchives(outDir, version);
  fs.mkdirSync(outDir, { recursive: true });
  const packaged = [];

  const binArchiveName = isWindowsTarget
    ? `agy-chrome-${version}-${targetTriple}.zip`
    : `agy-chrome-${version}-${targetTriple}.tar.gz`;
  const binArchivePath = path.join(outDir, binArchiveName);
  if (isWindowsTarget) {
    zipFileWithLegal(binaryPath, binArchivePath, legalFiles);
    verifyZipArchive(binArchivePath, {
      requiredEntries: [binName, ...LEGAL_FILES],
    });
  } else {
    tarGzFileWithLegal(binaryPath, binArchivePath, legalFiles);
  }
  packaged.push(binArchiveName);

  const cwsZipName = `agy-chrome-extension-${version}-cws.zip`;
  const cwsZipPath = path.join(outDir, cwsZipName);
  writeDeterministicZip(cwsZipPath, [...cwsFiles, ...legalFiles]);
  verifyZipArchive(cwsZipPath, {
    requiredEntries: cwsRequiredEntries,
    manifestExpectation: { expectedVersion: version, forbidKey: true, requireKey: false },
  });
  packaged.push(cwsZipName);

  const unpackedZipName = `agy-chrome-extension-${version}-unpacked.zip`;
  const unpackedZipPath = path.join(outDir, unpackedZipName);
  writeDeterministicZip(unpackedZipPath, [...unpackedFiles, ...legalFiles]);
  verifyZipArchive(unpackedZipPath, {
    requiredEntries: unpackedRequiredEntries,
    manifestExpectation: {
      expectedVersion: version,
      forbidKey: false,
      requireKey: !allowUnpinned,
    },
  });
  packaged.push(unpackedZipName);

  const pluginZipName = `agy-chrome-control-plugin-${version}.zip`;
  const pluginZipPath = path.join(outDir, pluginZipName);
  writeDeterministicZip(pluginZipPath, [...pluginFiles, ...legalFiles]);
  verifyZipArchive(pluginZipPath, {
    requiredEntries: ["plugin.json", "mcp_config.json", ...LEGAL_FILES],
  });
  packaged.push(pluginZipName);

  writeAndVerifyChecksums(outDir, version, packaged);
  console.log(`[package-release] Packaged ${packaged.length} artifacts into ${outDir}`);
}

try {
  main();
} catch (err) {
  console.error(`[package-release] FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
