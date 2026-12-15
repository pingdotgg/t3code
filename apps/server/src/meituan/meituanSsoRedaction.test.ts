import { describe, expect, it } from "vite-plus/test";

import {
  decodeJwtExpirySeconds,
  extractMisFromToken,
  redactSensitiveText,
  sanitizeStructuredValue,
} from "./meituanSsoRedaction.ts";

const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");
const b64url = (value: string) => Buffer.from(value, "utf8").toString("base64url");

const MTSSO_TOKEN = `AT_FAKE_TEST_TOKEN_1234567890**mtssoprod**FAKESIG**${b64(
  "100000001,demo.user,Demo User,demo@example.com",
)}`;
const REFRESH_TOKEN = "RT_FAKE_TEST_TOKEN_1234567890";
const GATEWAY_TOKEN = "AT_FOR_GW_BASE64_FAKE_TEST_TOKEN_1234567890";
const JWT_TOKEN = `eyJhbGciOiJIUzI1NiJ9.${b64url(
  JSON.stringify({ exp: 1_800_000_000, sub: "demo.user", mis: "demo.user" }),
)}.FAKE_SIGNATURE_1234567890`;

describe("redactSensitiveText", () => {
  it("redacts MTSSO, refresh, gateway and JWT tokens", () => {
    const text = `access ${MTSSO_TOKEN} refresh ${REFRESH_TOKEN} gateway ${GATEWAY_TOKEN} jwt ${JWT_TOKEN}`;
    const redacted = redactSensitiveText(text);
    expect(redacted).not.toContain(MTSSO_TOKEN);
    expect(redacted).not.toContain(REFRESH_TOKEN);
    expect(redacted).not.toContain(GATEWAY_TOKEN);
    expect(redacted).not.toContain(JWT_TOKEN);
    expect(redacted).toContain("[REDACTED_TOKEN]");
    expect(redacted).toContain("[REDACTED_JWT]");
  });

  it("redacts headers, cookies and ssoid assignments", () => {
    const text = [
      "Authorization: Bearer FAKE_BEARER_TOKEN_1234567890",
      "X-SSO-ID: FAKE_X_SSO_ID_1234567890",
      "Cookie: _ssoid=FAKE_COOKIE_1234567890; other=value",
      "Set-Cookie: ssoid=FAKE_SET_COOKIE_1234567890; Path=/",
      "GET /x?_ssoid=FAKE_QUERY_1234567890&ssoid=FAKE_QUERY_2",
    ].join("\n");
    const redacted = redactSensitiveText(text);
    expect(redacted).not.toContain("FAKE_BEARER_TOKEN_1234567890");
    expect(redacted).not.toContain("FAKE_X_SSO_ID_1234567890");
    expect(redacted).not.toContain("FAKE_COOKIE_1234567890");
    expect(redacted).not.toContain("FAKE_SET_COOKIE_1234567890");
    expect(redacted).not.toContain("FAKE_QUERY_1234567890");
    expect(redacted).not.toContain("FAKE_QUERY_2");
    expect(redacted).toContain("[REDACTED]");
  });

  it("redacts sensitive JSON and key=value fields without touching metadata keys", () => {
    const text = JSON.stringify({
      access_token: "FAKE_ACCESS_1234567890",
      refreshToken: "FAKE_REFRESH_1234567890",
      mepAccessToken: "FAKE_MEP_1234567890",
      client_secret: "FAKE_CLIENT_SECRET",
      has_refresh_token: true,
      token_path: "/tmp/token.json",
    });
    const redacted = redactSensitiveText(text);
    expect(redacted).not.toContain("FAKE_ACCESS_1234567890");
    expect(redacted).not.toContain("FAKE_REFRESH_1234567890");
    expect(redacted).not.toContain("FAKE_MEP_1234567890");
    expect(redacted).not.toContain("FAKE_CLIENT_SECRET");
    expect(redacted).toContain('"has_refresh_token":true');
    expect(redacted).toContain('"token_path":"/tmp/token.json"');
    expect(redactSensitiveText("password=hunter2 token=abc subject_token=xyz")).not.toContain(
      "hunter2",
    );
    expect(redactSensitiveText("password=hunter2 token=abc subject_token=xyz")).not.toContain(
      "xyz",
    );
  });

  it("redacts tokens printed by browser-sso-login stdout and stderr", () => {
    const stdout = JSON.stringify({
      success: true,
      token: MTSSO_TOKEN,
      auth_method: "browser_sso",
      expires_in: 3600,
      expires_at: 1_800_000_000,
      operator: "demo.user",
    });
    const stderr = [
      `[Browser SSO] 登录成功，token=${MTSSO_TOKEN}`,
      `[FileTokenStorage] {"refresh_token":"${REFRESH_TOKEN}"}`,
    ].join("\n");
    const redacted = `${redactSensitiveText(stdout)}\n${redactSensitiveText(stderr)}`;
    expect(redacted).not.toContain(MTSSO_TOKEN);
    expect(redacted).not.toContain(REFRESH_TOKEN);
    expect(redacted).not.toContain("mtssoprod");
  });

  it("truncates long text safely at UTF-16 surrogate boundaries", () => {
    const long = redactSensitiveText("a".repeat(1500));
    expect(long.endsWith("...[truncated]")).toBe(true);
    expect(long.length).toBe(1000 + "...[truncated]".length);
    const surrogate = redactSensitiveText(`${"a".repeat(999)}😀`);
    expect(surrogate).toBe(`${"a".repeat(999)}...[truncated]`);
  });

  it("redacts ssoid, sso token, agent client secret and authorization refresh/attestation variants", () => {
    const samples = [
      JSON.stringify({ _ssoid: "FAKE_SSOID_UNDERSCORE_123" }),
      JSON.stringify({ ssoToken: "FAKE_SSO_TOKEN_CAMEL_123" }),
      "sso_token=FAKE_SSO_TOKEN_SNAKE_123",
      "AGENT_SSO_CLIENT_SECRET=FAKE_AGENT_SECRET_123",
      "Authorization-Refresh: FAKE_AUTH_REFRESH_123",
      "Authorization-Attestation: FAKE_AUTH_ATTESTATION_123",
      JSON.stringify({ agent_sso_client_secret_set: true, token_path: "/tmp/token.json" }),
    ];
    for (const sample of samples) {
      const redacted = redactSensitiveText(sample);
      expect(redacted).not.toMatch(/FAKE_[A-Z_]+_123/);
    }
    const note = redactSensitiveText(JSON.stringify({ agent_sso_client_secret_set: true }));
    expect(note).toContain('"agent_sso_client_secret_set":true');
  });

  it("does not leak past escaped quotes inside cookie header values", () => {
    const redacted = redactSensitiveText('{"cookie":"a=\\"1\\"; sid=SECRET_COOKIE_VALUE"}');
    expect(redacted).not.toContain("SECRET_COOKIE_VALUE");
    expect(redacted).not.toContain("sid=");
  });
});

