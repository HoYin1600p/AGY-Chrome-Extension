/**
 * Unified redaction pipeline for URLs, headers, free text, error strings,
 * untrusted page content, and network telemetry entries.
 *
 * Pure leaf-level module: MUST NOT import `action-executor`, `tab-scheduler`,
 * `target-resolver`, or `debugger-transport`.
 */

import type { NetworkEntry, UntrustedPageContent } from "../shared/generated/protocol.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";
import { REDACTED_MASK } from "./m4-constants.js";
import type { RedactedTextSpan, RedactorPort } from "./m4-ports.js";
export type { RedactedTextSpan } from "./m4-ports.js";
import {
  type WrapUntrustedContentOptions,
  type WrappedUntrustedContent,
  wrapUntrustedContent,
} from "./provenance.js";

/** Sensitive query/fragment parameter names redacted case-insensitively. */
export const SENSITIVE_QUERY_PARAMS = new Set<string>([
  "token",
  "access_token",
  "auth_token",
  "session_token",
  "id_token",
  "refresh_token",
  "api_key",
  "apikey",
  "key",
  "secret",
  "password",
  "passwd",
  "pwd",
  "auth",
  "session",
  "session_id",
  "csrf_token",
  "xsrf_token",
  "sid",
  "sig",
  "signature",
  "code",
  "oauth",
  "jwt",
  "credential",
  "private_key",
  "client_secret",
  "x-amz-signature",
  "x-amz-security-token",
  "x-goog-signature",
]);

/** Sensitive HTTP header names redacted unconditionally (case-insensitive). */
export const SENSITIVE_HEADERS = new Set<string>([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-apikey",
  "apikey",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-refresh-token",
  "x-id-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-session-token",
  "x-session-id",
  "x-amz-security-token",
  "x-amz-signature",
  "x-goog-signature",
  "x-secret",
  "x-client-secret",
  "private-key",
  "client-secret",
  "secret",
  "token",
  "password",
]);

function normalizeKeyName(raw: string): string {
  return raw.toLowerCase().replace(/[_-]/g, "");
}

const NORMALIZED_SENSITIVE_QUERY_PARAMS = new Set<string>(
  Array.from(SENSITIVE_QUERY_PARAMS, normalizeKeyName),
);

const NORMALIZED_SENSITIVE_HEADERS = new Set<string>(
  Array.from(SENSITIVE_HEADERS, normalizeKeyName),
);

const NORMALIZED_SENSITIVE_JSON_KEYS = new Set<string>([
  ...NORMALIZED_SENSITIVE_QUERY_PARAMS,
  ...NORMALIZED_SENSITIVE_HEADERS,
]);

// Narrower secret-key set for inline free-text `name=value` assignments so
// ordinary DOM text such as `key=Escape`, `nested-key=a`, `code=200`,
// `auth=none`, `session=default`, or `sid=tab1` is not corrupted while URL
// query params and JSON pairs keep full coverage.
const NORMALIZED_SENSITIVE_INLINE_KV_KEYS = new Set<string>(
  [
    "x-amz-security-token",
    "x-amz-signature",
    "x-goog-signature",
    "refresh_token",
    "access_token",
    "auth_token",
    "session_token",
    "session_id",
    "csrf_token",
    "xsrf_token",
    "client_secret",
    "private_key",
    "id_token",
    "api_key",
    "apikey",
    "credential",
    "signature",
    "password",
    "passwd",
    "secret",
    "token",
    "oauth",
    "pwd",
    "jwt",
  ].map(normalizeKeyName),
);

const SENSITIVE_HEADER_NAMES_PATTERN = [
  "proxy[_-]?authorization",
  "x[_-]?amz[_-]?security[_-]?token",
  "x[_-]?amz[_-]?signature",
  "x[_-]?goog[_-]?signature",
  "x[_-]?client[_-]?secret",
  "x[_-]?session[_-]?token",
  "x[_-]?session[_-]?id",
  "x[_-]?refresh[_-]?token",
  "x[_-]?access[_-]?token",
  "x[_-]?auth[_-]?token",
  "x[_-]?csrf[_-]?token",
  "x[_-]?xsrf[_-]?token",
  "x[_-]?api[_-]?key",
  "x[_-]?apikey",
  "x[_-]?secret",
  "authorization",
  "client[_-]?secret",
  "private[_-]?key",
  "refresh[_-]?token",
  "access[_-]?token",
  "session[_-]?token",
  "auth[_-]?token",
  "id[_-]?token",
  "set[_-]?cookie",
  "api[_-]?key",
  "apikey",
  "cookie",
  "password",
  "secret",
  "token",
].join("|");

