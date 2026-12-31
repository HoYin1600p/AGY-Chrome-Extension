import fs from "node:fs";

export type BuildTarget = "unpacked" | "cws";

function readPackageVersion(): string {
  const pkgUrl = new URL("./package.json", import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(pkgUrl, "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || pkg.version.trim() === "") {
    throw new Error("extension/package.json must declare a non-empty string version.");
  }
  return pkg.version.trim();
}

export const REQUIRED_PERMISSIONS = [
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
] as const;

export const REQUIRED_CSP_EXTENSION_PAGES =
  "script-src 'self'; object-src 'none'; connect-src 'none';";

const ICONS = {
  "16": "icons/icon-16.png",
  "32": "icons/icon-32.png",
  "48": "icons/icon-48.png",
  "128": "icons/icon-128.png",
} as const;

export interface ManifestOptions {
  target: BuildTarget;
  /**
   * Base64-encoded DER SubjectPublicKeyInfo (without PEM headers).
   * Used only for `unpacked` builds to keep a deterministic extension ID.
   * Never generate or commit a private `.pem` file in this repository.
   */
  publicKey?: string;
}

export function createManifest(options: ManifestOptions): chrome.runtime.ManifestV3 {
  const manifest: chrome.runtime.ManifestV3 = {
    manifest_version: 3,
    name: "AGY Chrome Control",
    version: readPackageVersion(),
    description:
      "Local browser control bridge for Antigravity via Native Messaging and on-demand CDP.",
    minimum_chrome_version: "125",
    permissions: [...REQUIRED_PERMISSIONS],
    host_permissions: ["<all_urls>"],
    content_security_policy: {
      extension_pages: REQUIRED_CSP_EXTENSION_PAGES,
    },
    commands: {
      "emergency-stop": {
        suggested_key: {
          default: "Ctrl+Shift+Period",
          mac: "Command+Shift+Period",
        },
        description: "Stop AGY Chrome Control immediately",
      },
    },
    background: {
      service_worker: "background.js",
      type: "module",
    },
    action: {
      default_popup: "popup.html",
      default_title: "AGY Chrome Control",
      default_icon: { ...ICONS },
    },
    icons: { ...ICONS },
    side_panel: {
      default_path: "sidepanel.html",
    },
  };

  // Embed public key only for unpacked builds when provided via AGY_EXTENSION_PUBLIC_KEY.
  // CWS builds MUST omit "key" because the Chrome Web Store assigns/manages the key.
  if (options.target === "unpacked" && options.publicKey && options.publicKey.trim() !== "") {
    manifest.key = options.publicKey.trim();
  }

  return manifest;
}
