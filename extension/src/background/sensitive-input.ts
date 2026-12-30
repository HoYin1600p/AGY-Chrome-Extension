/**
 * Pure sensitive-input detection helpers.
 *
 * Leaf module: zero imports (preserves the acyclic extension dependency DAG).
 */

export const SENSITIVE_AUTOCOMPLETE_EXACT = new Set<string>([
  "current-password",
  "new-password",
  "one-time-code",
]);

export function hasSensitiveAutocomplete(attrs: Record<string, string>): boolean {
  const autocomplete = (attrs.autocomplete ?? "").toLowerCase().trim();
  if (!autocomplete) return false;
  for (const token of autocomplete.split(/\s+/)) {
    if (SENSITIVE_AUTOCOMPLETE_EXACT.has(token) || token.startsWith("cc-")) {
      return true;
    }
  }
  return false;
}

export function isSensitiveInputAttrs(nodeName: string, attrs: Record<string, string>): boolean {
  const tag = nodeName.toUpperCase();
  if (tag === "INPUT") {
    const type = (attrs.type ?? "").toLowerCase();
    if (type === "password") return true;
    return hasSensitiveAutocomplete(attrs);
  }
  if (tag === "TEXTAREA" || tag === "SELECT") {
    return hasSensitiveAutocomplete(attrs);
  }
  return false;
}
