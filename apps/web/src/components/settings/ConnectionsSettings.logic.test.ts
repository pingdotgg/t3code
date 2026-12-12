import { describe, expect, it } from "vite-plus/test";
import {
  directPairingEndpoints,
  endpointDefaultPreferenceKey,
  isQrShareableEndpoint,
  isServerNetworkAccessible,
  resolveAdvertisedEndpointPairingUrl,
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
