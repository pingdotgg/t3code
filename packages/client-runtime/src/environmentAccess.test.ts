import { EnvironmentId } from "@t3tools/contracts";
import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { BearerConnectionProfile, type ConnectionRoute } from "./connection/catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./connection/model.ts";
import {
  canRevokeOtherClients,
  connectedPairingEndpoints,
  endpointDefaultPreferenceKey,
  environmentAccessLists,
  pairingShareOptions,
  resolveAccessEnvironmentId,
  resolveCurrentOriginPairingUrl,
  resolveHostedPairingUrl,
  selectPairingShareOption,
  summarizeAuthorizedClients,
  togglePairingScopeSelection,
} from "./environmentAccess.ts";

describe("togglePairingScopeSelection", () => {
  it.each([
    {
      label: "adds terminal:read when terminal:operate is selected",
      current: ["orchestration:read"],
      scope: "terminal:operate",
      checked: true,
      expected: ["orchestration:read", "terminal:operate", "terminal:read"],
    },
    {
      label: "drops terminal:operate when terminal:read is cleared",
      current: ["terminal:read", "terminal:operate", "relay:read"],
      scope: "terminal:read",
      checked: false,
      expected: ["relay:read"],
    },
    {
      label: "keeps terminal:read when terminal:operate is cleared",
      current: ["terminal:read", "terminal:operate"],
      scope: "terminal:operate",
      checked: false,
      expected: ["terminal:read"],
    },
    {
      label: "toggles unrelated scopes on their own",
      current: ["terminal:read"],
      scope: "filesystem:read",
      checked: true,
      expected: ["terminal:read", "filesystem:read"],
    },
  ] as const)("$label", ({ current, scope, checked, expected }) => {
    expect(togglePairingScopeSelection(current, scope, checked)).toEqual(expected);
  });
});

describe("canRevokeOtherClients", () => {
  const signedIn = (method: "dpop-access-token" | "bearer-access-token", ...keys: string[]) =>
    ({
      clientSessions: [{ current: true, method }],
      connectDevices: keys.map((proofKeyThumbprint) => ({ proofKeyThumbprint })),
    }) as unknown as Parameters<typeof canRevokeOtherClients>[0];

  it.each([
    ["only this device's approval", signedIn("dpop-access-token", "own"), "own", false],
    ["another approved device", signedIn("dpop-access-token", "own", "other"), "own", true],
    [
      "an approval while this device's key is unknown",
      signedIn("dpop-access-token", "own"),
      null,
      true,
    ],
    ["an approval the server does not spare", signedIn("bearer-access-token", "own"), "own", true],
    ["nothing else", signedIn("bearer-access-token"), "own", false],
  ] as const)("with %s", (_label, lists, deviceKey, expected) => {
    expect(canRevokeOtherClients(lists, deviceKey)).toBe(expected);
  });
});

