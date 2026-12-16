import { describe, expect, it } from "vite-plus/test";
import { ConnectionTransientError } from "@t3tools/client-runtime/connection";
import {
  isServerNetworkAccessible,
  mayBeBlockedByMacLocalNetworkPrivacy,
  resolveCurrentOriginPairingUrl,
  selectQrEndpointOption,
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

describe("mayBeBlockedByMacLocalNetworkPrivacy", () => {
  const transportError = new ConnectionTransientError({
    reason: "network",
    detail: "Failed to fetch remote environment endpoint (HttpClientError: Transport error).",
  });
  const check = (overrides: {
    readonly host?: string;
    readonly error?: unknown;
    readonly isDesktop?: boolean;
    readonly platform?: string;
  }) =>
    mayBeBlockedByMacLocalNetworkPrivacy({
      error: overrides.error ?? transportError,
      pairing: { host: overrides.host ?? "http://192.168.1.20:3773", pairingCode: "ABCDEFGH" },
      isDesktop: overrides.isDesktop ?? true,
      platform: overrides.platform ?? "MacIntel",
    });

  it.each([
    "http://192.168.1.20:3773",
    "10.0.0.5:3773",
    "http://169.254.3.4:3773",
    "studio.local:3773",
    "http://[fe80::1]:3773",
  ])("flags a transport failure to %s on macOS desktop", (host) => {
    expect(check({ host })).toBe(true);
  });

  it.each([
    "http://127.0.0.1:3773",
    "localhost:3773",
    "box.tail1234.ts.net",
    "http://100.100.1.2:3773",
    "example.com",
  ])("ignores %s, which Local Network privacy does not cover", (host) => {
    expect(check({ host })).toBe(false);
  });

  it("ignores other platforms, the browser, and failures after a response", () => {
    expect(check({ platform: "Linux x86_64" })).toBe(false);
    expect(check({ isDesktop: false })).toBe(false);
    expect(
      check({ error: new ConnectionTransientError({ reason: "timeout", detail: "Timed out." }) }),
    ).toBe(false);
  });
});
