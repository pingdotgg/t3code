import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createAdvertisedEndpoint } from "@t3tools/shared/advertisedEndpoint";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { BearerConnectionProfile, type ConnectionRoute } from "./connection/catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./connection/model.ts";
import {
  canRevokeOtherClients,
  connectedPairingEndpoints,
  endpointDefaultPreferenceKey,
  pairingShareOptions,
  resolveCurrentOriginPairingUrl,
  selectPairingEndpoint,
  selectPairingShareOption,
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
  const options = pairingShareOptions({
    endpoints,
    credential: "pair",
    hostedAppUrl: "https://app.t3.codes",
  });
  expect(selectPairingShareOption(options, null, saved)?.id).toBe(ethernet.id);
  expect(options[1]?.detail).toContain("10.0.0.5");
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

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectPairingShareOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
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
      hostedAppUrl: "https://app.t3.codes",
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
      "https://app.t3.codes/pair?host=https%3A%2F%2Fhost.t3.example%2F#token=CODE",
      "http://192.168.1.5:3773/pair#token=CODE",
      "http://100.80.1.2:3773/pair#token=CODE",
    ]);
  });

  it("leaves out a WSL address only this machine can open", () => {
    const wsl = bearer("http://172.28.112.5:3774/");
    expect(
      share({
        entry: { ...wsl, enabled: true },
        directEndpoints: [
          { kind: "lan", httpBaseUrl: "http://172.28.112.5:3774" },
          { kind: "tailnet", httpBaseUrl: "http://100.64.0.10:3774/" },
        ],
        prepared: { target: wsl.target, httpBaseUrl: "http://172.28.112.5:3774/" },
        connectHttpBaseUrl: undefined,
        hostOnlyHttpBaseUrl: "http://172.28.112.5:3774/",
      }),
    ).toEqual(["http://100.64.0.10:3774/pair#token=CODE"]);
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