// Matches Bearer / Basic schemes (case-insensitive) without touching already-redacted masks.
// Values are further checked by `isCredentialShapedAuthValue` so ordinary English prose is preserved.
const AUTH_SCHEME_RE = /\b(Bearer|Basic)([ \t]{1,16})(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{8,})/gi;

// Single-pass O(n) linear dot-chain matcher for JWT triples (header.payload.signature)
// with unbounded hyphenated prefixes (e.g. `id-eyJ...`, `v1.0.id-eyJ...`).
const JWT_CHAIN_RE =
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){2,}(?![A-Za-z0-9_-])/g;

// Matches common API key / token prefixes.
const API_KEY_RE =
  /\b(?:sk_live_[A-Za-z0-9_-]{8,}|pk_live_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,}|gho_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g;

// Matches inline URL userinfo (anchored + bounded to avoid quadratic backtracking).
const URL_USERINFO_RE =
  /(?<![A-Za-z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/)([^/@\s?#]{1,512})@/g;

// Matches query or fragment key=value pairs; key sensitivity is checked via normalized set.
const QUERY_PARAM_PAIR_RE = /([?&#])([A-Za-z][A-Za-z0-9_-]{0,63})=([^&#\s"']*)/g;

// Matches inline JSON-style `"key": "value"` pairs (including unclosed truncated values at EOF/CR/LF).
// Escape and non-escape branches are disjoint (`\\[^\r\n]` vs `[^"\\\r\n]`) for strict O(n) linear time.
const JSON_SECRET_PAIR_RE =
  /("([A-Za-z][A-Za-z0-9_-]{0,63})"\s{0,16}:\s{0,16}")((?:\\[^\r\n]|[^"\\\r\n])*)\\?("|(?=[\r\n])|$)/g;

// Matches inline `header: value` lines for sensitive headers (preserving already-redacted values).
const HEADER_LINE_RE = new RegExp(
  `((?:^|[\\r\\n,;])[ \\t]{0,32})(${SENSITIVE_HEADER_NAMES_PATTERN})([ \\t]{0,16}:[ \\t]{0,16})([^\\r\\n]+)`,
  "gi",
);

// Matches standalone inline `secret=value` assignments (quoted or unquoted); key checked via normalized set.
// Excludes `\` from the second branch for strict O(n) linear time and handles unclosed truncated values at EOF/CR/LF.
const INLINE_KV_QUOTED_RE =
  /(?<![A-Za-z0-9_-])([A-Za-z][A-Za-z0-9_-]{0,63})(=)(["'])(?!\[REDACTED\](?:\3|(?=[\r\n])|$))(?:\\[^\r\n]|(?!\3)[^\\\r\n])*\\?(\3|(?=[\r\n])|$)/g;

const INLINE_KV_UNQUOTED_RE =
  /(?<![A-Za-z0-9_-])([A-Za-z][A-Za-z0-9_-]{0,63})(=)(?!\[REDACTED\])([^\s&;,'"\r\n)]+)/g;

function isCredentialShapedAuthValue(rawValue: string): boolean {
  const value = rawValue.replace(/[.,;!?)\]]+$/, "");
  if (value.length < 8) return false;
  // Digits, `=` padding, or token-only chars (`_`, `~`, `+`) indicate a credential rather than ordinary prose.
  // Punctuation like `/`, `-`, `.` alone does NOT qualify (preserves "HTML/CSS", "step-by-step", "requirements.").
  if (/[0-9=_~+]/.test(value)) return true;
  // Internal uppercase (mixed case like `myToken` or `MySecretToken`) or all-uppercase token.
  if (/[a-z][A-Z]/.test(value)) return true;
  if (/^[A-Z]{8,}$/.test(value)) return true;
  return false;
}

function normalizeParamKey(key: string): string {
  try {
    return normalizeKeyName(decodeURIComponent(key));
  } catch {
    return normalizeKeyName(key);
  }
}

function redactParamSegment(segment: string): string {
  if (segment === "") return segment;
  return segment
    .split("&")
    .map((part) => {
      if (part === "") return part;
      const eqIdx = part.indexOf("=");
      if (eqIdx === -1) return part;
      const rawKey = part.slice(0, eqIdx);
      if (NORMALIZED_SENSITIVE_QUERY_PARAMS.has(normalizeParamKey(rawKey))) {
        return `${rawKey}=${REDACTED_MASK}`;
      }
      return part;
    })
    .join("&");
}

function isSensitiveHeaderName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (SENSITIVE_HEADERS.has(lower) || NORMALIZED_SENSITIVE_HEADERS.has(normalizeKeyName(lower))) {
    return true;
  }
  const normalized = normalizeKeyName(lower);
  return (
    normalized.includes("authorization") ||
    normalized.includes("cookie") ||
    normalized.includes("apikey") ||
    normalized.includes("secret") ||
    normalized.includes("password") ||
    normalized.includes("privatekey") ||
    normalized.includes("credential") ||
    normalized.includes("signature") ||
    normalized.includes("securitytoken") ||
    normalized.includes("authtoken") ||
    normalized.includes("accesstoken") ||
    normalized.includes("refreshtoken") ||
    normalized.includes("idtoken") ||
    normalized.includes("sessiontoken")
  );
}

/**
 * Redacts userinfo and sensitive query/fragment parameters from a URL string.
 * Safe on malformed URLs and preserves `about:blank` unchanged.
 */
export function redactUrl(rawUrl: string): string {
  const sanitized = sanitizeOutgoingString(rawUrl);
  if (sanitized === "") return "";
  if (sanitized.trim().toLowerCase() === "about:blank") return sanitized.trim();

  try {
    const parsed = new URL(sanitized);
    // Strip userinfo completely (username & password).
    parsed.username = "";
    parsed.password = "";

    const base = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    // Handle opaque-path URLs (e.g. mailto:, custom schemes) where parsed.host is empty.
    const prefix =
      parsed.host !== ""
        ? base
        : parsed.href.split(/[?#]/, 1)[0]!.replace(URL_USERINFO_RE, "$1");

    const rawSearch = parsed.search.startsWith("?")
      ? `?${redactParamSegment(parsed.search.slice(1))}`
      : parsed.search;

    const rawHash = parsed.hash.startsWith("#")
      ? (() => {
          const hashBody = parsed.hash.slice(1);
          const qIdx = hashBody.indexOf("?");
          if (qIdx !== -1) {
            return `#${hashBody.slice(0, qIdx)}?${redactParamSegment(hashBody.slice(qIdx + 1))}`;
          }
          if (hashBody.includes("=")) {
            return `#${redactParamSegment(hashBody)}`;
          }
          return parsed.hash;
        })()
      : parsed.hash;

    return `${prefix}${rawSearch}${rawHash}`;
  } catch {
    return sanitized
      .replace(URL_USERINFO_RE, "$1")
      .replace(QUERY_PARAM_PAIR_RE, (_m, sep: string, key: string) =>
        NORMALIZED_SENSITIVE_QUERY_PARAMS.has(normalizeKeyName(key))
          ? `${sep}${key}=${REDACTED_MASK}`
          : _m,
      );
  }
}

interface SpanState {
  start: number;
  end: number;
  redacted: boolean;
}

interface SpanReplacement {
  readonly replacement: string;
  readonly keepPrefix: number;
  readonly keepSuffix: number;
}

function replaceTrackingSpan(
  input: string,
  regex: RegExp,
  replacer: (match: string, ...groups: string[]) => SpanReplacement | null,
  state: SpanState | null,
): string {
  if (state === null) {
    return input.replace(regex, (match, ...args) => {
      const res = replacer(match, ...(args as string[]));
      return res === null ? match : res.replacement;
    });
  }
  const flags = regex.flags.includes("g") ? regex.flags : `${regex.flags}g`;
  const cloned = new RegExp(regex.source, flags);
  let out = "";
  let lastIndex = 0;
  let outStartPos = state.start;
  let outEndPos = state.end;
  let spanRedacted = state.redacted;

  let m: RegExpExecArray | null;
  while ((m = cloned.exec(input)) !== null) {
    const matchStr = m[0];
    const matchStart = m.index;
    const matchEnd = matchStart + matchStr.length;

    if (matchStr.length === 0) {
      cloned.lastIndex = matchStart + 1;
      continue;
    }

    const groups = m.slice(1) as string[];
    const res = replacer(matchStr, ...groups);
    if (res === null || res.replacement === matchStr) {
      continue;
    }

    out += input.slice(lastIndex, matchStart);
    const outStart = out.length;
    out += res.replacement;
    const outEnd = out.length;
    lastIndex = matchEnd;

    const keepPrefix = Math.max(0, Math.min(res.keepPrefix, matchStr.length, res.replacement.length));
    const maxSuffix = Math.min(matchStr.length - keepPrefix, res.replacement.length - keepPrefix);
    const keepSuffix = Math.max(0, Math.min(res.keepSuffix, maxSuffix));

    const editStart = matchStart + keepPrefix;
    const editEnd = matchEnd - keepSuffix;
    const repEditStart = outStart + keepPrefix;
    const repEditEnd = outEnd - keepSuffix;
    const editDelta = (repEditEnd - repEditStart) - (editEnd - editStart);

    if (state.start === state.end) {
      if (state.start > editStart && state.start < editEnd) {
        outStartPos = repEditStart;
        outEndPos = repEditEnd;
        spanRedacted = true;
      } else if (state.start >= editEnd) {
        outStartPos += editDelta;
        outEndPos += editDelta;
      }
    } else if (editEnd <= state.start) {
      outStartPos += editDelta;
      outEndPos += editDelta;
    } else if (editStart < state.end) {
      spanRedacted = true;
      if (editStart <= state.start) {
        outStartPos = repEditStart;
      }
      if (editEnd >= state.end) {
        outEndPos = repEditEnd;
      } else {
        outEndPos += editDelta;
      }
    }
  }

  if (lastIndex === 0) {
    return input;
  }
  out += input.slice(lastIndex);
  state.start = outStartPos;
  state.end = outEndPos;
  state.redacted = spanRedacted;
  return out;
}

function findJwtPartPrefixLength(part: string): number {
  if (part.startsWith("eyJ") && part.length >= 8) {
    return 0;
  }
  const dashIdx = part.indexOf("-eyJ");
  if (dashIdx !== -1 && part.length - (dashIdx + 1) >= 8) {
    return dashIdx + 1;
  }
  return -1;
}

function redactJwtChains(input: string, state: SpanState | null): string {
  const cloned = new RegExp(JWT_CHAIN_RE.source, "g");
  let out = "";
  let lastIndex = 0;
  let outStartPos = state !== null ? state.start : 0;
  let outEndPos = state !== null ? state.end : 0;
  let spanRedacted = state !== null ? state.redacted : false;

  let m: RegExpExecArray | null;
  while ((m = cloned.exec(input)) !== null) {
    const matchStr = m[0];
    const matchStart = m.index;
    const parts = matchStr.split(".");
    if (parts.length < 3) {
      continue;
    }
    const partStarts = new Array<number>(parts.length);
    let offset = 0;
    for (let k = 0; k < parts.length; k += 1) {
      partStarts[k] = offset;
      offset += parts[k]!.length + 1;
    }

    let i = 0;
    while (i <= parts.length - 3) {
      const p0 = parts[i]!;
      const p1 = parts[i + 1]!;
      const p2 = parts[i + 2]!;
      const prefixLen = findJwtPartPrefixLength(p0);
      if (prefixLen !== -1 && p1.length >= 5 && p2.length >= 4) {
        const editStart = matchStart + partStarts[i]! + prefixLen;
        const editEnd = matchStart + partStarts[i + 2]! + p2.length;

        out += input.slice(lastIndex, editStart);
        const repEditStart = out.length;
        out += REDACTED_MASK;
        const repEditEnd = out.length;
        lastIndex = editEnd;

        if (state !== null) {
          const editDelta = repEditEnd - repEditStart - (editEnd - editStart);
          if (state.start === state.end) {
            if (state.start > editStart && state.start < editEnd) {
              outStartPos = repEditStart;
              outEndPos = repEditEnd;
              spanRedacted = true;
            } else if (state.start >= editEnd) {
              outStartPos += editDelta;
              outEndPos += editDelta;
            }
          } else if (editEnd <= state.start) {
            outStartPos += editDelta;
            outEndPos += editDelta;
          } else if (editStart < state.end) {
            spanRedacted = true;
            if (editStart <= state.start) {
              outStartPos = repEditStart;
            }
            if (editEnd >= state.end) {
              outEndPos = repEditEnd;
            } else {
              outEndPos += editDelta;
            }
          }
        }
        i += 3;
      } else {
        i += 1;
      }
    }
  }

  if (lastIndex === 0) {
    return input;
  }
  out += input.slice(lastIndex);
  if (state !== null) {
    state.start = outStartPos;
    state.end = outEndPos;
    state.redacted = spanRedacted;
  }
  return out;
}

function runRedactionPasses(sanitized: string, state: SpanState | null): string {
  let out = sanitized;

  out = replaceTrackingSpan(
    out,
    URL_USERINFO_RE,
    (_m, scheme: string) => ({ replacement: scheme, keepPrefix: scheme.length, keepSuffix: 0 }),
    state,
  );
  out = replaceTrackingSpan(
    out,
    QUERY_PARAM_PAIR_RE,
    (_m, sep: string, key: string) => {
      if (!NORMALIZED_SENSITIVE_QUERY_PARAMS.has(normalizeKeyName(key))) return null;
      const prefix = `${sep}${key}=`;
      return { replacement: `${prefix}${REDACTED_MASK}`, keepPrefix: prefix.length, keepSuffix: 0 };
    },
    state,
  );
  out = replaceTrackingSpan(
    out,
    AUTH_SCHEME_RE,
    (_m, scheme: string, ws: string, val: string) => {
      if (!isCredentialShapedAuthValue(val)) return null;
      const prefix = `${scheme}${ws}`;
      return { replacement: `${prefix}${REDACTED_MASK}`, keepPrefix: prefix.length, keepSuffix: 0 };
    },
    state,
  );
  out = redactJwtChains(out, state);
  out = replaceTrackingSpan(
    out,
    API_KEY_RE,
    () => ({ replacement: REDACTED_MASK, keepPrefix: 0, keepSuffix: 0 }),
    state,
  );
  out = replaceTrackingSpan(
    out,
    JSON_SECRET_PAIR_RE,
    (_m, open: string, key: string, val: string, close: string) => {
      if (!NORMALIZED_SENSITIVE_JSON_KEYS.has(normalizeKeyName(key)) || val === REDACTED_MASK) {
        return null;
      }
      return {
        replacement: `${open}${REDACTED_MASK}${close}`,
        keepPrefix: open.length,
        keepSuffix: close.length,
      };
    },
    state,
  );
  out = replaceTrackingSpan(
    out,
    HEADER_LINE_RE,
    (_m, lead: string, name: string, sep: string, val: string) => {
      if (val.trim() === REDACTED_MASK) return null;
      const prefix = `${lead}${name}${sep}`;
      return { replacement: `${prefix}${REDACTED_MASK}`, keepPrefix: prefix.length, keepSuffix: 0 };
    },
    state,
  );
  out = replaceTrackingSpan(
    out,
    INLINE_KV_QUOTED_RE,
    (_m, key: string, eq: string, quote: string, close: string) => {
      if (!NORMALIZED_SENSITIVE_INLINE_KV_KEYS.has(normalizeKeyName(key))) return null;
      const prefix = `${key}${eq}${quote}`;
      return {
        replacement: `${prefix}${REDACTED_MASK}${close}`,
        keepPrefix: prefix.length,
        keepSuffix: close.length,
      };
    },
    state,
  );
  out = replaceTrackingSpan(
    out,
    INLINE_KV_UNQUOTED_RE,
    (_m, key: string, eq: string) => {
      if (!NORMALIZED_SENSITIVE_INLINE_KV_KEYS.has(normalizeKeyName(key))) return null;
      const prefix = `${key}${eq}`;
      return { replacement: `${prefix}${REDACTED_MASK}`, keepPrefix: prefix.length, keepSuffix: 0 };
    },
    state,
  );

  return out;
}

/**
 * Redacts bearer/basic credentials, JWT triples, API key prefixes, URL userinfo,
 * sensitive query params, JSON secret pairs, sensitive header lines, and inline
 * `key=value` secrets from arbitrary text.
 */
export function redactText(text: string): string {
  if (text === "") return "";
  return runRedactionPasses(sanitizeOutgoingString(text), null);
}

/**
 * Redacts `text` using the exact same pipeline as `redactText` while mapping
 * the UTF-16 half-open span `[spanStart, spanEnd)` to its exact output bounds.
 */
export function redactTextWithSpan(
  text: string,
  spanStart: number,
  spanEnd: number,
): RedactedTextSpan {
  if (text === "") {
    return { text: "", spanStart: 0, spanEnd: 0, spanRedacted: false };
  }
  const sanitized = sanitizeOutgoingString(text);
  const clampedStart = Math.max(
    0,
    Math.min(sanitized.length, Math.trunc(Number.isFinite(spanStart) ? spanStart : 0)),
  );
  const clampedEnd = Math.max(
    clampedStart,
    Math.min(sanitized.length, Math.trunc(Number.isFinite(spanEnd) ? spanEnd : clampedStart)),
  );
  const state: SpanState = { start: clampedStart, end: clampedEnd, redacted: false };
  const out = runRedactionPasses(sanitized, state);
  return {
    text: out,
    spanStart: state.start,
    spanEnd: state.end,
    spanRedacted: state.redacted,
  };
}

/**
 * Returns a copy of `headers` with sensitive header values replaced by `[REDACTED]`
 * and non-sensitive header values passed through `redactText`.
 */
export function redactHeaders(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = isSensitiveHeaderName(name) ? REDACTED_MASK : redactText(String(value));
  }
  return out;
}

/**
 * Redacts error text (alias over `redactText`).
 */
export function redactErrorText(text: string): string {
  return redactText(text);
}

/**
 * Redacts an origin field while preserving bare origins (no trailing `/`),
 * `"opaque"`, and `"about:blank"`, and still redacting userinfo or query/path
 * secrets when a URL-like value is supplied.
 */
function redactOrigin(rawOrigin: string): string {
  const sanitized = sanitizeOutgoingString(rawOrigin);
  if (sanitized === "") return "";
  const trimmed = sanitized.trim();
  if (trimmed.toLowerCase() === "opaque") return "opaque";
  if (trimmed.toLowerCase() === "about:blank") return trimmed;

  try {
    const parsed = new URL(trimmed);
    const hasExplicitPathOrParams =
      parsed.search !== "" ||
      parsed.hash !== "" ||
      parsed.pathname !== "/";
    if (!hasExplicitPathOrParams && parsed.origin && parsed.origin !== "null") {
      return parsed.origin;
    }
  } catch {
    // Fall through to redactUrl for malformed strings.
  }
  return redactUrl(trimmed);
}

/**
 * Redacts both `origin` (preserving `"opaque"` and bare origins without a
 * trailing `/`) and `content` on an existing `UntrustedPageContent` wrapper
 * while preserving its `boundary`.
 */
export function redactUntrusted(content: UntrustedPageContent): UntrustedPageContent {
  return {
    origin: redactOrigin(content.origin),
    boundary: content.boundary,
    content: redactText(content.content),
  };
}

/**
 * Redacts raw untrusted web content and wraps it via `provenance.ts`.
 */
export function redactAndWrapContent(
  origin: string,
  rawContent: string,
  options: WrapUntrustedContentOptions = {},
): WrappedUntrustedContent {
  const redactedOrigin = redactOrigin(origin);
  const redactedText = redactText(rawContent);
  return wrapUntrustedContent(redactedOrigin, redactedText, options);
}

/**
 * Redacts a `NetworkEntry` (URL, errorText, and responseBody).
 */
export function redactNetworkEntry(entry: NetworkEntry): NetworkEntry {
  const out: NetworkEntry = {
    ...entry,
    url: redactUrl(entry.url),
  };
  if (entry.errorText !== undefined && entry.errorText !== null) {
    out.errorText = redactUntrusted(entry.errorText);
  }
  if (entry.responseBody !== undefined && entry.responseBody !== null) {
    out.responseBody = redactUntrusted(entry.responseBody);
  }
  return out;
}

/**
 * Creates a `RedactorPort` backed by the pure redaction helpers in this module.
 */
export function createRedactor(): RedactorPort {
  return {
    redactText,
    redactTextWithSpan,
    redactUrl,
    redactHeaders,
    redactErrorText,
    redactUntrusted,
    redactNetworkEntry,
  };
}

/** Shared stateless default `RedactorPort` instance. */
export const defaultRedactor: RedactorPort = createRedactor();
