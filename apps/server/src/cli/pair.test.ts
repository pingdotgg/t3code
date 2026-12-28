// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises Node HTTP and filesystem boundaries.
import * as NodeHttp from "node:http";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
} from "../cloud/serviceProtocol.ts";
import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as BootService from "../cloud/bootService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
  type PersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { resolveHostCliCommand } from "./invocation.ts";
import { ServePortOccupiedError } from "./pair.ts";
import { pairingAdvertisement } from "./pairDiscovery.ts";

import packageJson from "../../package.json" with { type: "json" };
import { buildPairingAppLink } from "@t3tools/shared/remote";

const layerCliRuntime = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const baseState = {
  version: 1,
  pid: 123,
  port: 3_773,
  origin: "http://127.0.0.1:3773",
  startedAt: "2026-06-20T00:00:00.000Z",
} as const satisfies PersistedServerRuntimeState;

const runCli = (args: ReadonlyArray<string>) => runCliWith(args, { version: "0.0.0" });

const provideCliTestLayers = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, Layer.mergeAll(layerCliRuntime, TestConsole.layer));

const captureStdout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  provideCliTestLayers(
    Effect.gen(function* () {
      yield* effect;
      return (
        (yield* TestConsole.logLines).findLast(
          (line): line is string => typeof line === "string",
        ) ?? ""
      );
    }),
  );

const testDescriptor = {
  environmentId: "pair-test-environment",
  label: "pair-test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.1",
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: { repositoryIdentity: true },
};

const withDescriptorServer = <A, E, R>(
  run: (origin: string) => Effect.Effect<A, E, R>,
  host = "127.0.0.1",
  descriptor: object = testDescriptor,
) =>
  Effect.acquireUseRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer((request, response) => {
        if (request.url === "/.well-known/t3/environment") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(descriptor));
          return;
        }
        response.writeHead(404);
        response.end();
      });
      server.listen(0, host, () => resume(Effect.succeed(server)));
    }),
    (server) => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        return Effect.die(new Error("Expected a TCP address"));
      }
      return run(`http://${host === "::1" ? "[::1]" : host}:${String(address.port)}`);
    },
    (server) => Effect.sync(() => server.close()),
  );

function tailscaleStatusSpawner(
  status: unknown,
  calls: Array<ReadonlyArray<string>>,
  serve: unknown = {},
) {
  return ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected command pipeline");
    const args = command.args;
    calls.push(args.map(String));
    const output = args[0] === "status" ? status : serve;
    if (args[0] !== "status" && !(args[0] === "serve" && args[1] === "status")) {
      return Effect.die("A readiness check must never change Serve");
    }
    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(JSON.stringify(output))),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  });
}

