import { describe, expect, it } from "vite-plus/test";

import { appendAcpStderrTail, sanitizeAcpStderrExcerpt } from "./stderr.ts";

describe("AcpStderr", () => {
  it("redacts home paths, pairing URLs, and tokens from stderr excerpts", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "Invalid project config at /Users/ada/.cursor/cli.json",
        "Authorization: Bearer secret-token-value",
        "Sign in: https://accounts.google.com/o/oauth2/v2/auth?state=oauth-state-value",
        "Visit http://localhost:5733/pair#token=ABCDEF for pairing",
        "key=sk-abcdefghijklmnopqrstuv",
      ].join("\n"),
      "/home/server",
      { HOME: "/Users/ada" },
    );

    expect(excerpt).toContain("Invalid project config at ~/.cursor/cli.json");
    expect(excerpt).toContain("Bearer [redacted]");
    expect(excerpt).toContain("[pairing-url]");
    expect(excerpt).toContain("[redacted]");
    expect(excerpt).not.toContain("secret-token-value");
    expect(excerpt).not.toContain("ABCDEF");
    expect(excerpt).toContain("[sign-in-url]");
    expect(excerpt).not.toContain("oauth-state-value");
    expect(excerpt).not.toContain("sk-abcdefghijklmnopqrstuv");
  });

  it("redacts hyphenated OpenAI project keys and header credentials", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "openai=sk-proj-abcdefghijklmnopqrstuvwxyz012345",
        "svc=sk-svcacct-abcdefghijklmnopqrstuvwxyz012345",
        "anthropic=sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345",
        "Authorization: Basic dXNlcjpwYXNz",
        "Authorization: Token plain-auth-value",
        "Authorization:",
        "Authorization: Basic",
        "x-api-key: ant-api-key-value",
      ].join("\n"),
      "/Users/ada",
      {},
    );

    expect(excerpt).toContain("[redacted]");
    expect(excerpt).toContain("Authorization: Basic [redacted]");
    expect(excerpt).toContain("x-api-key: [redacted]");
    expect(excerpt).not.toContain("sk-proj-");
    expect(excerpt).not.toContain("sk-svcacct-");
    expect(excerpt).not.toContain("sk-ant-api03-");
    expect(excerpt).not.toContain("abcdefghijklmnopqrstuvwxyz012345");
    expect(excerpt).not.toContain("dXNlcjpwYXNz");
    expect(excerpt).not.toContain("plain-auth-value");
    expect(excerpt).not.toContain("ant-api-key-value");
  });

  it("redacts the whole key when its body contains underscores", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "anthropic=sk-ant-api03-AbCdEf_GhIjKlMnOpQr-StUvWx_yz0123456789-AA",
        "openai=sk-proj-AbCdEfGhIj_KlMnOpQrStUv-WxYz_0123456789",
      ].join("\n"),
      "/Users/ada",
      {},
    );

    expect(excerpt).toBe("anthropic=[redacted]\nopenai=[redacted]");
  });

  it.each([
    `x-api-key: made"',up-key-value`,
    `["x-api-key: made-up","Authorization: Token key-value"]`,
    `["Authorization: Token made-up","x-api-key: key-value"]`,
    `Authorization: Bearer "key-value"`,
    `Authorization: key-value`,
    `Authorization: AWS4-HMAC-SHA256 Credential=made-up, SignedHeaders=host, Signature=key-value`,
    `Authorization: Digest username="made up", realm="a b", response="key-value"`,
  ])("redacts the whole credential in %s", (line) => {
    const excerpt = sanitizeAcpStderrExcerpt(`${line}\nError: could not start`, "/Users/ada", {});

    expect(excerpt).not.toContain("key-value");
    expect(excerpt).toContain("\nError: could not start");
  });

  it.each([
    ["x-api-key: made-up-", "key-value\nError: could not start\n"],
    ["x-api-key:\n", "key-value\nError: could not start\n"],
  ])("redacts a credential when the excerpt starts after %j", (before, after) => {
    const tail = appendAcpStderrTail(before, after.padEnd(4_096, "!"));
    const excerpt = sanitizeAcpStderrExcerpt(tail, "/Users/ada", {});

    expect(excerpt.length).toBeLessThanOrEqual(4_096);
    expect(excerpt).not.toContain("key-value");
    expect(excerpt).toContain("Error: could not start");
  });

  it("drops a credential that is longer than the output held", () => {
    const tail = appendAcpStderrTail(
      "x-api-key: ",
      `${"k".repeat(20_000)}\nError: could not start`,
    );

    expect(sanitizeAcpStderrExcerpt(tail, "/Users/ada", {})).toBe("Error: could not start");
  });

  it.each(["x-api-key: key-value", "api-key: key-value", "key-value", "\n\nkey-value"])(
    "hides a credential when the output held starts with %j and redaction shortens the rest",
    (start) => {
      const signInUrl = `https://accounts.google.com/?state=${"a".repeat(200)}\n`;
      const end = "\nError: could not start";
      const tail = `${start}\n${signInUrl.repeat(68)}`.padEnd(16_384 - end.length, "\n") + end;
      const excerpt = sanitizeAcpStderrExcerpt(tail, "/Users/ada", {});

      expect(tail).toHaveLength(16_384);
      expect(excerpt).not.toContain("key-value");
      expect(excerpt).toContain("Error: could not start");
    },
  );
});
