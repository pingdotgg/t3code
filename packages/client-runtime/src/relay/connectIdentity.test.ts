import { AuthSessionId, EnvironmentId, type AuthClientSession } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  disambiguateRelayEnvironmentLabels,
  formatClerkAccountLabel,
  formatClerkAuthMethodLabel,
  isConnectedMobileClientSession,
} from "./connectIdentity.ts";

describe("disambiguateRelayEnvironmentLabels", () => {
  it("keeps unique labels unchanged and appends the shortest distinct ID suffix for duplicates", () => {
    const uniqueId = EnvironmentId.make("env_unique_1234");
    const firstMac = EnvironmentId.make("env_mac_aaaa1111");
    const secondMac = EnvironmentId.make("env_mac_bbbb1111");
    const labels = disambiguateRelayEnvironmentLabels([
      { environmentId: uniqueId, label: "Build box" },
      { environmentId: firstMac, label: "Studio Mac" },
      { environmentId: secondMac, label: "Studio Mac" },
    ]);

    expect(labels.get(uniqueId)).toBe("Build box");
    expect(labels.get(firstMac)).toBe("Studio Mac (aa1111)");
    expect(labels.get(secondMac)).toBe("Studio Mac (bb1111)");
    expect(labels.get(firstMac)).not.toBe(labels.get(secondMac));
  });

  it("uses a 4-character suffix when the tails already differ", () => {
    const first = EnvironmentId.make("env_1000_ab12");
    const second = EnvironmentId.make("env_1000_cd34");
    const labels = disambiguateRelayEnvironmentLabels([
      { environmentId: first, label: "Studio Mac" },
      { environmentId: second, label: "Studio Mac" },
    ]);

    expect(labels.get(first)).toBe("Studio Mac (ab12)");
    expect(labels.get(second)).toBe("Studio Mac (cd34)");
  });
});

describe("formatClerkAccountLabel", () => {
  it("prefers primary email, then other email, then full name, then username", () => {
    expect(
      formatClerkAccountLabel({
        primaryEmailAddress: { emailAddress: "sam@example.com" },
        fullName: "Sam",
      }),
    ).toBe("sam@example.com");
    expect(
      formatClerkAccountLabel({
        primaryEmailAddress: null,
        emailAddresses: [{ emailAddress: "alt@example.com" }],
        fullName: "Sam",
      }),
    ).toBe("alt@example.com");
    expect(formatClerkAccountLabel({ fullName: "Sam Rivera", username: "sam" })).toBe("Sam Rivera");
    expect(formatClerkAccountLabel({ username: "sam" })).toBe("sam");
    expect(formatClerkAccountLabel(null)).toBeNull();
  });
});

describe("formatClerkAuthMethodLabel", () => {
  it("maps known Clerk strategies and hides unknown or missing strategies", () => {
    expect(formatClerkAuthMethodLabel("oauth_github")).toBe("GitHub");
    expect(formatClerkAuthMethodLabel("oauth_google")).toBe("Google");
    expect(formatClerkAuthMethodLabel("email_code")).toBe("Email");
    expect(formatClerkAuthMethodLabel("passkey")).toBe("Passkey");
    expect(formatClerkAuthMethodLabel("unknown_provider")).toBeNull();
    expect(formatClerkAuthMethodLabel(null)).toBeNull();
  });
});

describe("isConnectedMobileClientSession", () => {
  const makeSession = (
    deviceType: AuthClientSession["client"]["deviceType"],
    overrides: Partial<AuthClientSession> = {},
  ): AuthClientSession => ({
    sessionId: AuthSessionId.make("sess-1"),
    subject: "cloud-connect",
    scopes: [],
    method: "bearer-access-token",
    client: { deviceType, label: "T3 Code", os: "iPadOS" },
    issuedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    expiresAt: DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"),
    lastConnectedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    connected: true,
    current: false,
    ...overrides,
  });

  it("matches active remote phone and tablet sessions while excluding desktop and current", () => {
    expect(isConnectedMobileClientSession(makeSession("mobile"))).toBe(true);
    expect(isConnectedMobileClientSession(makeSession("tablet"))).toBe(true);
    expect(isConnectedMobileClientSession(makeSession("desktop"))).toBe(false);
    expect(isConnectedMobileClientSession(makeSession("mobile", { connected: false }))).toBe(false);
    expect(isConnectedMobileClientSession(makeSession("tablet", { current: true }))).toBe(false);
  });
});
