import { describe, expect, it } from "vite-plus/test";

import { appendAcpStderrTail, EMPTY_ACP_STDERR_TAIL, sanitizeAcpStderrExcerpt } from "./stderr.ts";

const excerptOf = (
  chunks: ReadonlyArray<string>,
  homeDirectory = "/Users/ada",
  environment: NodeJS.ProcessEnv = {},
) =>
  sanitizeAcpStderrExcerpt(
    chunks.reduce(appendAcpStderrTail, EMPTY_ACP_STDERR_TAIL),
    homeDirectory,
    environment,
  );

describe("AcpStderr", () => {
  it("redacts home paths, pairing URLs, and tokens from stderr excerpts", () => {
    const excerpt = excerptOf(
      [
        [
          "Invalid project config at /Users/ada/.cursor/cli.json",
          "Authorization: Bearer secret-token-value",
          "Sign in: https://accounts.google.com/o/oauth2/v2/auth?state=oauth-state-value",
          "Visit http://localhost:5733/pair#token=ABCDEF for pairing",
          "key=sk-abcdefghijklmnopqrstuv",
        ].join("\n"),
      ],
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
    const excerpt = excerptOf(
      [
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
      ],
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
    const excerpt = excerptOf(
      [
        [
          "anthropic=sk-ant-api03-AbCdEf_GhIjKlMnOpQr-StUvWx_yz0123456789-AA",
          "openai=sk-proj-AbCdEfGhIj_KlMnOpQrStUv-WxYz_0123456789",
        ].join("\n"),
      ],
      "/Users/ada",
      {},
    );

    expect(excerpt).toBe("anthropic=[redacted]\nopenai=[redacted]");
  });

  it("redacts a leading credential when the retained tail is exactly full", () => {
    const signInUrl = `https://accounts.google.com/?state=${"a".repeat(200)}\n`;
    const end = "\nError: failed";
    const raw =
      `x-api-key: made-up-secret\n${signInUrl.repeat(69)}`.padEnd(16_384 - end.length, "\n") + end;

    const excerpt = excerptOf([raw]);

    expect(excerpt).toContain("x-api-key: [redacted]");
    expect(excerpt).toContain("Error: failed");
    expect(excerpt).not.toContain("made-up-secret");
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
    const excerpt = excerptOf([`${line}\nError: could not start`]);

    expect(excerpt).not.toContain("key-value");
    expect(excerpt).toContain("\nError: could not start");
  });

  it.each([
    ["x-api-key: made-up-", "key-value\nError: could not start\n"],
    ["x-api-key:\n", "key-value\nError: could not start\n"],
  ])("redacts a credential when the excerpt starts after %j", (before, after) => {
    const excerpt = excerptOf([before, after.padEnd(4_096, "!")]);

    expect(excerpt.length).toBeLessThanOrEqual(4_096);
    expect(excerpt).not.toContain("key-value");
    expect(excerpt).toContain("Error: could not start");
  });

  it("drops a credential that is longer than the output held", () => {
    const value = Array.from({ length: 200 }, () => "k".repeat(100));

    expect(excerptOf(["x-api-key: ", ...value, "\nError: could not start"])).toBe(
      "Error: could not start",
    );
  });

  it.each([
    ["", "x-api-key: key-value"],
    ["x-", "api-key: key-value"],
    ["x-api-key: ", "key-value"],
    ["x-api-key:", "\n\nkey-value"],
    ["x-api-key:\n", "\nkey-value"],
  ])("hides a credential when output is discarded between %j and %j", (discarded, kept) => {
    const signInUrl = `https://accounts.google.com/?state=${"a".repeat(200)}\n`;
    const end = "\nError: could not start";
    const excerpt = excerptOf([
      `${"starting\n".repeat(1_000)}${discarded}`,
      `${kept}\n${signInUrl.repeat(33)}`.padEnd(8_192 - end.length, "\n") + end,
    ]);

    expect(excerpt).not.toContain("key-value");
    expect(excerpt).toContain("Error: could not start");
  });

  it.each([
    ["nothing is discarded", 16_384],
    ["only blank lines are discarded", 16_385],
    ["blank lines are discarded twice", 40_000],
  ])("keeps an error behind blank lines when %s", (_, length) => {
    const error = "Error: could not start\n";
    const blank = "\n".repeat(length - error.length);

    expect(excerptOf([...blank.match(/\n{1,9000}/g)!, error])).toBe("Error: could not start");
  });

  it("keeps an error behind blank lines when output is discarded at the end of a line", () => {
    const end = "Error: could not start\n";

    expect(excerptOf(["starting".repeat(2_000), "\n".repeat(8_192 - end.length) + end])).toBe(
      "Error: could not start",
    );
  });

  it("keeps the first complete line when the excerpt starts at a line boundary", () => {
    const excerpt = excerptOf([`p\nError: failed\n${"x".repeat(4_082)}`]);

    expect(excerpt).toContain("Error: failed");
  });

  it("keeps the end of a long line without blanks", () => {
    const line = `{${'"a":"b",'.repeat(3_000)}"error":"could-not-start"}`;

    expect(excerptOf([line])).toContain('"error":"could-not-start"}');
  });
});
