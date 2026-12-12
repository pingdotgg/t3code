import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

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
    "offers Tailscale HTTPS when this machine cannot reach its own Serve URL but Serve proxies to the backend",
    () =>
      Effect.gen(function* () {
        // tailscaled on macOS closes a connection from its own machine to its Serve listener.
        const serveUnreachableFromSelf = HttpClient.make((request) =>
          new URL(request.url).hostname === "127.0.0.1"
            ? Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    environmentId: "desktop-backend",
                    label: "T3 server",
                    platform: { os: "darwin", arch: "arm64" },
                    serverVersion: "0.1.9",
                    capabilities: { repositoryIdentity: true },
                  }),
                ),
              )
            : Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request }),
                }),
              ),
        );
        const serveStatus = (proxy: string) =>
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.make(
                  new TextEncoder().encode(
                    JSON.stringify({
                      Web: {
                        "desktop.example.ts.net:443": { Handlers: { "/": { Proxy: proxy } } },
                      },
                    }),
                  ),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            ),
          );
        const magicDnsStatus = (proxy: string) =>
          resolveTailscaleAdvertisedEndpoints({
            port: 3773,
            serveEnabled: true,
            networkInterfaces: {},
            statusJson: `{"Self":{"DNSName":"desktop.example.ts.net.","TailscaleIPs":[]}}`,
          }).pipe(
            Effect.map((endpoints) => endpoints.map((endpoint) => endpoint.status)),
            Effect.provideService(HttpClient.HttpClient, serveUnreachableFromSelf),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, serveStatus(proxy)),
          );

        assert.deepEqual(yield* magicDnsStatus("http://127.0.0.1:3773"), ["available"]);
        // The route serves another app, so the URL is not this backend's.
        assert.deepEqual(yield* magicDnsStatus("http://127.0.0.1:5173"), ["unavailable"]);
      }),
  );
});
