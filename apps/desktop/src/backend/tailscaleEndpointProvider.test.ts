import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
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

  it.effect(
    "omits the HTTP Tailscale IP endpoint whenever Tailscale Serve terminates HTTPS on the backend port",
    () =>
      Effect.gen(function* () {
        const descriptorResponse = (environmentId: string) =>
          Response.json({
            environmentId,
            label: "T3 server",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.1.9",
            capabilities: { repositoryIdentity: true },
          });
        const resolveFor = (input: {
          readonly port: number;
          readonly serveEnabled?: boolean;
          readonly servePort?: number;
          readonly remoteResponse: "desktop-backend" | "another-server" | "unreachable";
        }) => {
          const resolved = resolveTailscaleAdvertisedEndpoints({
            port: input.port,
            ...(input.serveEnabled === undefined ? {} : { serveEnabled: input.serveEnabled }),
            ...(input.servePort === undefined ? {} : { servePort: input.servePort }),
            networkInterfaces: protonAndTailscaleInterfaces,
            statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":["100.74.126.34"]}}`,
          }).pipe(
            Effect.map((endpoints) =>
              endpoints.map((endpoint) => [endpoint.id, endpoint.httpBaseUrl, endpoint.status]),
            ),
          );
          if (input.serveEnabled === false) return resolved;
          return resolved.pipe(
            Effect.provideService(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                if (new URL(request.url).hostname === "127.0.0.1") {
                  return Effect.succeed(
                    HttpClientResponse.fromWeb(request, descriptorResponse("desktop-backend")),
                  );
                }
                if (input.remoteResponse === "unreachable") {
                  return Effect.fail(
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.TransportError({
                        request,
                        cause: new Error("ECONNREFUSED"),
                      }),
                    }),
                  );
                }
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, descriptorResponse(input.remoteResponse)),
                );
              }),
            ),
          );
        };

        // Same port + Serve matches this backend: omit HTTP Tailscale IP and do not leak Proton CGNAT.
        assert.deepEqual(
          yield* resolveFor({
            port: 3773,
            serveEnabled: true,
            servePort: 3773,
            remoteResponse: "desktop-backend",
          }),
          [
            [
              "tailscale-magicdns:https://desktop.example.ts.net:3773/",
              "https://desktop.example.ts.net:3773/",
              "available",
            ],
          ],
        );

        // Same port + another server holds Serve HTTPS: still omit HTTP Tailscale IP (HTTP gets 400).
        assert.deepEqual(
          yield* resolveFor({
            port: 3773,
            serveEnabled: true,
            servePort: 3773,
            remoteResponse: "another-server",
          }),
          [
            [
              "tailscale-magicdns:https://desktop.example.ts.net:3773/",
              "https://desktop.example.ts.net:3773/",
              "unavailable",
            ],
          ],
        );

        // Same port + Serve unreachable (no TLS listener): keep HTTP Tailscale IP so pairing stays usable.
        assert.deepEqual(
          yield* resolveFor({
            port: 3773,
            serveEnabled: true,
            servePort: 3773,
            remoteResponse: "unreachable",
          }),
          [
            ["tailscale-ip:http://100.74.126.34:3773", "http://100.74.126.34:3773/", "available"],
            [
              "tailscale-magicdns:https://desktop.example.ts.net:3773/",
              "https://desktop.example.ts.net:3773/",
              "unavailable",
            ],
          ],
        );

        // Default Serve port (omitted -> 443) matching backend port 443 omits HTTP Tailscale IP.
        assert.deepEqual(
          yield* resolveFor({ port: 443, serveEnabled: true, remoteResponse: "desktop-backend" }),
          [
            [
              "tailscale-magicdns:https://desktop.example.ts.net/",
              "https://desktop.example.ts.net/",
              "available",
            ],
          ],
        );

        // Different port (omitted default 443 vs 3773): keep both HTTP Tailscale IP and Tailscale HTTPS.
        assert.deepEqual(
          yield* resolveFor({ port: 3773, serveEnabled: true, remoteResponse: "desktop-backend" }),
          [
            ["tailscale-ip:http://100.74.126.34:3773", "http://100.74.126.34:3773/", "available"],
            [
              "tailscale-magicdns:https://desktop.example.ts.net/",
              "https://desktop.example.ts.net/",
              "available",
            ],
          ],
        );

        // Serve disabled on the backend port: keep HTTP Tailscale IP without probing.
        assert.deepEqual(
          yield* resolveFor({
            port: 3773,
            serveEnabled: false,
            servePort: 3773,
            remoteResponse: "desktop-backend",
          }),
          [
            ["tailscale-ip:http://100.74.126.34:3773", "http://100.74.126.34:3773/", "available"],
            [
              "tailscale-magicdns:https://desktop.example.ts.net:3773/",
              "https://desktop.example.ts.net:3773/",
              "unavailable",
            ],
          ],
        );
      }).pipe(Effect.provide(layerUnusedTailscaleExternalServices)),
  );
});
