import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  resolveCurrentOriginPairingUrl,
  selectQrEndpointOption,
  selectPairingEndpoint,
  serverTailscaleEndpoint,
  resolveAdvertisedEndpointPairingUrl,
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
    ["https://host.example.ts.net/settings", null],
    ["https://host.example.com/settings", "https://host.example.com/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

it("pairs over the host's HTTPS route by default and preserves an explicit LAN choice", () => {
  const lan = createAdvertisedEndpoint({
    id: "desktop-lan:http://192.168.1.42:3773",
    provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
    source: "desktop-core",
    label: "Local network",
    httpBaseUrl: "http://192.168.1.42:3773",
    isDefault: true,
    reachability: "lan",
  });
  const tailscale = serverTailscaleEndpoint([
    { kind: "tailnet", httpBaseUrl: "http://100.64.1.10:3773/" },
    { kind: "tailnet", httpBaseUrl: "https://box.test.ts.net:8443/" },
  ]);
  if (!tailscale) throw new Error("Expected a Tailscale endpoint");
  const endpoints = [lan, tailscale];
  expect(selectPairingEndpoint(endpoints)).toBe(tailscale);
  expect(selectPairingEndpoint(endpoints, "desktop-core:lan:http")).toBe(lan);
  const link = new URL(resolveAdvertisedEndpointPairingUrl(tailscale, "PAIRCODE", "this-host"));
  expect(link.hash).toBe("#token=PAIRCODE&environmentId=this-host");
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
