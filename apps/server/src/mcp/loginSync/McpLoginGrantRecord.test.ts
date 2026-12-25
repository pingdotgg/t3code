import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { accountIdentity, McpLoginGrantPayload, splitServerName } from "./McpLoginGrantRecord.ts";

it("reads account identity from a JWT access token without keeping the token in the id", () => {
  const payload = Buffer.from(
    JSON.stringify({ sub: "acct_1", email: "work@example.com" }),
  ).toString("base64url");
  const token = `aaa.${payload}.sig`;
  const identity = accountIdentity({
    accessToken: token,
    issuer: "https://issuer.example",
    clientId: "t3",
  });
  assert.strictEqual(identity.accountId, "acct_1");
  assert.strictEqual(identity.accountLabel, "work");
  assert.ok(!identity.accountId.includes(token));
  // One unusable claim doesn't hide the other, or two accounts would merge as `unknown`.
  const oddEmail = Buffer.from(JSON.stringify({ sub: "acct_2", email: null })).toString(
    "base64url",
  );
  assert.strictEqual(
    accountIdentity({ accessToken: `aaa.${oddEmail}.sig`, issuer: "i", clientId: "t3" }).accountId,
    "acct_2",
  );
});

it("names no account for an opaque token, and never uses the token as the id", () => {
  for (const [accessToken, clientId] of [
    ["opaque-secret-token", "t3"],
    ["not.a-jwt.sig", "other"],
  ] as const) {
    const identity = accountIdentity({ accessToken, issuer: "https://issuer.example", clientId });
    assert.deepStrictEqual(identity, { accountId: "unknown", accountLabel: undefined });
    assert.ok(!identity.accountId.includes(accessToken));
  }
});

it("decodes a payload of secrets alone, and one with an oauth grant", () => {
  const decode = Schema.decodeUnknownSync(McpLoginGrantPayload);
  const secretsOnly = {
    version: 1,
    serverName: "notes",
    url: "https://notes.example/mcp",
    accountId: "unknown",
    secrets: { Authorization: "Bearer abc123" },
    revoked: false,
  };
  assert.deepStrictEqual(decode(secretsOnly), secretsOnly);

  const withOAuth = {
    ...secretsOnly,
    oauth: {
      accessToken: "access",
      tokenEndpoint: "https://issuer.example/token",
      clientId: "t3",
      issuer: "https://issuer.example",
      resource: secretsOnly.url,
      url: secretsOnly.url,
    },
  };
  assert.deepStrictEqual(decode(withOAuth), withOAuth);
});

it("names the second account from the label, then by number", () => {
  assert.strictEqual(
    splitServerName("cloudflare", new Set(["cloudflare"]), "work"),
    "cloudflare-work",
  );
  assert.strictEqual(
    splitServerName("cloudflare", new Set(["cloudflare"]), undefined),
    "cloudflare-2",
  );
});

it("never reuses a taken name, and makes a label safe for a server name", () => {
  const taken = new Set(["cloudflare", "cloudflare-work"]);
  assert.strictEqual(splitServerName("cloudflare", taken, "work"), "cloudflare-work-2");
  assert.strictEqual(splitServerName("cloudflare", taken, "Jo.Doe+mcp"), "cloudflare-jo-doe-mcp");
});
