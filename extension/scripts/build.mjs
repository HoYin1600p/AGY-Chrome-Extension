import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.resolve(__dirname, "..");

const rawTarget = process.argv[2] ?? process.env.BUILD_TARGET ?? "unpacked";
const targetArg = rawTarget === "cws" ? "cws" : "unpacked";
process.env.BUILD_TARGET = targetArg;

const outDir = path.join(EXT_ROOT, targetArg === "cws" ? "dist-cws" : "dist");

async function runStage(entry, label) {
  process.env.BUILD_ENTRY = entry;
  console.log(`[build:${targetArg}] building ${label}...`);
  await build({
    root: EXT_ROOT,
    configFile: path.join(EXT_ROOT, "vite.config.ts"),
    mode: "production",
  });
}

await runStage("ui", "UI pages + manifest + icons");
await runStage("background", "service worker (single self-contained ES bundle)");
await runStage("content", "content overlay (single self-contained IIFE bundle)");

const expectedFiles = [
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

for (const rel of expectedFiles) {
  const full = path.join(outDir, rel);
  if (!fs.existsSync(full)) {
    throw new Error(`Expected build artifact missing: ${rel} (${full})`);
  }
}

console.log(`[build:${targetArg}] complete -> ${outDir}`);
