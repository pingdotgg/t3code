import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveTailscaleAdvertisedEndpoints } from "./tailscaleEndpointProvider.ts";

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

describe("tailscale endpoint provider", () => {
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

  it.effect("does not offer the Tailscale IP over HTTP on the port Serve holds for HTTPS", () =>
    Effect.gen(function* () {
      const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
        port: 3773,
        serveEnabled: true,
        servePort: 3773,
        networkInterfaces: {
          Tailscale: [{ address: "100.74.126.34", family: "IPv4", internal: false }],
        },
        statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":["100.74.126.34"]}}`,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new URL(request.url).hostname === "100.74.126.34"
                  ? new Response("Client sent an HTTP request to an HTTPS server.", { status: 400 })
                  : Response.json({
                      environmentId: "desktop-backend",
                      label: "T3 server",
                      platform: { os: "windows", arch: "x64" },
                      serverVersion: "0.1.9",
                      capabilities: { repositoryIdentity: true },
                    }),
              ),
            ),
          ),
        ),
      );

      assert.deepEqual(
        endpoints
          .filter((endpoint) => endpoint.status === "available")
          .map((endpoint) => endpoint.httpBaseUrl),
        ["https://desktop.example.ts.net:3773/"],
      );
    }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );
  // On Linux the host's own HTTPS check reaches the backend's wildcard listener, not Serve.
  const resolveWithFailedHttpsCheck = (servePublishesPort: boolean) =>
    resolveTailscaleAdvertisedEndpoints({
      port: 3773,
      serveEnabled: true,
      servePort: 3773,
      networkInterfaces: {
        tailscale0: [{ address: "100.74.126.34", family: "IPv4", internal: false }],
      },
      statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":["100.74.126.34"]}}`,
      probe: () => Effect.succeed(false),
      readServePublishesPort: Effect.succeed(servePublishesPort),
    }).pipe(
      Effect.map((endpoints) =>
        endpoints
          .filter((endpoint) => endpoint.status === "available")
          .map((endpoint) => endpoint.httpBaseUrl),
      ),
    );

  it.effect(
    "drops the Tailscale IP when Serve holds the backend port but HTTPS does not answer",
    () =>
      Effect.gen(function* () {
        assert.deepEqual(yield* resolveWithFailedHttpsCheck(true), []);
      }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );

  it.effect("keeps the Tailscale IP while Serve does not hold the backend port", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* resolveWithFailedHttpsCheck(false), ["http://100.74.126.34:3773/"]);
    }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );
});
