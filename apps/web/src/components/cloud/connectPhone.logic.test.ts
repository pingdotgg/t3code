import {
  AuthSessionId,
  EnvironmentId,
  type AdvertisedEndpoint,
  type AuthClientSession,
} from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  findNewConnectedMobileSession,
  resolveConnectPhoneTarget,
  resolveDirectPhonePairingUrl,
  resolvePhoneTargetDisplayName,
  selectPhoneQrEndpoints,
} from "./connectPhone.logic";

const env1 = EnvironmentId.make("env_studio_1111");
const env2 = EnvironmentId.make("env_studio_2222");

describe("resolveConnectPhoneTarget", () => {
  it("selects the sole computer when target is unspecified, and asks when multiple exist", () => {
    expect(
      resolveConnectPhoneTarget({
        candidates: [{ environmentId: env1 }],
        requestedId: null,
        explicitSelection: false,
      }),
    ).toEqual({ kind: "selected", environment: { environmentId: env1 } });

    expect(
      resolveConnectPhoneTarget({
        candidates: [{ environmentId: env1 }, { environmentId: env2 }],
        requestedId: null,
        explicitSelection: false,
      }),
    ).toEqual({
      kind: "choose",
      reason: "unclear",
      candidates: [{ environmentId: env1 }, { environmentId: env2 }],
    });
  });

  it("asks again instead of silently switching when an explicitly selected computer disappears", () => {
    expect(
      resolveConnectPhoneTarget({
        candidates: [{ environmentId: env2 }],
        requestedId: env1,
        explicitSelection: true,
      }),
    ).toEqual({
      kind: "choose",
      reason: "missing",
      candidates: [{ environmentId: env2 }],
    });
  });
});

describe("resolvePhoneTargetDisplayName", () => {
  it("uses the T3 Connect advertised label and disambiguates duplicate names identically", () => {
    const discovered: ReadonlyArray<RelayClientEnvironmentRecord> = [
      {
        environmentId: env1,
        label: "Studio Mac",
        endpoint: {
          httpBaseUrl: "https://one.t3.codes",
          wsBaseUrl: "wss://one.t3.codes",
          providerKind: "cloudflare_tunnel",
        },
        linkedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        environmentId: env2,
        label: "Studio Mac",
        endpoint: {
          httpBaseUrl: "https://two.t3.codes",
          wsBaseUrl: "wss://two.t3.codes",
          providerKind: "cloudflare_tunnel",
        },
        linkedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    expect(
      resolvePhoneTargetDisplayName({
        environmentId: env1,
        localLabel: "This Mac",
        serverLabel: "Studio Mac",
        discoveredEnvironments: discovered,
      }),
    ).toBe("Studio Mac (1111)");
  });
});

describe("findNewConnectedMobileSession", () => {
  const makeSession = (
    id: string,
    overrides: Partial<AuthClientSession> = {},
  ): AuthClientSession => ({
    sessionId: AuthSessionId.make(id),
    subject: "cloud-connect",
    scopes: [],
    method: "bearer-access-token",
    client: { deviceType: "mobile", label: "T3 Code Mobile", os: "iOS" },
    issuedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    expiresAt: DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"),
    lastConnectedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    connected: true,
    current: false,
    ...overrides,
  });

  it("reports only a newly connected mobile session not in the baseline", () => {
    const existing = makeSession("sess-old");
    const desktop = makeSession("sess-desktop", {
      client: { deviceType: "desktop", label: "Desktop" },
    });
    const offline = makeSession("sess-offline", { connected: false });
    const freshMobile = makeSession("sess-new", {
      issuedAt: DateTime.makeUnsafe("2026-01-01T00:05:00.000Z"),
    });

    const freshTablet = makeSession("sess-tablet", {
      client: { deviceType: "tablet", label: "T3 Code Mobile", os: "iPadOS" },
      issuedAt: DateTime.makeUnsafe("2026-01-01T00:06:00.000Z"),
    });

    expect(
      findNewConnectedMobileSession({
        baselineSessionIds: new Set(["sess-old"]),
        sessions: [existing, desktop, offline],
      }),
    ).toBeNull();

    expect(
      findNewConnectedMobileSession({
        baselineSessionIds: new Set(["sess-old"]),
        sessions: [existing, desktop, offline, freshMobile],
      })?.sessionId,
    ).toBe("sess-new");

    expect(
      findNewConnectedMobileSession({
        baselineSessionIds: new Set(["sess-old", "sess-new"]),
        sessions: [existing, freshMobile, freshTablet],
      })?.sessionId,
    ).toBe("sess-tablet");
  });
});

describe("selectPhoneQrEndpoints", () => {
  it("excludes loopback and unavailable endpoints from phone QR options", () => {
    const endpoints: ReadonlyArray<AdvertisedEndpoint> = [
      {
        id: "desktop-loopback:1",
        label: "Loopback",
        httpBaseUrl: "http://127.0.0.1:3773",
        wsBaseUrl: "ws://127.0.0.1:3773",
        reachability: "loopback",
        source: "desktop-core",
        status: "available",
        isDefault: true,
        provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
        compatibility: { hostedHttpsApp: "unknown", desktopApp: "compatible" },
      },
      {
        id: "desktop-lan:1",
        label: "Local network",
        httpBaseUrl: "http://192.168.1.10:3773",
        wsBaseUrl: "ws://192.168.1.10:3773",
        reachability: "lan",
        source: "desktop-core",
        status: "available",
        isDefault: false,
        provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
        compatibility: { hostedHttpsApp: "mixed-content-blocked", desktopApp: "compatible" },
      },
      {
        id: "tailscale-magicdns:1",
        label: "Tailscale HTTPS",
        httpBaseUrl: "https://mac.tailnet.ts.net",
        wsBaseUrl: "wss://mac.tailnet.ts.net",
        reachability: "private-network",
        source: "desktop-addon",
        status: "unavailable",
        isDefault: false,
        provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: true },
        compatibility: { hostedHttpsApp: "compatible", desktopApp: "compatible" },
      },
    ];
    expect(selectPhoneQrEndpoints(endpoints).map((endpoint) => endpoint.id)).toEqual([
      "desktop-lan:1",
    ]);
  });
});

describe("resolveDirectPhonePairingUrl", () => {
  it("prefers non-loopback tailnet direct endpoints and rejects loopback origins", () => {
    expect(
      resolveDirectPhonePairingUrl({
        selectedAdvertisedEndpoint: null,
        directEndpoints: [
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773" },
          { kind: "tailnet", httpBaseUrl: "https://mac.tailnet.ts.net" },
        ],
        isPrimaryAccess: true,
        credential: "tok_123",
        currentHref: "http://127.0.0.1:3773/",
      }),
    ).toContain("mac.tailnet.ts.net");

    expect(
      resolveDirectPhonePairingUrl({
        selectedAdvertisedEndpoint: null,
        directEndpoints: [{ kind: "lan", httpBaseUrl: "http://127.0.0.1:3773" }],
        isPrimaryAccess: true,
        credential: "tok_123",
        currentHref: "http://localhost:3773/",
      }),
    ).toBeNull();
  });
});