describe("resolveCurrentOriginPairingUrl", () => {
  it.each([
    ["agentvela://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["http://localhost:5173/", null],
    ["http://127.0.0.2:3773/settings", null],
    ["http://[::ffff:127.0.0.1]:3773/settings", null],
    ["http://0.0.0.0:3773/settings", null],
    ["http://[::]:3773/settings", null],
    ["http://[::ffff:0.0.0.0]:3773/settings", null],
    ["http://t3.localhost:3773/settings/connections", null],
    ["http://t3.localhost.:3773/settings", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
    ["http://192.168.1.20:3773/", "http://192.168.1.20:3773/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

describe("selectPairingShareOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "tailscale-ip:http://100.84.12.7:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "tailscale-ip:http://100.84.12.8:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("resolves an explicit selection by unique endpoint id, not the shared preference key", () => {
    expect(
      selectPairingShareOption(options, "tailscale-ip:http://100.84.12.8:4780", null)?.id,
    ).toBe("tailscale-ip:http://100.84.12.8:4780");
  });

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectPairingShareOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

describe("endpointDefaultPreferenceKey", () => {
  it("keeps two VPN addresses apart so setting one default does not mark the other", () => {
    const vpnEndpoint = (address: string) =>
      createAdvertisedEndpoint({
        id: `vpn-ip:http://${address}:3773`,
        label: "VPN IP",
        provider: { id: "vpn", label: "VPN", kind: "private-network", isAddon: true },
        httpBaseUrl: `http://${address}:3773`,
        reachability: "private-network",
        source: "desktop-addon",
      });

    expect(endpointDefaultPreferenceKey(vpnEndpoint("100.81.22.33"))).not.toBe(
      endpointDefaultPreferenceKey(vpnEndpoint("100.82.22.33")),
    );
  });
});

describe("resolveAccessEnvironmentId", () => {
  const primary = EnvironmentId.make("primary");
  const service = EnvironmentId.make("service");
  const laptop = EnvironmentId.make("laptop");
  it.each([
    {
      label: "defaults to the primary environment",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: primary,
    },
    {
      label: "falls back to a connected saved environment without a primary",
      primaryEnvironmentId: null,
      environments: [
        { environmentId: laptop, connected: false },
        { environmentId: service, connected: true },
      ],
      selected: null,
      expected: service,
    },
    {
      label: "keeps an explicit choice",
      primaryEnvironmentId: primary,
      environments: [
        { environmentId: primary, connected: true },
        { environmentId: laptop, connected: false },
      ],
      selected: laptop,
      expected: laptop,
    },
    {
      label: "drops a choice that is no longer listed",
      primaryEnvironmentId: null,
      environments: [{ environmentId: service, connected: true }],
      selected: laptop,
      expected: service,
    },
    {
      label: "has nothing to show without environments",
      primaryEnvironmentId: null,
      environments: [],
      selected: null,
      expected: null,
    },
  ])("$label", ({ primaryEnvironmentId, environments, selected, expected }) => {
    expect(resolveAccessEnvironmentId({ primaryEnvironmentId, environments, selected })).toBe(
      expected,
    );
  });
});

describe("connectedPairingEndpoints", () => {
  const environmentId = EnvironmentId.make("env");
  const bearer = (httpBaseUrl: string, learned = false): ConnectionRoute => ({
    target: new BearerConnectionTarget({
      environmentId,
      label: "Host",
      connectionId: `bearer:${httpBaseUrl}`,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId: `bearer:${httpBaseUrl}`,
        environmentId,
        label: "Host",
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace("http", "ws"),
        ...(learned ? { learned: true } : {}),
      }),
    ),
  });
  const relayTarget = new RelayConnectionTarget({ environmentId, label: "Host" });
  const share = (input: Parameters<typeof connectedPairingEndpoints>[0]) =>
    pairingShareOptions({
      endpoints: connectedPairingEndpoints(input),
      credential: "CODE",
      hostedAppUrl: "https://app.example.com",
    }).map(({ url }) => url);

  it("offers the address in use first, then each other address once", () => {
    const saved = bearer("http://192.168.1.5:3773/");
    expect(
      share({
        entry: {
          ...saved,
          enabled: true,
          alternateRoutes: [bearer("http://10.9.9.9:3773/", true)],
        },
        directEndpoints: [
          { kind: "lan", httpBaseUrl: "http://192.168.1.5:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.80.1.2:3773/" },
        ],
        prepared: { target: relayTarget, httpBaseUrl: "https://host.t3.example/" },
        connectHttpBaseUrl: "https://host.t3.example/",
      }),
    ).toEqual([
      "https://app.example.com/pair?host=https%3A%2F%2Fhost.t3.example%2F#token=CODE",
      "http://192.168.1.5:3773/pair#token=CODE",
      "http://100.80.1.2:3773/pair#token=CODE",
    ]);
  });

  it("offers nothing when the environment is only known by a loopback address", () => {
    const saved = bearer("http://127.0.0.1:3773/");
    expect(
      share({
        entry: { ...saved, enabled: true },
        directEndpoints: undefined,
        prepared: { target: saved.target, httpBaseUrl: "http://127.0.0.1:3773/" },
        connectHttpBaseUrl: undefined,
      }),
    ).toEqual([]);
  });
});

describe("environmentAccessLists", () => {
  it("lists the current session first, then connected ones, then newest issued", () => {
    const session = (sessionId: string, issuedAt: string, current = false, connected = false) => ({
      sessionId,
      scopes: [],
      issuedAt: DateTime.makeUnsafe(issuedAt),
      expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
      lastConnectedAt: null,
      current,
      connected,
    });
    const { clientSessions } = environmentAccessLists({
      pairingLinks: [],
      clientSessions: [
        session("old", "2026-01-01T00:00:00.000Z"),
        session("connected", "2026-01-02T00:00:00.000Z", false, true),
        session("new", "2026-01-03T00:00:00.000Z"),
        session("current", "2025-12-01T00:00:00.000Z", true),
      ],
    } as unknown as Parameters<typeof environmentAccessLists>[0]);
    expect(clientSessions.map((entry) => entry.sessionId)).toEqual([
      "current",
      "connected",
      "new",
      "old",
    ]);
  });
});

describe("summarizeAuthorizedClients", () => {
  it("shows loading, not zero clients, until the access snapshot arrives", () => {
    expect(summarizeAuthorizedClients(null, true)).toBe("Loading…");
    expect(summarizeAuthorizedClients(null, false)).toBeNull();
    expect(summarizeAuthorizedClients({ sessions: [], links: [] }, false)).toBe("0 clients");
  });
});

describe("resolveHostedPairingUrl", () => {
  const address = "https://host.example.ts.net:3773";

  it("is null without a hosted app or for an address it cannot reach", () => {
    expect(resolveHostedPairingUrl(address, "CODE", null)).toBeNull();
    expect(
      resolveHostedPairingUrl("http://192.168.1.44:3773", "CODE", "https://app.example.com"),
    ).toBeNull();
  });

  it("puts the credential in the hash, never in the query", () => {
    expect(resolveHostedPairingUrl(address, "CODE", "https://app.example.com")).toBe(
      "https://app.example.com/pair?host=https%3A%2F%2Fhost.example.ts.net%3A3773#token=CODE",
    );
  });
});