describe("t3 pair", () => {
  it("announces only the verified tailnet host, address and port without invitation data", () => {
    const host = "https://pc.tail.ts.net:8443/";
    const ip = "100.101.102.103";
    const records = pairingAdvertisement(host, ip);
    expect(records?.map((record) => record.type)).toEqual(["PTR", "SRV", "TXT", "A"]);
    expect(records?.[1]?.data).toMatchObject({
      port: 8443,
      target: "t3code-100-101-102-103.local",
    });
    expect(records?.[2]?.data).toEqual([Buffer.from("v=1"), Buffer.from("host=pc.tail.ts.net")]);
    expect(pairingAdvertisement(host + "pair#token=secret", ip)).toBeNull();
    expect(pairingAdvertisement(host, undefined)).toBeNull();
    expect(pairingAdvertisement(host, "192.168.1.12")).toBeNull();
    expect(pairingAdvertisement("https://pc.example.org", ip)).toBeNull();
    expect(pairingAdvertisement("http://pc.tail.ts.net", ip)).toBeNull();
  });

  it.effect("checks Tailscale readiness without publishing a route or creating credentials", () =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-check-"));
      const dir = NodePath.join(baseDir, "userdata");
      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3773,
      });
      yield* persistServerRuntimeState({ path: NodePath.join(dir, "server-runtime.json"), state });
      const args = ["pair", "--base-dir", baseDir, "--tailscale", "--tailscale-serve-port", "8443"];
      const calls: Array<ReadonlyArray<string>> = [];
      const urls: string[] = [];
      const connected = {
        BackendState: "Running",
        Self: { DNSName: "host.tail.ts.net.", CapMap: { https: null } },
      };
      const stopped = { ...connected, BackendState: "Stopped" };
      const run = (status: unknown, remote: Response, flags: string[]) =>
        runCli([...args, ...flags]).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            tailscaleStatusSpawner(status, calls),
          ),
          Effect.provideService(FetchHttpClient.Fetch, async (input) => {
            if (String(input).startsWith(state.origin)) return Response.json(testDescriptor);
            urls.push(String(input));
            return remote;
          }),
        );
      const check = (status: unknown, remote = new Response(null, { status: 503 })) =>
        captureStdout(run(status, remote, ["--check", "--json"])).pipe(
          Effect.map((out) => JSON.parse(out)),
        );
      expect(yield* check(stopped)).toMatchObject({
        ready: false,
        reason: "tailscale-off",
        tailscaleRunning: false,
      });
      expect(yield* check({ BackendState: "NeedsLogin", Self: null })).toMatchObject({
        ready: false,
        reason: "tailscale-off",
      });
      expect(yield* check({ ...connected, BackendState: "NeedsLogin" })).toMatchObject({
        ready: false,
        reason: "tailscale-off",
        tailscaleRunning: false,
      });
      expect(yield* check({ BackendState: "Running" })).toMatchObject({
        ready: false,
        reason: "magicdns-missing",
      });
      expect(yield* check({ ...connected, Self: { ...connected.Self, CapMap: {} } })).toMatchObject(
        { ready: false, reason: "https-disabled" },
      );
      const refused = yield* provideCliTestLayers(
        run(stopped, new Response(), []).pipe(Effect.flip),
      );
      assert.include(String(refused), "Tailscale is off");
      assert.deepEqual(urls, []);
      expect(
        yield* check(connected, Response.json({ ...testDescriptor, environmentId: "another" })),
      ).toMatchObject({ ready: false, reason: "other-environment" });
      expect(yield* check(connected, new Response("other app"))).toMatchObject({
        ready: false,
        reason: "port-in-use",
      });
      expect(yield* check(connected, Response.json(testDescriptor))).toMatchObject({
        ready: true,
        tailscaleRunning: true,
        willConfigureServe: false,
      });
      expect(yield* check(connected)).toEqual({
        ready: true,
        reason: "ready",
        tailscaleRunning: true,
        willConfigureServe: true,
        host: "https://host.tail.ts.net:8443",
        environmentId: testDescriptor.environmentId,
        next: expect.stringContaining("persistent Tailscale Serve"),
      });
      assert.deepEqual(
        [...new Set(urls)],
        ["https://host.tail.ts.net:8443/.well-known/t3/environment"],
      );
      assert.deepEqual(
        calls.filter(([subcommand]) => subcommand === "serve"),
        [["serve", "status", "--json"]],
      );
      assert.deepEqual(NodeFS.readdirSync(dir), ["server-runtime.json"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("opens, inspects and closes a same-account window without printing a code", () =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-own-"));
      yield* persistServerRuntimeState({
        path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3773,
        }),
      });
      const run = (...args: string[]) =>
        captureStdout(
          runCli(["pair", "--base-dir", baseDir, "--json", ...args]).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              tailscaleStatusSpawner(
                {
                  BackendState: "Running",
                  Self: { ID: "self", UserID: 42, DNSName: "host.tail.ts.net." },
                  User: { "42": { LoginName: "self@example.com" } },
                },
                [],
                {
                  Web: {
                    "host.tail.ts.net:443": {
                      Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
                    },
                  },
                },
              ),
            ),
            Effect.provideService(FetchHttpClient.Fetch, async () => Response.json(testDescriptor)),
          ),
        );
      expect(
        JSON.parse(yield* run("--tailscale", "--repair-for", testDescriptor.environmentId)),
      ).toEqual({
        host: "https://host.tail.ts.net",
        environmentId: testDescriptor.environmentId,
        verified: true,
      });
      expect(NodeFS.readdirSync(NodePath.join(baseDir, "userdata"))).toEqual([
        "server-runtime.json",
      ]);
      const out = yield* run("--tailscale", "--auto-pair", "3");
      expect(JSON.parse(out)).toEqual({
        host: "https://host.tail.ts.net",
        remaining: 3,
        expiresAt: expect.any(String),
        notes: [],
      });
      expect(JSON.parse(yield* run("--auto-pair-status"))).toMatchObject({ remaining: 3 });
      expect(JSON.parse(yield* run("--stop-auto-pair"))).toEqual({ remaining: 0 });
      expect(JSON.parse(yield* run("--auto-pair-status"))).toEqual({ remaining: 0 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([1, 3])(
    "preserves scope and limit for explicit JSON pairing (%i devices)",
    (devices) =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-json-"));
        yield* persistServerRuntimeState({
          path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
          state: yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: 3773,
          }),
        });
        const output = yield* captureStdout(
          runCli([
            "pair",
            "--base-dir",
            baseDir,
            "--tailscale",
            "--json",
            "--scope",
            "orchestration:read",
            ...(devices > 1 ? ["--devices", String(devices)] : []),
          ]).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              tailscaleStatusSpawner(
                { BackendState: "Running", Self: { DNSName: "host.tail.ts.net." } },
                [],
              ),
            ),
            Effect.provideService(FetchHttpClient.Fetch, async () => Response.json(testDescriptor)),
          ),
        );
        const result = JSON.parse(output) as { readonly pairingUrl: string };
        assert.match(result.pairingUrl, /^https:\/\/host\.tail\.ts\.net\/pair#token=[A-Z2-9]+$/u);
        expect(result).toEqual({
          pairingUrl: result.pairingUrl,
          appLink: buildPairingAppLink(result.pairingUrl),
          expiresAt: expect.any(String),
          ...(devices > 1 ? { devices, id: expect.any(String) } : {}),
          notes: [],
        });
        const listed = yield* captureStdout(
          runCli(["auth", "pairing", "list", "--base-dir", baseDir, "--json"]),
        );
        expect(JSON.parse(listed)).toMatchObject([
          { scopes: ["orchestration:read"], remainingUses: devices },
        ]);
        assert.notInclude(listed, result.pairingUrl);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "prints one bounded invitation after the service starts without enabling LAN or persisting a token in service.env",
    () =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-service-"));
        const plan = {
          baseDir,
          program: ["test-t3"],
          unitPath: "test.service",
          logPath: "test.log",
        };
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3773,
        });
        const service = BootService.BootService.of({
          status: Effect.succeed({ ...plan, supported: true, installed: false, current: false }),
          install: () =>
            persistServerRuntimeState({
              path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
              state,
            }).pipe(Effect.provide(NodeServices.layer), Effect.orDie, Effect.as(plan)),
          withStopped: (operation) => operation,
          restart: Effect.succeed("skipped"),
          uninstall: Effect.succeed(false),
        });
        const output = yield* captureStdout(
          runCli([
            "service",
            "install",
            "--base-dir",
            baseDir,
            "--tailscale",
            "--devices",
            "3",
          ]).pipe(
            Effect.provideService(BootService.BootService, service),
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              tailscaleStatusSpawner(
                { BackendState: "Running", Self: { DNSName: "test.tail.ts.net." } },
                [],
              ),
            ),
            Effect.provideService(FetchHttpClient.Fetch, async () => Response.json(testDescriptor)),
          ),
        );
        assert.include(output, "Pairing URL: https://test.tail.ts.net/pair#token=");
        assert.include(output, "Pairings allowed: 3");
        assert.equal(
          NodeFS.readFileSync(NodePath.join(baseDir, "service.env"), "utf8"),
          "T3CODE_LAN=false\n",
        );
        const listed = yield* captureStdout(
          runCli(["auth", "pairing", "list", "--base-dir", baseDir, "--json"]),
        );
        expect(JSON.parse(listed)).toMatchObject([
          { label: "t3 service install", remainingUses: 3 },
        ]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes an IPv6-only server through Tailscale Serve when pairing", () =>
    withDescriptorServer(
      (origin) =>
        Effect.gen(function* () {
          const fetch = yield* FetchHttpClient.Fetch;
          let serving = false;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command))
                return yield* Effect.die("Unexpected pipeline");
              if (command.args[0] === "serve" && command.args[1] === "--bg") {
                const target = String(command.args.at(-1));
                const descriptor = yield* Effect.promise(async () =>
                  (await fetch(new URL("/.well-known/t3/environment", target))).json(),
                );
                expect(descriptor).toEqual(testDescriptor);
                serving = true;
              }
              return ChildProcessSpawner.makeHandle({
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
                  new TextEncoder().encode('{"Self":{"DNSName":"pair-test.tail.ts.net."}}'),
                ),
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            }),
          );

          const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-ipv6-test-"));
          yield* persistServerRuntimeState({
            path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
            state: yield* makePersistedServerRuntimeState({
              config: { host: "::1", devUrl: undefined },
              port: Number(new URL(origin).port),
            }),
          });
          const output = yield* captureStdout(
            runCli(["pair", "--base-dir", baseDir, "--tailscale"]).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
                if (String(input).startsWith(origin)) return fetch(input, init);
                assert.equal(
                  String(input),
                  "https://pair-test.tail.ts.net/.well-known/t3/environment",
                );
                return serving
                  ? Response.json(testDescriptor)
                  : new Response(null, { status: 503 });
              }),
            ),
          );

          expect(serving).toBe(true);
          assert.include(output, "Pairing URL: https://pair-test.tail.ts.net/pair#token=");
        }),
      "::1",
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // The MagicDNS probe fails whenever the host cannot reach its own *.ts.net name,
  // so it cannot be what decides that the port is free.
  it.effect(
    "leaves another app's Serve route alone when the host cannot reach its MagicDNS URL",
    () =>
      withDescriptorServer((origin) =>
        // Another live app on loopback; a dead port's route may be taken back.
        withDescriptorServer((otherAppOrigin) =>
          Effect.gen(function* () {
            const fetch = yield* FetchHttpClient.Fetch;
            const tailscaleCalls: Array<ReadonlyArray<string>> = [];
            const spawner = ChildProcessSpawner.make((command) => {
              const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
              tailscaleCalls.push(args);
              const stdout =
                args[0] === "status"
                  ? '{"BackendState":"Running","Self":{"DNSName":"host-a.tail.ts.net.","TailscaleIPs":["100.64.0.1"],"CapMap":{"https":null}}}'
                  : args[0] === "serve" && args[1] === "status"
                    ? JSON.stringify({
                        TCP: { "443": { HTTPS: true } },
                        Web: {
                          "host-a.tail.ts.net:443": {
                            Handlers: { "/": { Proxy: otherAppOrigin } },
                          },
                        },
                      })
                    : "";
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  // A recorded takeover fails fast instead of waiting out the HTTPS retries.
                  exitCode: Effect.succeed(
                    ChildProcessSpawner.ExitCode(
                      args[0] === "serve" && args[1] !== "status" ? 1 : 0,
                    ),
                  ),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(
                      args[0] === "serve" && args[1] !== "status" ? 1 : 0,
                    ),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.make(new TextEncoder().encode(stdout)),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            });

            const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-ts-held-"));
            yield* persistServerRuntimeState({
              path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
              state: yield* makePersistedServerRuntimeState({
                config: { host: "127.0.0.1", devUrl: undefined },
                port: Number(new URL(origin).port),
              }),
            });

            const exit = yield* runCli(["pair", "--base-dir", baseDir, "--tailscale"]).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.Platform, "linux"),
              Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
                if (String(input).startsWith(origin)) return fetch(input, init);
                throw new TypeError("getaddrinfo ENOTFOUND host-a.tail.ts.net");
              }),
              Effect.exit,
            );

            assert.deepEqual(
              tailscaleCalls.filter((args) => args[0] === "serve" && args[1] !== "status"),
              [],
            );
            assert.isTrue(Exit.isFailure(exit));
            if (Exit.isFailure(exit)) {
              assert.instanceOf(Cause.squash(exit.cause), ServePortOccupiedError);
            }
          }),
        ),
      ).pipe(Effect.provide(layerCliRuntime)),
  );

  // Tailscale itself answers 404 for a path without a handler, so a 404 does not mean the root is held.
  // A listener the Serve config does not show must keep the port, and so must an app on Funnel, which
  // `tailscale serve` would take off the internet.
  it.effect("publishes at the Serve root when another app only holds a sub-path", () =>
    withDescriptorServer((origin) =>
      Effect.gen(function* () {
        const fetch = yield* FetchHttpClient.Fetch;
        const published: Array<ReadonlyArray<string>> = [];
        const subPath = {
          TCP: { "443": { HTTPS: true } },
          Web: {
            "host-a.tail.ts.net:443": {
              Handlers: { "/app": { Proxy: "http://127.0.0.1:9000" } },
            },
          },
        };
        const subPathConfig = JSON.stringify(subPath);
        const funnelConfig = JSON.stringify({
          ...subPath,
          AllowFunnel: { "host-a.tail.ts.net:443": true },
        });
        let serveConfig = subPathConfig;
        let notFoundBody = "404 page not found\n";
        const spawner = ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          if (args[0] === "serve" && args[1] === "--bg") published.push(args);
          const stdout =
            args[0] === "status"
              ? '{"BackendState":"Running","Self":{"DNSName":"host-a.tail.ts.net.","TailscaleIPs":["100.64.0.1"],"CapMap":{"https":null}}}'
              : args[0] === "serve" && args[1] === "status"
                ? serveConfig
                : "";
          return Effect.succeed(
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
              stdout: Stream.make(new TextEncoder().encode(stdout)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-ts-subpath-"));
        yield* persistServerRuntimeState({
          path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
          state: yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: Number(new URL(origin).port),
          }),
        });

        const pair = runCli(["pair", "--base-dir", baseDir, "--tailscale"]).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
            if (String(input).startsWith(origin)) return fetch(input, init);
            return published.length > 0
              ? Response.json(testDescriptor)
              : new Response(notFoundBody, { status: 404 });
          }),
        );

        for (const held of [
          { config: "{}", body: "404 page not found\n" },
          { config: subPathConfig, body: "<center>nginx</center>" },
          { config: funnelConfig, body: "404 page not found\n" },
        ]) {
          serveConfig = held.config;
          notFoundBody = held.body;
          assert.instanceOf(yield* Effect.flip(pair), ServePortOccupiedError);
          assert.deepEqual(published, []);
        }

        serveConfig = subPathConfig;
        notFoundBody = "404 page not found\n";
        const mismatch = yield* provideCliTestLayers(
          runCli(["pair", "--base-dir", baseDir, "--tailscale", "--repair-for", "wrong"]).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FetchHttpClient.Fetch, async (input) =>
              String(input).startsWith(origin)
                ? Response.json(testDescriptor)
                : new Response(notFoundBody, { status: 404 }),
            ),
            Effect.flip,
          ),
        );
        assert.include(String(mismatch), "does not match");
        assert.deepEqual(published, []);
        const output = yield* captureStdout(pair);

        assert.deepEqual(published, [["serve", "--bg", "--https=443", origin]]);
        assert.include(output, "Pairing URL: https://host-a.tail.ts.net/pair#token=");
      }),
    ).pipe(Effect.provide(layerCliRuntime)),
  );

  it.effect("mints a token and prints a QR pairing URL for a live server", () =>
    withDescriptorServer((origin) =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-test-"));
        const port = Number(new URL(origin).port);
        const statePath = NodePath.join(baseDir, "userdata", "server-runtime.json");
        yield* persistServerRuntimeState({
          path: statePath,
          state: yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port,
          }),
        });

        const output = yield* captureStdout(runCli(["pair", "--base-dir", baseDir]));

        assert.include(output, `Pairing with pair-test (${origin})`);
        assert.include(output, `Pairing URL: ${origin}/pair#token=`);
        assert.isTrue(output.includes("█") || output.includes("▀") || output.includes("▄"));
        const { command: upCommand } = yield* resolveHostCliCommand("up", ["--base-dir", baseDir]);
        assert.include(
          output,
          `only reachable from this machine. To reach it from your other devices, run \`${upCommand}\``,
        );

        const token = /#token=([A-Z2-9]+)/.exec(output)?.[1];
        assert.isString(token);
        assert.include(output, `App link: ${buildPairingAppLink(`${origin}/pair#token=${token}`)}`);

        const listed = yield* captureStdout(
          runCli(["auth", "pairing", "list", "--base-dir", baseDir, "--json"]),
        );
        const credentials = JSON.parse(listed) as ReadonlyArray<{
          readonly label?: string;
          readonly scopes: ReadonlyArray<string>;
        }>;
        assert.equal(credentials.length, 1);
        assert.equal(credentials[0]?.label, "t3 pair");
        assert.deepEqual(credentials[0]?.scopes, AuthStandardClientScopes);
      }),
    ).pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Effect.provideService(HostProcess.Environment, {
        ...process.env,
        [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          childVersion: packageJson.version,
        }),
      }),
      Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, {
        connected: false,
        send: () => false,
        on: () => undefined,
        off: () => undefined,
      }),
    ),
  );

  it.effect("refuses --tailscale before turning on Serve when the policy keeps clients local", () =>
    withDescriptorServer((origin) =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-policy-test-"));
        const policyPath = NodePath.join(baseDir, "policy.json");
        NodeFS.writeFileSync(
          policyPath,
          JSON.stringify({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { clients: ["desktop", "local-browser"] },
          }),
        );
        yield* persistServerRuntimeState({
          path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
          state: yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: Number(new URL(origin).port),
          }),
        });

        const error = yield* provideCliTestLayers(
          runCli(["pair", "--base-dir", baseDir, "--tailscale"]).pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("tailscale must not run")),
            ),
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
              ),
            ),
            Effect.flip,
          ),
        );

        assert.include(
          String(error),
          "Example Corp's policy does not allow remote clients, so Tailscale Serve cannot be turned on.",
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores runtime state whose recorded pid is no longer alive", () =>
    withDescriptorServer((origin) =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 pair pid test-"));
        const statePath = NodePath.join(baseDir, "userdata", "server-runtime.json");
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: Number(new URL(origin).port),
        });
        yield* persistServerRuntimeState({
          path: statePath,
          state: { ...state, pid: 4_194_305 },
        });

        const error = yield* provideCliTestLayers(
          runCli(["pair", "--base-dir", baseDir]).pipe(Effect.flip),
        );

        const rendered = String(
          typeof error === "object" && error !== null && "cause" in error ? error.cause : error,
        );
        assert.include(rendered, "No running T3 Code server found.");
        for (const subcommand of ["serve", "connect"]) {
          const { command } = yield* resolveHostCliCommand(subcommand, ["--base-dir", baseDir]);
          assert.include(rendered, `\`${command}\``);
        }
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // regression: #10516 minting opens the target database with this checkout's
  // migrations, so a worktree must never fall back to the live install.
  it.effect("does not fall back to the shared home from a linked worktree", () =>
    withDescriptorServer((origin) =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-worktree-test-"));
        const worktree = NodePath.join(root, "worktree");
        NodeFS.mkdirSync(worktree);
        NodeFS.writeFileSync(
          NodePath.join(worktree, ".git"),
          `gitdir: ${NodePath.join(root, "repo", ".git", "worktrees", "worktree")}\n`,
        );
        const sharedHome = NodePath.join(root, "shared");
        yield* persistServerRuntimeState({
          path: NodePath.join(sharedHome, "userdata", "server-runtime.json"),
          state: yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: Number(new URL(origin).port),
          }),
        });

        const error = yield* provideCliTestLayers(
          runCli(["pair"]).pipe(
            Effect.provideService(HostProcess.WorkingDirectory, worktree),
            Effect.provide(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_HOME: sharedHome } })),
            ),
            Effect.flip,
          ),
        );

        assert.include(String(error), "No running T3 Code server found.");
        assert.notInclude(String(error), sharedHome);
        assert.deepEqual(NodeFS.readdirSync(NodePath.join(sharedHome, "userdata")), [
          "server-runtime.json",
        ]);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // regression: #15492 an older CLI minted into a V1 database the protocol 2
  // server never reads, so pairing must refuse before opening the database.
  it.effect("rejects a server on another protocol before opening its database", () =>
    withDescriptorServer(
      (origin) =>
        Effect.gen(function* () {
          const baseDir = NodeFS.mkdtempSync(
            NodePath.join(NodeOS.tmpdir(), "t3-pair-protocol-test-"),
          );
          yield* persistServerRuntimeState({
            path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
            state: yield* makePersistedServerRuntimeState({
              config: { host: "127.0.0.1", devUrl: undefined },
              port: Number(new URL(origin).port),
            }),
          });

          const exit = yield* provideCliTestLayers(
            runCli(["pair", "--base-dir", baseDir]).pipe(Effect.exit),
          );

          assert.deepEqual(NodeFS.readdirSync(NodePath.join(baseDir, "userdata")), [
            "server-runtime.json",
          ]);
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            assert.include(
              String(Cause.squash(exit.cause)),
              `t3@0.0.45 pair --base-dir ${baseDir}`,
            );
          }
        }),
      "127.0.0.1",
      { ...testDescriptor, serverVersion: "0.0.45", orchestrationProtocolVersion: 1 },
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Without the capability `tailscale serve` blocks on an enablement URL, so
  // pairing must stop at status instead of spawning it.
  it.effect("explains a tailnet without HTTPS serve instead of running tailscale serve", () =>
    withDescriptorServer((origin) =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-ts-test-"));
        yield* persistServerRuntimeState({
          path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
          state: yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: Number(new URL(origin).port),
          }),
        });
        const tailscaleCalls: Array<ReadonlyArray<string>> = [];
        const spawner = tailscaleStatusSpawner(
          { Self: { DNSName: "pair-test.invalid.", CapMap: { funnel: null } } },
          tailscaleCalls,
        );

        const error = yield* provideCliTestLayers(
          runCli(["pair", "--base-dir", baseDir, "--tailscale"]).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.flip,
          ),
        );

        assert.include(String(error), "Tailscale Serve is not enabled on your tailnet.");
        assert.include(String(error), "https://login.tailscale.com/admin/dns");
        assert.deepEqual(tailscaleCalls, [["status", "--json"]]);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("says to start Tailscale when it is stopped", () =>
    withDescriptorServer((origin) =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pair-ts-stopped-"));
        yield* persistServerRuntimeState({
          path: NodePath.join(baseDir, "userdata", "server-runtime.json"),
          state: yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", devUrl: undefined },
            port: Number(new URL(origin).port),
          }),
        });
        const spawner = ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          const changesServe = args[0] === "serve" && args[1] !== "status";
          const exitCode = ChildProcessSpawner.ExitCode(changesServe ? 1 : 0);
          // `tailscale down` keeps Self from the last netmap.
          const stdout =
            args[0] === "status"
              ? '{"BackendState":"Stopped","Self":{"DNSName":"pair-test.invalid.","CapMap":{"https":null}}}'
              : changesServe
                ? ""
                : "{}";
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(exitCode),
              exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(new TextEncoder().encode(stdout)),
              stderr: changesServe
                ? Stream.make(new TextEncoder().encode("Tailscale is stopped.\n"))
                : Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });

        const error = yield* provideCliTestLayers(
          runCli(["pair", "--base-dir", baseDir, "--tailscale"]).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.flip,
          ),
        );

        assert.match(String(error), /stopped|not running/i);
        assert.include(String(error), "tailscale up");
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("auth session revoke", () => {
  // Nothing listens on the recorded port; `server` stubs what fetch meets there instead.
  it.effect.each([
    {
      label: "goes through a running server, which closes open connections",
      recorded: true,
      lockHeld: false,
      server: "answers",
      outcome: "revoked by server",
    },
    {
      label: "writes the database when no server runs",
      recorded: false,
      lockHeld: false,
      server: "none",
      outcome: "revoked locally",
    },
    {
      label: "writes the database when the recorded server has stopped",
      recorded: true,
      lockHeld: false,
      server: "none",
      outcome: "revoked locally",
    },
    {
      label: "changes nothing when a running server refuses the connection",
      recorded: true,
      lockHeld: true,
      server: "none",
      outcome: "RunningServerUnreachableError",
    },
    {
      label: "does not repeat a change locally when the server stops replying mid-request",
      recorded: true,
      lockHeld: false,
      server: "hangs",
      outcome: "RunningServerNoReplyError",
    },
    {
      label: "does not repeat a change locally when the server answers with an error",
      recorded: true,
      lockHeld: false,
      server: "fails",
      outcome: "HttpClientError",
    },
  ] as const)("$label", ({ recorded, lockHeld, server, outcome }) =>
    provideCliTestLayers(
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-revoke-test-"));
        const statePath = NodePath.join(baseDir, "userdata", "server-runtime.json");
        const issued = JSON.parse(
          yield* captureStdout(
            runCli(["auth", "session", "issue", "--base-dir", baseDir, "--json"]),
          ),
        ) as { readonly sessionId: string };
        if (recorded) {
          // A port just released has no listener, so connecting to it is refused.
          const port = yield* (yield* NetService.NetService).reserveLoopbackPort("127.0.0.1");
          yield* persistServerRuntimeState({
            path: statePath,
            // An owner id skips the legacy liveness probe, so only the lock decides.
            state: {
              ...baseState,
              pid: process.pid,
              ownerId: "test-owner",
              port,
              origin: `http://127.0.0.1:${port}`,
            },
          });
        }
        if (lockHeld) {
          yield* ServerOwnership.acquireServerOwnership(statePath).pipe(
            Effect.provide(ProcessRunner.layer),
          );
        }

        const requests: Array<{ readonly path: string; readonly body: unknown }> = [];
        const requestStarted = Promise.withResolvers<void>();
        const fetch: typeof globalThis.fetch | undefined =
          server === "answers" || server === "fails"
            ? async (input, init) => {
                requests.push({
                  path: new URL(String(input)).pathname,
                  body: JSON.parse(String(init?.body)),
                });
                return server === "answers"
                  ? Response.json({ revoked: true })
                  : new Response(null, { status: 502 });
              }
            : server === "hangs"
              ? (_input, init) => {
                  requestStarted.resolve();
                  return new Promise((_resolve, reject) =>
                    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
                  );
                }
              : undefined;
        const revoke = runCli([
          "auth",
          "session",
          "revoke",
          "--base-dir",
          baseDir,
          issued.sessionId,
        ]);
        const running = yield* (
          fetch === undefined
            ? revoke
            : revoke.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
        ).pipe(Effect.exit, Effect.forkChild);
        if (server === "hangs") {
          yield* Effect.promise(() => requestStarted.promise);
          yield* TestClock.adjust("30 seconds");
        }
        const exit = yield* Fiber.join(running);
        const listed = JSON.parse(
          yield* captureStdout(
            runCli(["auth", "session", "list", "--base-dir", baseDir, "--json"]),
          ),
        ) as ReadonlyArray<{ readonly sessionId: string }>;

        assert.deepEqual(
          requests,
          server === "answers" || server === "fails"
            ? [{ path: "/api/auth/clients/revoke", body: { sessionId: issued.sessionId } }]
            : [],
        );
        if (outcome === "revoked by server" || outcome === "revoked locally") {
          assert.isTrue(Exit.isSuccess(exit));
        } else {
          assert.include(Cause.pretty(Exit.isFailure(exit) ? exit.cause : Cause.empty), outcome);
        }
        // The stub server revokes nothing, and the CLI's own session is gone either way.
        assert.deepEqual(
          listed.map((session) => session.sessionId),
          outcome === "revoked locally" ? [] : [issued.sessionId],
        );
      }).pipe(Effect.scoped),
    ),
  );
});

