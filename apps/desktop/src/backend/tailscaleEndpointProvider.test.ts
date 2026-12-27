import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveTailscaleAdvertisedEndpoints } from "./tailscaleEndpointProvider.ts";
import { parseTailscalePeers } from "./tailscalePeerDiscovery.ts";

const layerUnusedTailscaleExternalServices = Layer.mergeAll(
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("unexpected Tailscale HTTPS probe")),
  ),
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() => Effect.die("unexpected tailscale status process")),
  ),
);

const protonAndTailscaleInterfaces = {
  pvpnksintrf1: [{ address: "100.85.0.1", family: "IPv4", internal: false }],
  tailscale0: [{ address: "100.74.126.34", family: "IPv4", internal: false }],
};

describe("Tailscale peer discovery", () => {
  const status = {
    BackendState: "Running",
    Self: { ID: "local", DNSName: "desktop.tail.ts.net." },
    Peer: {
      laptop: {
        Online: true,
        InNetworkMap: true,
        DNSName: "Laptop.tail.ts.net.",
        TailscaleIPs: ["100.102.103.104"],
        UserID: 42,
      },
      duplicate: { Online: true, DNSName: "laptop.tail.ts.net" },
      another: { Online: true, DNSName: "build-01.tail.ts.net." },
      self: { Online: true, DNSName: "DESKTOP.tail.ts.net" },
      oldName: { Online: true, ID: "local", DNSName: "old.tail.ts.net." },
      offline: { Online: false, DNSName: "offline.tail.ts.net." },
      expired: { Online: true, Expired: true, DNSName: "expired.tail.ts.net." },
      stale: { Online: true, InNetworkMap: false, DNSName: "stale.tail.ts.net." },
      unknown: { DNSName: "unknown.tail.ts.net." },
      invalid: { Online: true, DNSName: "localhost:777/path.tail.ts.net." },
      userinfo: { Online: true, DNSName: "device@other.tail.ts.net." },
      unrelated: { Online: true, DNSName: "other.example.com." },
      noDnsName: { Online: true, HostName: "backup" },
      malformed: null,
    },
  };

  it("returns only unique online MagicDNS names without leaking peer metadata", () => {
    assert.deepEqual(parseTailscalePeers(JSON.stringify(status)), {
      status: "running",
      hosts: ["build-01.tail.ts.net", "laptop.tail.ts.net"],
    });
  });

  it("never suggests cached peers while disconnected or when status is unavailable", () => {
    assert.deepEqual(parseTailscalePeers(JSON.stringify({ ...status, BackendState: "Stopped" })), {
      status: "off",
      hosts: [],
    });
    assert.deepEqual(parseTailscalePeers("unavailable"), { status: "unknown", hosts: [] });
    assert.deepEqual(parseTailscalePeers('{"BackendState":"Running","Peer":null}'), {
      status: "running",
      hosts: [],
    });
  });
});

describe("tailscale endpoint provider", () => {
  it.effect(
    "ignores a stopped daemon's stale DNS identity and interface without probing Serve",
    () =>
      Effect.gen(function* () {
        const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
          port: 3773,
          networkInterfaces: protonAndTailscaleInterfaces,
          serveEnabled: true,
          statusJson: `{"BackendState":"Stopped","Self":{"DNSName":"old.tail.ts.net.","TailscaleIPs":["100.74.126.34"]}}`,
        });
        assert.isFalse(endpoints.some((endpoint) => endpoint.provider.id === "tailscale"));
      }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect("does not advertise Proton's CGNAT address as a Tailscale pairing endpoint", () =>
    Effect.gen(function* () {
      const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
        port: 3773,
        networkInterfaces: protonAndTailscaleInterfaces,
        statusJson: `{"Self":{"TailscaleIPs":["100.74.126.34"]}}`,
      });
      assert.deepEqual(
        endpoints.map((endpoint) => endpoint.httpBaseUrl),
        ["http://100.74.126.34:3773/"],
      );
    }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect(
    "recognizes a macOS Tailscale tunnel by its IPv6 address when status is unavailable",
    () =>
      Effect.gen(function* () {
        const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
          port: 3773,
          networkInterfaces: {
            utun3: [{ address: "100.85.0.1", family: "IPv4", internal: false }],
            utun4: [
              { address: "100.74.126.34", family: "IPv4", internal: false },
              { address: "fd7a:115c:a1e0::1234", family: "IPv6", internal: false },
            ],
          },
          statusJson: null,
        });
        assert.deepEqual(
          endpoints.map((endpoint) => endpoint.httpBaseUrl),
          ["http://100.74.126.34:3773/"],
        );
      }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect("offers Tailscale HTTPS only when Serve reaches this desktop's backend", () =>
    Effect.gen(function* () {
      const magicDnsStatus = (servedEnvironmentId: string) =>
        resolveTailscaleAdvertisedEndpoints({
          port: 3773,
          serveEnabled: true,
          networkInterfaces: {},
          statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":[]}}`,
        }).pipe(
          Effect.map((endpoints) => endpoints.map((endpoint) => endpoint.status)),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    environmentId:
                      new URL(request.url).hostname === "127.0.0.1"
                        ? "desktop-backend"
                        : servedEnvironmentId,
                    label: "T3 server",
                    platform: { os: "linux", arch: "x64" },
                    serverVersion: "0.1.9",
                    capabilities: { repositoryIdentity: true },
                  }),
                ),
              ),
            ),
          ),
        );

      assert.deepEqual(yield* magicDnsStatus("desktop-backend"), ["available"]);
      assert.deepEqual(yield* magicDnsStatus("another-server"), ["unavailable"]);
    }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect("omits the HTTP Tailscale IP only while Serve answers HTTPS on the backend port", () =>
    Effect.gen(function* () {
      const availableUrls = (
        servePort: number,
        probeResult: "matched" | "other-https" | "unreachable",
      ) =>
        resolveTailscaleAdvertisedEndpoints({
          port: 3773,
          serveEnabled: true,
          servePort,
          networkInterfaces: protonAndTailscaleInterfaces,
          statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":["100.74.126.34"]}}`,
          probe: () => Effect.succeed(probeResult),
        }).pipe(
          Effect.map((endpoints) =>
            endpoints
              .filter((endpoint) => endpoint.status === "available")
              .map((endpoint) => endpoint.httpBaseUrl),
          ),
        );
      const ipUrl = "http://100.74.126.34:3773/";

      assert.deepEqual(yield* availableUrls(3773, "matched"), [
        "https://desktop.example.ts.net:3773/",
      ]);
      assert.deepEqual(yield* availableUrls(3773, "other-https"), []);
      assert.deepEqual(yield* availableUrls(3773, "unreachable"), [ipUrl]);
      assert.deepEqual(yield* availableUrls(443, "matched"), [
        ipUrl,
        "https://desktop.example.ts.net/",
      ]);
    }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );
});