describe("sanitizeStructuredValue", () => {
  it("recursively redacts sensitive keys and string values", () => {
    const result = sanitizeStructuredValue({
      access_token: MTSSO_TOKEN,
      nested: {
        refreshToken: REFRESH_TOKEN,
        has_refresh_token: true,
        token_path: "/tmp/token.json",
        entries: [
          {
            cookie: "FAKE_COOKIE",
            message: `Authorization: Bearer FAKE_TOKEN_1234567890`,
          },
        ],
      },
      token_exchange_attestation: JWT_TOKEN,
      mis: "demo.user",
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(MTSSO_TOKEN);
    expect(serialized).not.toContain(REFRESH_TOKEN);
    expect(serialized).not.toContain(JWT_TOKEN);
    expect(serialized).not.toContain("FAKE_COOKIE");
    expect(serialized).not.toContain("FAKE_TOKEN_1234567890");
    expect(result).toMatchObject({
      access_token: "[REDACTED]",
      nested: { has_refresh_token: true, token_path: "/tmp/token.json" },
      mis: "demo.user",
    });
  });

  it("redacts set-cookie keys in structured values", () => {
    const result = sanitizeStructuredValue({ "set-cookie": "FAKE_SECRET" });
    expect(JSON.stringify(result)).not.toContain("FAKE_SECRET");
    expect(result).toEqual({ "set-cookie": "[REDACTED]" });
  });

  it("redacts non-JWT token exchange attestations by key", () => {
    const result = sanitizeStructuredValue({
      token_exchange_attestation: "opaque-non-jwt-attestation-value",
    });
    expect(JSON.stringify(result)).not.toContain("opaque-non-jwt-attestation-value");
    expect(result).toMatchObject({ token_exchange_attestation: "[REDACTED]" });
  });

  it("keeps shared DAG references intact while still guarding true cycles", () => {
    const shared = ["v22.7.0", "v20.20.2"];
    const dag = { first: shared, second: shared, nested: { versions: shared } };
    const sanitized = sanitizeStructuredValue(dag) as {
      readonly first: unknown;
      readonly second: unknown;
      readonly nested: { readonly versions: unknown };
    };
    expect(sanitized.first).toEqual(["v22.7.0", "v20.20.2"]);
    expect(sanitized.second).toEqual(["v22.7.0", "v20.20.2"]);
    expect(sanitized.nested.versions).toEqual(["v22.7.0", "v20.20.2"]);

    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic.self = cyclic;
    const sanitizedCycle = sanitizeStructuredValue(cyclic) as Record<string, unknown>;
    expect(sanitizedCycle.name).toBe("loop");
    expect(sanitizedCycle.self).toBe("[REDACTED]");
  });
});

describe("token helpers", () => {
  it("extracts only the safe mis from MTSSO and JWT tokens", () => {
    expect(extractMisFromToken(MTSSO_TOKEN)).toBe("demo.user");
    expect(extractMisFromToken(MTSSO_TOKEN)).not.toContain("demo@example.com");
    expect(
      extractMisFromToken(
        `eyJhbGciOiJIUzI1NiJ9.${b64url(JSON.stringify({ login: "demo.user2" }))}.signature_123456`,
      ),
    ).toBe("demo.user2");
    expect(
      extractMisFromToken(
        `eyJhbGciOiJIUzI1NiJ9.${b64url(JSON.stringify({ sub: "demo@example.com" }))}.signature_123456`,
      ),
    ).toBeNull();
    expect(extractMisFromToken(REFRESH_TOKEN)).toBeNull();
  });

  it("decodes only expiry and a validated subject from JWT payloads", () => {
    expect(decodeJwtExpirySeconds(JWT_TOKEN)).toEqual({ exp: 1_800_000_000, sub: "demo.user" });
    expect(
      decodeJwtExpirySeconds(
        `eyJhbGciOiJIUzI1NiJ9.${b64url(
          JSON.stringify({ exp: -1, sub: "demo.user", email: "demo@example.com" }),
        )}.signature_123456`,
      ),
    ).toEqual({ exp: null, sub: "demo.user" });
    expect(decodeJwtExpirySeconds("not-a-jwt")).toEqual({ exp: null, sub: null });
  });
});
