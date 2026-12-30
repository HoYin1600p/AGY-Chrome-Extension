import { describe, expect, it } from "vitest";
import type { NetworkEntry, UntrustedPageContent } from "../../shared/generated/protocol.js";
import { REDACTED_MASK } from "../m4-constants.js";
import {
  SENSITIVE_QUERY_PARAMS,
  createRedactor,
  defaultRedactor,
  redactAndWrapContent,
  redactHeaders,
  redactNetworkEntry,
  redactText,
  redactTextWithSpan,
  redactUntrusted,
  redactUrl,
} from "../redactor.js";

describe("redactor", () => {
  it("strips userinfo and redacts all sensitive query params in URLs", () => {
    const raw =
      "https://alice:s3cr3t@api.example.com:8443/v1/items?ok=1&token=tok123&ACCESS_TOKEN=acc&x-amz-signature=sig&x-amz-security-token=sec&x-goog-signature=gsig#access_token=fragtok&view=top";
    const redacted = redactUrl(raw);

    expect(redacted).not.toContain("alice");
    expect(redacted).not.toContain("s3cr3t");
    expect(redacted).not.toContain("tok123");
    expect(redacted).not.toContain("=acc");
    expect(redacted).not.toContain("=sig");
    expect(redacted).not.toContain("=sec");
    expect(redacted).not.toContain("=gsig");
    expect(redacted).not.toContain("fragtok");
    expect(redacted).toContain("https://api.example.com:8443/v1/items");
    expect(redacted).toContain("ok=1");
    expect(redacted).toContain("view=top");
    expect(redacted).toContain(`token=${REDACTED_MASK}`);
    expect(redacted).toContain(`ACCESS_TOKEN=${REDACTED_MASK}`);
    expect(redacted).toContain(`x-amz-signature=${REDACTED_MASK}`);
    expect(redacted).toContain(`x-amz-security-token=${REDACTED_MASK}`);
    expect(redacted).toContain(`x-goog-signature=${REDACTED_MASK}`);
    expect(redacted).toContain(`#access_token=${REDACTED_MASK}`);
  });

  it("covers the full required sensitive query parameter set", () => {
    const required = [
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
    ];
    for (const param of required) {
      expect(SENSITIVE_QUERY_PARAMS.has(param)).toBe(true);
      const out = redactUrl(`https://example.com/?${param}=supersecretval`);
      expect(out).toBe(`https://example.com/?${param}=${REDACTED_MASK}`);
    }
  });

  it("handles user-only userinfo, password-only userinfo, about:blank, and malformed URLs", () => {
    expect(redactUrl("https://admin@example.com/a")).toBe("https://example.com/a");
    expect(redactUrl("https://:pass123@example.com/a")).toBe("https://example.com/a");
    expect(redactUrl("about:blank")).toBe("about:blank");
    expect(redactUrl("not a url https://u:p@host.test/p?token=xyz")).not.toContain("xyz");
    expect(redactUrl("not a url https://u:p@host.test/p?token=xyz")).not.toContain("u:p@");
  });

  it("redacts Bearer, Basic, JWT triples, and common API key prefixes", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const samples = [
      ["Authorization: Bearer my-secret-token-1234", "my-secret-token-1234"],
      ["Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA=="],
      [`jwt=${jwt}`, jwt],
      ["key sk-proj1234567890abcdef", "sk-proj1234567890abcdef"],
      ["pk pk_live_1234567890abcdef", "pk_live_1234567890abcdef"],
      ["sk sk_live_1234567890abcdef", "sk_live_1234567890abcdef"],
      ["gh ghp_1234567890abcdef123456", "ghp_1234567890abcdef123456"],
      ["gho gho_1234567890abcdef123456", "gho_1234567890abcdef123456"],
      ["pat github_pat_1234567890abcdef123456", "github_pat_1234567890abcdef123456"],
      ["gapi AIzaSyD1234567890abcdefghij", "AIzaSyD1234567890abcdefghij"],
      ["aws AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
      ["slack xoxb-123456789-abcdef", "xoxb-123456789-abcdef"],
      ["slack xoxp-123456789-abcdef", "xoxp-123456789-abcdef"],
      ["slack xoxa-123456789-abcdef", "xoxa-123456789-abcdef"],
      ["slack xoxr-123456789-abcdef", "xoxr-123456789-abcdef"],
      ["slack xoxs-123456789-abcdef", "xoxs-123456789-abcdef"],
    ] as const;

    for (const [input, secret] of samples) {
      const out = redactText(input);
      expect(out).not.toContain(secret);
      expect(out).toContain(REDACTED_MASK);
    }
  });

  it("redacts inline key=value, quoted secrets, JSON pairs, and header lines idempotently", () => {
    const input = [
      'client_secret="top secret value"',
      "password=hunter2&user=bob",
      '{"access_token": "abc999", "label": "ok"}',
      "Cookie: sid=xyz123; theme=dark",
      "X-API-Key: mykey-value",
    ].join("\n");

    const once = redactText(input);
    const twice = redactText(once);

    expect(once).not.toContain("top secret value");
    expect(once).not.toContain("hunter2");
    expect(once).not.toContain("abc999");
    expect(once).not.toContain("xyz123");
    expect(once).not.toContain("mykey-value");
    expect(once).toContain("user=bob");
    expect(once).toContain('"label": "ok"');
    expect(twice).toBe(once);
  });

  it("preserves benign inline DOM text assignments like key=Escape and nested-key=a", () => {
    const domText = "submits=2 key=Escape nested-key=a code=200 auth=none session=default sid=tab1";
    expect(redactText(domText)).toBe(domText);
    const urlText = "https://example.com/?key=s1&code=s2&auth=s3&session=s4&sid=s5&sig=s6";
    expect(redactText(urlText)).toBe(
      `https://example.com/?key=${REDACTED_MASK}&code=${REDACTED_MASK}&auth=${REDACTED_MASK}&session=${REDACTED_MASK}&sid=${REDACTED_MASK}&sig=${REDACTED_MASK}`,
    );
  });

  it("redacts headers while preserving non-sensitive metadata", () => {
    const headers = redactHeaders({
      Authorization: "Bearer supersecret",
      Cookie: "session=abc",
      "X-API-Key": "k-123",
      "Content-Type": "application/json",
      "X-Debug": "leaked sk-1234567890abcdef",
    });

    expect(headers.Authorization).toBe(REDACTED_MASK);
    expect(headers.Cookie).toBe(REDACTED_MASK);
    expect(headers["X-API-Key"]).toBe(REDACTED_MASK);
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["X-Debug"]).toBe(`leaked ${REDACTED_MASK}`);
  });

  it("composes redaction with provenance wrapping and redacts NetworkEntry payloads", () => {
    const wrapped = redactAndWrapContent(
      "https://user:pw@example.com/login?token=abc",
      "Response body with Bearer secret12345",
      { boundary: "agy-untrusted-0123456789abcdef" },
    );
    expect(wrapped.content.origin).toBe("https://example.com");
    expect(wrapped.content.boundary).toBe("agy-untrusted-0123456789abcdef");
    expect(wrapped.content.content).toBe(`Response body with Bearer ${REDACTED_MASK}`);

    const opaque = redactAndWrapContent("opaque", "hello");
    expect(opaque.content.origin).toBe("opaque");
    expect(opaque.content.boundary).toMatch(/^agy-untrusted-[0-9a-f]{16}$/);

    const untrusted: UntrustedPageContent = {
      origin: "https://example.com/?api_key=secret",
      boundary: "agy-untrusted-aaaaaaaaaaaaaaaa",
      content: "pw password=1234",
    };
    const entry: NetworkEntry = {
      requestId: "req-1",
      seq: "1",
      method: "GET",
      url: "https://u:p@example.com/api?sid=999",
      timestampMs: 1000,
      status: 500,
      errorText: untrusted,
      responseBody: {
        origin: "opaque",
        boundary: "agy-untrusted-bbbbbbbbbbbbbbbb",
        content: "token=secretvalue",
      },
    };
    const redactedEntry = redactNetworkEntry(entry);
    expect(redactedEntry.url).toBe(`https://example.com/api?sid=${REDACTED_MASK}`);
    expect(redactedEntry.errorText?.boundary).toBe("agy-untrusted-aaaaaaaaaaaaaaaa");
    expect(redactedEntry.errorText?.content).toBe(`pw password=${REDACTED_MASK}`);
    expect(redactedEntry.responseBody?.origin).toBe("opaque");
    expect(redactedEntry.responseBody?.content).toBe(`token=${REDACTED_MASK}`);

    expect(redactUntrusted(untrusted).origin).toBe(`https://example.com/?api_key=${REDACTED_MASK}`);
    expect(
      redactUntrusted({
        origin: "http://127.0.0.1:61328",
        boundary: "agy-untrusted-cccccccccccccccc",
        content: "hello",
      }).origin,
    ).toBe("http://127.0.0.1:61328");
    expect(
      redactUntrusted({
        origin: "https://user:pass@127.0.0.1:61328",
        boundary: "agy-untrusted-dddddddddddddddd",
        content: "hello",
      }).origin,
    ).toBe("https://127.0.0.1:61328");
    expect(createRedactor().redactErrorText("Bearer abcd1234")).toBe(`Bearer ${REDACTED_MASK}`);
  });

  it("handles 160KB hostile inputs without catastrophic backtracking", () => {
    const hostileInputs = [
      "a-".repeat(80_000),
      `Bearer ${"a".repeat(80_000)}`,
      `Basic ${"a".repeat(80_000)}`,
      "Bearer " + " ".repeat(20_000) + "token12345",
      '{"token":"'.repeat(4_000),
    ];
    for (const input of hostileInputs) {
      const start = performance.now();
      redactText(input);
      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(100);
    }
  });

  it("M4-R3: prevents ReDoS on backslashes/JWT, masks truncated quoted secrets, preserves prose, and redacts session/csrf/xsrf keys", () => {
    // 1. Exponential backslash ReDoS regression (< 50 ms).
    const slashStart = performance.now();
    redactText('a="' + "\\".repeat(1_000));
    expect(performance.now() - slashStart).toBeLessThan(50);

    // 2. Quadratic JWT segment regression (< 50 ms on 80 KB).
    const jwtStart = performance.now();
    redactText(`eyJ${"a".repeat(40_000)}.${"b".repeat(40_000)}.`);
    expect(performance.now() - jwtStart).toBeLessThan(50);

    // 3. Unclosed truncated quoted JSON and inline KV secrets at EOF/newline.
    const truncJson = redactText('{"password": "supersec');
    expect(truncJson).not.toContain("supersec");
    expect(truncJson).toContain(REDACTED_MASK);
    const truncJsonNewline = redactText('{"password": "supersec\nnext');
    expect(truncJsonNewline).not.toContain("supersec");
    expect(truncJsonNewline).toContain(REDACTED_MASK);
    expect(truncJsonNewline).toContain("\nnext");

    const truncKv = redactText('token="supersec');
    expect(truncKv).not.toContain("supersec");
    expect(truncKv).toContain(REDACTED_MASK);

    // 4. Ordinary English prose with sentence punctuation / slashes / hyphens untouched.
    const prose = [
      "This covers the basic requirements.",
      "Basic HTML/CSS skills",
      "basic step-by-step guide",
    ];
    for (const line of prose) {
      expect(redactText(line)).toBe(line);
    }

    // 5. Common secret keys: session_id, csrf_token, xsrf_token (and normalized variants).
    for (const key of ["session_id", "sessionId", "csrf_token", "csrfToken", "xsrf_token", "xsrf-token"]) {
      expect(redactText(`{"${key}": "val-secret-999"}`)).toBe(`{"${key}": "${REDACTED_MASK}"}`);
      expect(redactUrl(`https://example.com/?${key}=val-secret-999`)).toBe(
        `https://example.com/?${key}=${REDACTED_MASK}`,
      );
      expect(redactText(`${key}=val-secret-999`)).toBe(`${key}=${REDACTED_MASK}`);
    }
  });

  it("M4-R4: redacts oversized 2100+ char JWTs linearly and terminates unclosed quoted secrets on standalone CR", () => {
    const longJwt = `eyJ${"h".repeat(600)}.${"p".repeat(2500)}.${"s".repeat(1200)}`;
    const redactedJwt = redactText(`token is ${longJwt} done`);
    expect(redactedJwt).toBe(`token is ${REDACTED_MASK} done`);
    expect(redactedJwt).not.toContain("p".repeat(50));

    // Anchored 80 KB hostile eyJ... inputs remain strictly linear (< 50 ms).
    for (const hostile of [
      `eyJ${"a".repeat(40_000)}.${"b".repeat(40_000)}.`,
      "eyJ".repeat(26_000),
      `eyJ${"a".repeat(100)}.${"b".repeat(80_000)}`,
    ]) {
      const start = performance.now();
      redactText(hostile);
      expect(performance.now() - start).toBeLessThan(50);
    }

    // Standalone \r terminates unclosed quoted JSON and inline KV secrets cleanly.
    const crJson = redactText('{"password": "supersec\rnext');
    expect(crJson).toBe(`{"password": "${REDACTED_MASK}\rnext`);
    expect(redactText(crJson)).toBe(crJson);

    const crKv = redactText('token="supersec\rnext');
    expect(crKv).toBe(`token="${REDACTED_MASK}\rnext`);
    expect(redactText(crKv)).toBe(crKv);

    // CRLF still handled cleanly.
    const crlfKv = redactText("password='supersec\r\nnext");
    expect(crlfKv).toBe(`password='${REDACTED_MASK}\r\nnext`);
    expect(redactText(crlfKv)).toBe(crlfKv);
  });

  it("leaves ordinary English phrases untouched while redacting credential-shaped auth values", () => {
    const benign = [
      "Upgrade from the basic plan today",
      "a basic example",
      "the bearer shall receive",
      "Basic authentication is enabled",
      "Basic Overview",
    ];
    for (const phrase of benign) {
      expect(redactText(phrase)).toBe(phrase);
    }

    expect(redactText("Authorization: Bearer short")).toBe(`Authorization: ${REDACTED_MASK}`);
    expect(redactText("Authorization: Basic dXNlcjpwYXNzd29yZA==")).toBe(
      `Authorization: ${REDACTED_MASK}`,
    );
    expect(redactText("Basic dXNlcjpwYXNzd29yZA==")).toBe(`Basic ${REDACTED_MASK}`);
    expect(redactText("Bearer MySecretToken")).toBe(`Bearer ${REDACTED_MASK}`);
    expect(redactText("Bearer token1234")).toBe(`Bearer ${REDACTED_MASK}`);
    expect(redactText("Bearer abcdef_gh")).toBe(`Bearer ${REDACTED_MASK}`);
    expect(redactText("Bearer ABCDEFGH")).toBe(`Bearer ${REDACTED_MASK}`);
  });

  it("redacts normalized camelCase/snake_case/kebab-case secret keys in URLs, JSON, and inline KV", () => {
    const keys = [
      "accessToken",
      "auth_token",
      "authToken",
      "clientSecret",
      "apiKey",
      "privateKey",
      "refreshToken",
      "idToken",
      "sessionToken",
    ];
    for (const key of keys) {
      const secret = `val-${key}-987654`;
      expect(redactUrl(`https://example.com/?${key}=${secret}`)).toBe(
        `https://example.com/?${key}=${REDACTED_MASK}`,
      );
      expect(redactText(`https://example.com/?${key}=${secret}`)).toBe(
        `https://example.com/?${key}=${REDACTED_MASK}`,
      );
      expect(redactText(`{"${key}": "${secret}", "title": "safe"}`)).toBe(
        `{"${key}": "${REDACTED_MASK}", "title": "safe"}`,
      );
      expect(redactText(`${key}=${secret}`)).toBe(`${key}=${REDACTED_MASK}`);
      expect(redactText(`${key}="${secret}"`)).toBe(`${key}="${REDACTED_MASK}"`);
    }

    // Header line with snake_case / camelCase variants
    expect(redactText("foo: bar, x-api-key: sec-123")).toBe(`foo: bar, x-api-key: ${REDACTED_MASK}`);
    expect(redactText("auth_token: sec-456")).toBe(`auth_token: ${REDACTED_MASK}`);
    expect(
      redactHeaders({
        Auth_Token: "tok-1",
        ClientSecret: "sec-2",
        "X-Custom-Title": "hello",
      }),
    ).toEqual({
      Auth_Token: REDACTED_MASK,
      ClientSecret: REDACTED_MASK,
      "X-Custom-Title": "hello",
    });
  });

  it("M4-R5: redacts hyphen-prefixed JWTs linearly and tracks exact UTF-16 spans in redactTextWithSpan", () => {
    const bareJwt = "eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl";
    expect(redactText(bareJwt)).toBe(REDACTED_MASK);
    expect(redactText(`id-${bareJwt}`)).toBe(`id-${REDACTED_MASK}`);
    expect(redactText(`token=id-${bareJwt}&ok=1`)).toBe(`token=${REDACTED_MASK}&ok=1`);
    expect(redactText(`eyJ-not-a-jwt-${bareJwt}`)).toBe(REDACTED_MASK);
    expect(redactText(`eyJ-not-a-jwt-${bareJwt}`)).not.toContain("eyJhbGci");
    expect(redactText(`eyJ-not-a-jwt ${bareJwt}`)).toBe(`eyJ-not-a-jwt ${REDACTED_MASK}`);
    expect(redactText(`prefix ${bareJwt} suffix`)).toBe(`prefix ${REDACTED_MASK} suffix`);

    // 1 MB hostile hyphenated inputs stay fast and linear.
    const oneMbHostile = [
      "eyJaaaaa-".repeat(120_000),
      "a-".repeat(500_000),
      `id-eyJ${"a".repeat(500_000)}.${"b".repeat(500_000)}.`,
    ];
    for (const input of oneMbHostile) {
      const start = performance.now();
      redactText(input);
      expect(performance.now() - start).toBeLessThan(250);
    }

    // Span BEFORE a secret: indices unchanged, spanRedacted = false.
    const sBefore = "hello world password=supersecretvalue done";
    const rBefore = redactTextWithSpan(sBefore, 6, 11);
    expect(rBefore.text).toBe(redactText(sBefore));
    expect(rBefore.spanRedacted).toBe(false);
    expect(rBefore.text.slice(rBefore.spanStart, rBefore.spanEnd)).toBe("world");

    // Span INSIDE a secret: mapped to exact [REDACTED] bounds, spanRedacted = true.
    const secretPos = sBefore.indexOf("secret");
    const rInside = redactTextWithSpan(sBefore, secretPos, secretPos + 6);
    expect(rInside.text).toBe(redactText(sBefore));
    expect(rInside.spanRedacted).toBe(true);
    expect(rInside.text.slice(rInside.spanStart, rInside.spanEnd)).toBe(REDACTED_MASK);

    // Span AFTER a secret (and repeated needle): tracks exact second occurrence!
    const sRepeat = "ready password=super_secret_0123456789012345678901234567890123456789 ready end";
    const secondReady = sRepeat.lastIndexOf("ready");
    const rAfter = redactTextWithSpan(sRepeat, secondReady, secondReady + 5);
    expect(rAfter.text).toBe(redactText(sRepeat));
    expect(rAfter.spanRedacted).toBe(false);
    expect(rAfter.text.slice(rAfter.spanStart, rAfter.spanEnd)).toBe("ready");
    expect(rAfter.spanStart).toBe(rAfter.text.lastIndexOf("ready"));

    // Span INSIDE hyphen-preserved JWT prefix is NOT marked redacted.
    const prefixedJwt = `id-${bareJwt}`;
    const rPrefix = redactTextWithSpan(prefixedJwt, 0, 2);
    expect(rPrefix.text).toBe(`id-${REDACTED_MASK}`);
    expect(rPrefix.spanRedacted).toBe(false);
    expect(rPrefix.text.slice(rPrefix.spanStart, rPrefix.spanEnd)).toBe("id");

    // Span inside multiline JSON secret value maps to exact [REDACTED] bounds.
    const multiJson = '{\n  "password":\n  "long_secret_value_ready"\n}';
    const jsonNeedle = multiJson.indexOf("ready");
    const rJson = redactTextWithSpan(multiJson, jsonNeedle, jsonNeedle + 5);
    expect(rJson.text).toBe(redactText(multiJson));
    expect(rJson.spanRedacted).toBe(true);
    expect(rJson.text.slice(rJson.spanStart, rJson.spanEnd)).toBe(REDACTED_MASK);
    expect(rJson.text).not.toContain("long_secret_value_");

    // Unpaired surrogate preserves UTF-16 indices 1-for-1 with replacement char.
    const withSurrogate = "a\uD800b password=sec ready";
    const surrReady = withSurrogate.indexOf("ready");
    const rSurr = redactTextWithSpan(withSurrogate, surrReady, surrReady + 5);
    expect(rSurr.text).toBe(redactText(withSurrogate));
    expect(rSurr.spanRedacted).toBe(false);
    expect(rSurr.text.slice(rSurr.spanStart, rSurr.spanEnd)).toBe("ready");

    // Port method matches standalone function.
    expect(defaultRedactor.redactTextWithSpan?.(sRepeat, secondReady, secondReady + 5)).toEqual(
      rAfter,
    );
    expect(createRedactor().redactTextWithSpan?.(sBefore, secretPos, secretPos + 6)).toEqual(
      rInside,
    );
  });

  it("M4-R6: redacts unbounded hyphen-prefixed JWT chains, trailing periods, start-of-string indented headers, and maintains span parity and O(n) speed", () => {
    const bareJwt = "eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl";
    const p65 = "a".repeat(65);
    const p500 = "b".repeat(500);

    // 65-char and 500-char hyphen prefixes
    expect(redactText(`${p65}-${bareJwt}`)).toBe(`${p65}-${REDACTED_MASK}`);
    expect(redactText(`${p500}-${bareJwt}`)).toBe(`${p500}-${REDACTED_MASK}`);

    // Dot-chain prefix v1.0.id-eyJ...
    expect(redactText(`v1.0.id-${bareJwt}`)).toBe(`v1.0.id-${REDACTED_MASK}`);
    expect(redactText(`prefix v1.0.id-${bareJwt} suffix`)).toBe(`prefix v1.0.id-${REDACTED_MASK} suffix`);

    // Trailing sentence period preserved outside JWT mask
    expect(redactText(`See ${bareJwt}.`)).toBe(`See ${REDACTED_MASK}.`);
    expect(redactText(`See ${bareJwt} .`)).toBe(`See ${REDACTED_MASK} .`);

    // Multiple adjacent non-overlapping JWT triples in one dot-chain
    expect(redactText(`${bareJwt}.${bareJwt}`)).toBe(`${REDACTED_MASK}.${REDACTED_MASK}`);

    // Indented sensitive header at start-of-string matches newline-indented form
    expect(redactText("  authorization: secret")).toBe(`  authorization: ${REDACTED_MASK}`);
    expect(redactText("\t  X-API-Key: sec-999")).toBe(`\t  X-API-Key: ${REDACTED_MASK}`);
    expect(redactText("\n  authorization: secret")).toBe(`\n  authorization: ${REDACTED_MASK}`);
    expect(redactText(redactText("  authorization: secret"))).toBe(`  authorization: ${REDACTED_MASK}`);

    // Exact redactTextWithSpan parity before, inside prefix, inside JWT, and after
    const samples: ReadonlyArray<{ input: string; spans: ReadonlyArray<[number, number, string, boolean]> }> = [
      {
        input: `${p65}-${bareJwt} tail`,
        spans: [
          [0, 5, "aaaaa", false],
          [p65.length + 1, p65.length + 1 + 12, REDACTED_MASK, true],
          [p65.length + 1 + bareJwt.length + 1, p65.length + 1 + bareJwt.length + 5, "tail", false],
        ],
      },
      {
        input: `${p500}-${bareJwt} end`,
        spans: [
          [10, 20, "b".repeat(10), false],
          [p500.length + 5, p500.length + 15, REDACTED_MASK, true],
          [p500.length + 1 + bareJwt.length + 1, p500.length + 1 + bareJwt.length + 4, "end", false],
        ],
      },
      {
        input: `v1.0.id-${bareJwt}!`,
        spans: [
          [0, 4, "v1.0", false],
          [5, 7, "id", false],
          [8, 8 + bareJwt.length, REDACTED_MASK, true],
          [8 + bareJwt.length, 8 + bareJwt.length + 1, "!", false],
        ],
      },
      {
        input: "  authorization: secret",
        spans: [
          [2, 15, "authorization", false],
          [17, 23, REDACTED_MASK, true],
        ],
      },
      {
        input: `See ${bareJwt}.`,
        spans: [
          [0, 3, "See", false],
          [4, 4 + bareJwt.length, REDACTED_MASK, true],
          [4 + bareJwt.length, 4 + bareJwt.length + 1, ".", false],
        ],
      },
      {
        input: `head ${bareJwt}.${bareJwt} tail`,
        spans: [
          [5 + bareJwt.length + 1, 5 + bareJwt.length + 1 + bareJwt.length, REDACTED_MASK, true],
          [5 + bareJwt.length * 2 + 2, 5 + bareJwt.length * 2 + 6, "tail", false],
        ],
      },
    ];
    for (const { input, spans } of samples) {
      const expected = redactText(input);
      for (const [s, e, sliceText, isRedacted] of spans) {
        const res = redactTextWithSpan(input, s, e);
        expect(res.text).toBe(expected);
        expect(res.spanRedacted).toBe(isRedacted);
        expect(res.text.slice(res.spanStart, res.spanEnd)).toBe(sliceText);
      }
    }

    // 1 MB hostile inputs stay strictly linear (< 500 ms)
    const hostile1Mb = [
      "eyJaaaaa-".repeat(120_000),
      "eyJaaaaa.".repeat(120_000),
      "a-".repeat(500_000),
      `${p500}-${bareJwt}`,
      `v1.0.id-${bareJwt}`,
    ];
    for (const input of hostile1Mb) {
      const start = performance.now();
      redactText(input);
      expect(performance.now() - start).toBeLessThan(500);
    }
  });
});
