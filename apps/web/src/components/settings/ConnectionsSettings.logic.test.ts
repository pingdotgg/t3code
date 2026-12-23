import { directPairingEndpoints } from "@t3tools/client-runtime/environment";
import type { DesktopUpdateState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { ServerClientSessionRecord } from "~/environments/primary";
import {
  endpointDefaultPreferenceKey,
  isQrShareableEndpoint,
  isServerNetworkAccessible,
  resolveAdvertisedEndpointPairingUrl,
  resolveCurrentOriginPairingUrl,
  resolveLocalVersionStatusLabel,
  selectPairingEndpoint,
  selectQrEndpointOption,
  sortDesktopClientSessions,
  summarizeAuthorizedClients,
  togglePairingScopeSelection,
} from "./ConnectionsSettings.logic";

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

describe("resolveCurrentOriginPairingUrl", () => {
  it.each([
    ["t3code://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["http://127.0.0.2:3773/settings", null],
    ["http://[::ffff:127.0.0.1]:3773/settings", null],
    ["http://0.0.0.0:3773/settings", null],
    ["http://[::]:3773/settings", null],
    ["http://[::ffff:0.0.0.0]:3773/settings", null],
    ["http://t3.localhost:3773/settings/connections", null],
    ["http://t3.localhost.:3773/settings", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

describe("selectQrEndpointOption", () => {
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

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("directPairingEndpoints", () => {
  const defaults = (endpoints: ReturnType<typeof directPairingEndpoints>) => ({
    link: selectPairingEndpoint(endpoints)?.label,
    qr: selectQrEndpointOption(
      endpoints.map((endpoint) => ({
        id: endpoint.id,
        label: endpoint.label,
        preferenceKey: endpointDefaultPreferenceKey(endpoint),
        qrShareable: isQrShareableEndpoint(endpoint),
      })),
      null,
      null,
    )?.label,
  });

  it("pairs a saved environment at the addresses its server reports, preferring Tailscale Serve", () => {
    const endpoints = directPairingEndpoints([
      { kind: "lan", httpBaseUrl: "http://192.168.1.20:3773/" },
      { kind: "tailnet", httpBaseUrl: "https://box.example.ts.net/" },
    ]);
    const [serveUrl, lanUrl] = endpoints.map((endpoint) =>
      resolveAdvertisedEndpointPairingUrl(endpoint, "PAIRCODE"),
    );

    expect(new URL(serveUrl!).searchParams.get("host")).toBe("https://box.example.ts.net/");
    expect(lanUrl).toBe("http://192.168.1.20:3773/pair#token=PAIRCODE");
    expect(defaults(endpoints)).toEqual({ link: "box.example.ts.net", qr: "box.example.ts.net" });
    expect(defaults(endpoints.slice(1))).toEqual({
      link: "192.168.1.20:3773",
      qr: "192.168.1.20:3773",
    });
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});

describe("sortDesktopClientSessions", () => {
  it("puts the current session first, then connected ones, then newest issued", () => {
    const session = (sessionId: string, issuedAt: string, current = false, connected = false) =>
      ({ sessionId, issuedAt, current, connected }) as unknown as ServerClientSessionRecord;
    const sorted = sortDesktopClientSessions([
      session("old", "2026-01-01T00:00:00.000Z"),
      session("connected", "2026-01-02T00:00:00.000Z", false, true),
      session("new", "2026-01-03T00:00:00.000Z"),
      session("current", "2025-12-01T00:00:00.000Z", true),
    ]);
    expect(sorted.map((entry) => entry.sessionId)).toEqual(["current", "connected", "new", "old"]);
  });
});

describe("summarizeAuthorizedClients", () => {
  it("shows loading, not zero clients, until the access snapshot arrives", () => {
    expect(summarizeAuthorizedClients(null, true)).toBe("Loading…");
    expect(summarizeAuthorizedClients(null, false)).toBeNull();
    expect(summarizeAuthorizedClients({ sessions: [], links: [] }, false)).toBe("0 clients");
  });
});
