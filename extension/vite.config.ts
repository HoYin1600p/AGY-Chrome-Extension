import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import { createManifest, type BuildTarget } from "./manifest.config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveBuildTarget(): BuildTarget {
  return process.env.BUILD_TARGET === "cws" ? "cws" : "unpacked";
}

function resolveOutDir(target: BuildTarget): string {
  return target === "cws" ? "dist-cws" : "dist";
}

function manifestAndRootHtmlPlugin(target: BuildTarget): Plugin {
  const htmlRelocations = new Map<string, string>([
    ["src/ui/popup/index.html", "popup.html"],
    ["src/ui/sidepanel/index.html", "sidepanel.html"],
  ]);

  return {
    name: "agy-manifest-and-root-html",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const manifest = createManifest({
        target,
        publicKey: process.env.AGY_EXTENSION_PUBLIC_KEY,
      });
      this.emitFile({
        type: "asset",
        fileName: "manifest.json",
        source: `${JSON.stringify(manifest, null, 2)}\n`,
      });

      for (const [fromPath, toPath] of htmlRelocations.entries()) {
        const asset = bundle[fromPath];
        if (!asset || asset.type !== "asset") continue;
        const rawHtml =
          typeof asset.source === "string"
            ? asset.source
            : new TextDecoder().decode(asset.source);
        // Normalize relative asset paths after moving from src/ui/<page>/index.html to root.
        const fixedHtml = rawHtml
          .replace(/(src|href)="\.\.\/\.\.\/\.\.\//g, '$1="./')
          .replace(/(src|href)="\/assets\//g, '$1="./assets/');
        delete bundle[fromPath];
        this.emitFile({
          type: "asset",
          fileName: toPath,
          source: fixedHtml,
        });
      }
    },
  };
}

export function createUiConfig(target: BuildTarget = resolveBuildTarget()) {
  return defineConfig({
    base: "./",
    publicDir: path.resolve(__dirname, "public"),
    esbuild: {
      jsx: "automatic",
      jsxImportSource: "preact",
    },
    plugins: [manifestAndRootHtmlPlugin(target)],
    build: {
      outDir: resolveOutDir(target),
      emptyOutDir: true,
      target: "es2022",
      sourcemap: false,
      minify: "esbuild",
      rollupOptions: {
        input: {
          popup: path.resolve(__dirname, "src/ui/popup/index.html"),
          sidepanel: path.resolve(__dirname, "src/ui/sidepanel/index.html"),
        },
        output: {
          entryFileNames: "assets/[name]-[hash].js",
          chunkFileNames: "assets/[name]-[hash].js",
          assetFileNames: "assets/[name]-[hash][extname]",
        },
      },
    },
  });
}

export function createBackgroundConfig(target: BuildTarget = resolveBuildTarget()) {
  return defineConfig({
    base: "./",
    publicDir: false,
    build: {
      outDir: resolveOutDir(target),
      emptyOutDir: false,
      target: "es2022",
      sourcemap: false,
      minify: "esbuild",
      lib: {
        entry: path.resolve(__dirname, "src/background/index.ts"),
        formats: ["es"],
        fileName: () => "background.js",
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });
}

export function createContentConfig(target: BuildTarget = resolveBuildTarget()) {
  return defineConfig({
    base: "./",
    publicDir: false,
    build: {
      outDir: resolveOutDir(target),
      emptyOutDir: false,
      target: "es2022",
      sourcemap: false,
      minify: "esbuild",
      lib: {
        entry: path.resolve(__dirname, "src/content/overlay.ts"),
        name: "AgyChromeOverlay",
        formats: ["iife"],
        fileName: () => "content/overlay.js",
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });
}

export default defineConfig(() => {
  const entry = process.env.BUILD_ENTRY ?? "ui";
  const target = resolveBuildTarget();
  if (entry === "background") return createBackgroundConfig(target);
  if (entry === "content") return createContentConfig(target);
  return createUiConfig(target);
});
