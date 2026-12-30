import { type UrlPolicyResult, makeProtocolError } from "./min-policy-types.js";

const BLOCKED_SCHEMES = new Set<string>([
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "chrome-search:",
  "edge:",
  "brave:",
  "devtools:",
  "view-source:",
  "javascript:",
  "data:",
  "blob:",
  "file:",
]);

const PROTECTED_ORIGIN_SCHEMES = new Set<string>([
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "chrome-search:",
  "edge:",
  "brave:",
  "devtools:",
  "view-source:",
  "file:",
]);

function normalizeUrlPathname(rawPathname: string): string | null {
  let decoded = rawPathname;
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded.replace(/\/{2,}/g, "/").toLowerCase();
}

function isWebStoreUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "chromewebstore.google.com" || host.endsWith(".chromewebstore.google.com")) {
    return true;
  }
  if (host === "chrome.google.com") {
    const path = normalizeUrlPathname(parsed.pathname);
    if (path === null) {
      // Fail closed on malformed percent-encoding on a Web Store host.
      return true;
    }
    return path === "/webstore" || path.startsWith("/webstore/");
  }
  if (host === "microsoftedge.microsoft.com" || host.endsWith(".microsoftedge.microsoft.com")) {
    const path = normalizeUrlPathname(parsed.pathname);
    if (path === null) {
      return true;
    }
    return path === "/addons" || path.startsWith("/addons/");
  }
  return false;
}

function isOwnExtensionOrigin(parsed: URL, ownExtensionId: string): boolean {
  const normalizedOwnId = ownExtensionId.trim().toLowerCase();
  return (
    parsed.protocol.toLowerCase() === "chrome-extension:" &&
    normalizedOwnId !== "" &&
    parsed.hostname.toLowerCase() === normalizedOwnId
  );
}

export function isAboutBlankUrl(parsed: URL): boolean {
  return (
    parsed.protocol.toLowerCase() === "about:" &&
    parsed.pathname.toLowerCase() === "blank"
  );
}

/**
 * Checks whether a URL is allowed under the non-configurable M1 security boundary.
 *
 * Blocks:
 * - Own extension origin (`OWN_ORIGIN_BLOCKED`)
 * - Restricted/internal schemes and Chrome Web Store (`PROTECTED_ORIGIN`)
 * - All `about:` URLs except `about:blank` (`PROTECTED_ORIGIN`)
 * - Malformed URLs (`INVALID_PARAMS`)
 */
export function checkUrlAllowed(rawUrl: string, ownExtensionId: string): UrlPolicyResult {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    return {
      ok: false,
      error: makeProtocolError("INVALID_PARAMS", "URL must be a non-empty string.", "not_started", false),
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {
      ok: false,
      error: makeProtocolError("INVALID_PARAMS", "Malformed URL.", "not_started", false),
    };
  }

  const protocol = parsed.protocol.toLowerCase();

  // Check own extension origin before the generic chrome-extension: rule.
  if (isOwnExtensionOrigin(parsed, ownExtensionId)) {
    return {
      ok: false,
      error: makeProtocolError(
        "OWN_ORIGIN_BLOCKED",
        "Navigation and control of the extension's own origin is forbidden.",
        "not_started",
        false,
      ),
    };
  }

  if (BLOCKED_SCHEMES.has(protocol)) {
    return {
      ok: false,
      error: makeProtocolError(
        "PROTECTED_ORIGIN",
        `Origin scheme "${protocol}" is protected and cannot be controlled.`,
        "not_started",
        false,
      ),
    };
  }

  if (protocol === "about:") {
    if (rawUrl.trim().toLowerCase() !== "about:blank") {
      return {
        ok: false,
        error: makeProtocolError(
          "PROTECTED_ORIGIN",
          "Internal about: URLs (except about:blank) are protected and cannot be controlled.",
          "not_started",
          false,
        ),
      };
    }
    return { ok: true, url: parsed };
  }

  if ((protocol === "http:" || protocol === "https:") && isWebStoreUrl(parsed)) {
    return {
      ok: false,
      error: makeProtocolError(
        "PROTECTED_ORIGIN",
        "Chrome Web Store pages are protected and cannot be controlled.",
        "not_started",
        false,
      ),
    };
  }

  if (protocol !== "http:" && protocol !== "https:") {
    return {
      ok: false,
      error: makeProtocolError(
        "PROTECTED_ORIGIN",
        `Unsupported or protected origin scheme "${protocol}".`,
        "not_started",
        false,
      ),
    };
  }

  return { ok: true, url: parsed };
}

/**
 * Returns true ONLY for protected origins (own extension, other
 * `chrome-extension:`, `chrome:`, `chrome-untrusted:`, `devtools:`, `edge:`,
 * `brave:`, `view-source:`, `chrome-search:`, `file:`, and Web Store / Edge
 * Add-ons). Returns false for `http:`, non-store `https:`, `about:srcdoc`,
 * `about:blank`, `data:`, `blob:`, `javascript:`, and `""`.
 */
export function isProtectedOriginUrl(rawUrl: string, ownExtensionId: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (trimmed === "") return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (isOwnExtensionOrigin(parsed, ownExtensionId)) {
    return true;
  }
  if (PROTECTED_ORIGIN_SCHEMES.has(protocol)) {
    return true;
  }
  if ((protocol === "http:" || protocol === "https:") && isWebStoreUrl(parsed)) {
    return true;
  }
  return false;
}