describe("auth scope options", () => {
  it.effect.each([
    { group: "pairing", action: "create" },
    { group: "session", action: "issue" },
  ] as const)(
    "issues and persists only the selected scopes for auth $group $action",
    ({ group, action }) =>
      Effect.gen(function* () {
        const baseDir = NodeFS.mkdtempSync(
          NodePath.join(NodeOS.tmpdir(), "t3-cli-auth-scopes-test-"),
        );
        const output = yield* captureStdout(
          runCli([
            "auth",
            group,
            action,
            "--base-dir",
            baseDir,
            "--json",
            "--scope",
            "orchestration:read",
            "--scope",
            "access:read",
            "--scope",
            "orchestration:read",
          ]),
        );
        const issued = JSON.parse(output) as { readonly scopes: ReadonlyArray<string> };
        const listOutput = yield* captureStdout(
          runCli(["auth", group, "list", "--base-dir", baseDir, "--json"]),
        );
        const listed = JSON.parse(listOutput) as ReadonlyArray<{
          readonly scopes: ReadonlyArray<string>;
        }>;

        assert.deepEqual(issued.scopes, ["orchestration:read", "access:read"]);
        assert.lengthOf(listed, 1);
        assert.deepEqual(listed[0]?.scopes, issued.scopes);
      }),
  );
});

describe("auth pairing create --base-url", () => {
  it.effect.each(["http://192.168.1.5:3773"])("prints a pair URL for %s", (baseUrl) =>
    Effect.gen(function* () {
      const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cli-base-url-test-"));
      const output = yield* captureStdout(
        runCli([
          "auth",
          "pairing",
          "create",
          "--base-dir",
          baseDir,
          "--base-url",
          baseUrl,
          "--json",
        ]),
      );
      const issued = JSON.parse(output) as {
        readonly credential: string;
        readonly pairUrl: string;
      };

      assert.equal(issued.pairUrl, `${new URL(baseUrl).origin}/pair#token=${issued.credential}`);
    }),
  );
});
