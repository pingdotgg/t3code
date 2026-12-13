import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import { describe, expect, it } from "vite-plus/test";
import {
  endpointDefaultPreferenceKey,
  isServerNetworkAccessible,
  resolveCurrentOriginPairingUrl,
  selectPairingEndpoint,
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

it("keeps the chosen LAN address for pairing and QR codes across port changes", () => {
  const lan = (host: string, port: number, isDefault = false) =>
    createAdvertisedEndpoint({
      id: `desktop-lan:http://${host}:${port}`,
      provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
      label: "Local network",
      source: "desktop-core",
      reachability: "lan",
      httpBaseUrl: `http://${host}:${port}`,
      isDefault,
    });

  const saved = endpointDefaultPreferenceKey(lan("10.0.0.5", 4173));
  const wifi = lan("192.168.1.20", 4780, true);
  const ethernet = lan("10.0.0.5", 4780);
  const endpoints = [wifi, ethernet];
  expect(selectPairingEndpoint(endpoints, saved)).toBe(ethernet);
  expect(selectPairingEndpoint([wifi], saved)).toBe(wifi);
  expect(selectPairingEndpoint(endpoints, "desktop-core:lan:http")).toBe(wifi);
  const options = endpoints.map((endpoint) => ({
    id: endpoint.id,
    preferenceKey: endpointDefaultPreferenceKey(endpoint),
    qrShareable: true,
  }));
  expect(selectQrEndpointOption(options, null, saved)?.id).toBe(ethernet.id);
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
