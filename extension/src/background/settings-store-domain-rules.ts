/**
 * Domain rule parsing and Layer 2 URL evaluation helpers for `settings-store`.
 *
 * Leaf-level module: MUST NOT import `action-executor`, `tab-scheduler`,
 * `target-resolver`, or `debugger-transport`.
 */

import type { DomainRules, ProtocolError } from "../shared/generated/protocol.js";
import { makeProtocolError } from "./min-policy.js";

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;

type ParsedDomainRule =
  | { readonly kind: "exact_host"; readonly host: string }
  | { readonly kind: "wildcard_host"; readonly suffix: string }
  | {
      readonly kind: "origin";
      readonly scheme: "http:" | "https:";
      readonly host: string;
      readonly port: string;
    };

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.+$/, "");
}

function isValidIpv6Literal(host: string): boolean {
  try {
    const parsed = new URL(`http://${host}/`);
    return parsed.hostname.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function isValidIpv4Literal(host: string): boolean {
  return host.split(".").every((octet) => {
    const n = Number(octet);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

function isValidHostLiteral(host: string): boolean {
  if (host === "" || host.length > 253) return false;
  if (host === "localhost") return true;
  if (host.startsWith("[") && host.endsWith("]")) {
    return isValidIpv6Literal(host);
  }
  if (IPV4_RE.test(host)) {
    return isValidIpv4Literal(host);
  }
  if (host.includes("*") || host.includes("/") || host.includes(":")) {
    return false;
  }
  return host.split(".").every((label) => HOSTNAME_LABEL_RE.test(label));
}

function defaultPortForScheme(protocol: string): string {
  if (protocol === "http:") return "80";
  if (protocol === "https:") return "443";
  return "";
}

function parseOriginRule(trimmed: string): ParsedDomainRule | null {
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  const hasPathOrQuery =
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.search !== "" ||
    parsed.hash !== "";
  if (hasPathOrQuery) return null;
  const host = normalizeHost(parsed.hostname);
  if (host === "") return null;
  const port = parsed.port !== "" ? parsed.port : defaultPortForScheme(protocol);
  return { kind: "origin", scheme: protocol, host, port };
}

export function parseDomainRule(rawRule: string): ParsedDomainRule | null {
  const trimmed = rawRule.trim();
  if (trimmed === "") return null;
  if (trimmed.includes("://")) return parseOriginRule(trimmed);

  if (trimmed.startsWith("*.")) {
    const suffix = normalizeHost(trimmed.slice(2));
    if (!isValidHostLiteral(suffix) || suffix.startsWith("[") || IPV4_RE.test(suffix)) {
      return null;
    }
    return suffix.includes(".") ? { kind: "wildcard_host", suffix } : null;
  }

  const host = normalizeHost(trimmed);
  return isValidHostLiteral(host) ? { kind: "exact_host", host } : null;
}

function matchesDomainRule(parsedUrl: URL, rule: ParsedDomainRule): boolean {
  const protocol = parsedUrl.protocol.toLowerCase();
  const host = normalizeHost(parsedUrl.hostname);

  switch (rule.kind) {
    case "exact_host":
      return host === rule.host;
    case "wildcard_host":
      return host.length > rule.suffix.length + 1 && host.endsWith(`.${rule.suffix}`);
    case "origin": {
      if (protocol !== rule.scheme || host !== rule.host) return false;
      const urlPort = parsedUrl.port !== "" ? parsedUrl.port : defaultPortForScheme(protocol);
      return urlPort === rule.port;
    }
  }
}

function isAboutBlank(parsedUrl: URL): boolean {
  return (
    parsedUrl.protocol.toLowerCase() === "about:" &&
    parsedUrl.href.toLowerCase() === "about:blank"
  );
}

function findMatchingRule(rules: ReadonlyArray<string>, parsedUrl: URL): string | null {
  for (const rawRule of rules) {
    const parsed = parseDomainRule(rawRule);
    if (parsed && matchesDomainRule(parsedUrl, parsed)) {
      return rawRule;
    }
  }
  return null;
}

/**
 * Evaluates Layer 2 domain rules against a parsed URL.
 *
 * Rules:
 * - `about:blank` is always exempt.
 * - `block` ALWAYS overrides `allow`.
 * - Supports exact host, `*.domain.tld`, and `scheme://host[:port]`.
 * - If `allow` is non-empty, URLs not matching any `allow` rule are denied.
 */
export function evaluateDomainRulesForUrl(
  rules: DomainRules,
  parsedUrl: URL,
): ProtocolError | null {
  if (isAboutBlank(parsedUrl)) return null;

  const matchedBlock = findMatchingRule(rules.block, parsedUrl);
  if (matchedBlock !== null) {
    return makeProtocolError(
      "ACTION_DENIED_BY_POLICY",
      `URL origin "${parsedUrl.origin}" is blocked by domain policy rule "${matchedBlock}".`,
      "not_started",
      false,
    );
  }

  if (rules.allow.length > 0 && findMatchingRule(rules.allow, parsedUrl) === null) {
    return makeProtocolError(
      "ACTION_DENIED_BY_POLICY",
      `URL origin "${parsedUrl.origin}" is not permitted by domain allow rules.`,
      "not_started",
      false,
    );
  }

  return null;
}

/**
 * Returns `true` if `parsedUrl` matches an explicit `domainRules.block` rule.
 * `about:blank` is always exempt.
 */
export function isUrlExplicitlyBlockedByRules(rules: DomainRules, parsedUrl: URL): boolean {
  if (isAboutBlank(parsedUrl)) return false;
  return findMatchingRule(rules.block, parsedUrl) !== null;
}
