// @effect-diagnostics nodeBuiltinImport:off -- The cross-process lock needs a real, isolated directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";

import {
  ensureTailscaleServe,
  makeTailscaleServeOwner,
  manageTailscaleServe,
  parseTailscaleServeRootHolders,
  parseTailscaleServeRoutesTo,
  parseTailscalePeers,
  parseTailscaleStatus,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
  readTailscaleServeStatus,
  TailscaleCommandExitError,
} from "./tailscale.ts";

const encoder = new TextEncoder();

function assertCarriesNoSecret(error: object, secret: string): void {
  const seen = new WeakSet<object>();

  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      assert.notInclude(value, secret, `${path} leaked stderr`);
      return;
    }
    if (typeof value !== "object" || value === null || seen.has(value)) {
      return;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, `${path}[${String(index)}]`));
      return;
    }
    // `message` and `cause` are getters on Error subclasses, so they are not
    // own enumerable properties and Object.entries alone would skip them.
    walk((value as { message?: unknown }).message, `${path}.message`);
    walk((value as { cause?: unknown }).cause, `${path}.cause`);
    for (const [key, nested] of Object.entries(value)) {
      walk(nested, `${path}.${key}`);
    }
  };

  walk(error, "error");
}
const tailscaleStatusJson = `{"Self":{"DNSName":"desktop.tail.ts.net.","TailscaleIPs":["100.100.100.100","fd7a:115c:a1e0::1","192.168.1.20"]}}`;

function mockHandle(result: { stdout?: string; stderr?: string; code?: number }) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(result.code ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The executable name depends on the host platform (`tailscale.exe` on
// Windows), so pin it: these tests assert the posix spelling.
function layerSpawner(spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) {
  return Layer.merge(
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(HostProcess.Platform, "linux"),
  );
}

function layerMockSpawner(
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => { stdout?: string; stderr?: string; code?: number },
) {
  return layerSpawner(
    ChildProcessSpawner.make((command) => {
      const childProcess = command as unknown as {
        readonly command: string;
        readonly args: ReadonlyArray<string>;
      };
      return Effect.succeed(mockHandle(handler(childProcess.command, childProcess.args)));
    }),
  );
}

describe("tailscale", () => {
  it.effect("does not treat another T3 server behind the Serve URL as this server", () =>
    Effect.gen(function* () {
      const answer = (environmentId: string) =>
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                environmentId,
                label: "T3 server",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.1.9",
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                capabilities: { repositoryIdentity: true },
              }),
            ),
          ),
        );
      const probe = (served: string) =>
        probeTailscaleHttpsEndpoint({
          baseUrl: "https://desktop.example.ts.net",
          environmentId: "this-environment",
        }).pipe(Effect.provideService(HttpClient.HttpClient, answer(served)));

      assert.isTrue(yield* probe("this-environment"));
      assert.isFalse(yield* probe("another-environment"));
    }),
  );

  it("finds the Serve routes that forward to the bound address, and only those", () => {
    const status = JSON.stringify({
      TCP: {
        "443": { HTTPS: true },
        "7000": { TCPForward: "127.0.0.1:3773" },
        "7001": { TCPForward: "127.0.0.2:3773" },
        "80": { TCPForward: "unix:/run/app.sock" },
      },
      Web: {
        "box.tailnet.ts.net:443": {
          Handlers: {
            "/t3": { Proxy: "http://127.0.0.1:3773" },
            "/dashboard": { Proxy: "http://127.0.0.1:9000" },
          },
        },
        "box.tailnet.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:5173" } } },
        "box.tailnet.ts.net:10000": {
          Handlers: {
            // Another service on another loopback address, and one on the other family.
            "/a": { Proxy: "http://127.0.0.2:3773" },
            "/b": { Proxy: "http://[::1]:3773" },
            "/c": { Proxy: "http://192.168.1.5:3773" },
            "/d": { Proxy: "http://0.0.0.0:3773" },
            "/e": { Proxy: "http://[::ffff:127.0.0.1]:3773" },
            "/f": { Proxy: "http://localhost:3773" },
            // Shorthand Tailscale expands when it proxies.
            "/g": { Proxy: "3773" },
            "/h": { Proxy: "localhost:3773" },
            "/i": { Proxy: "http://[::]:3773" },
            // A name can resolve to any address, the bound one included.
            "/j": { Proxy: "http://ip6-localhost:3773" },
            // Go resolves these as names; a WHATWG URL rejects the first and rewrites the second.
            "/k": { Proxy: "http://box.1:3773" },
            "/l": { Proxy: "http://127.1:3773" },
            "/m": { Proxy: "unix:/run/app.sock" },
            // Credentials before the host, and IPv6 written out in full, still dial here.
            "/n": { Proxy: "http://user:pass@127.0.0.1:3773" },
            "/o": { Proxy: "http://[0:0:0:0:0:ffff:7f00:1]:3773" },
            "/p": { Proxy: "http://127.0.0.1:03773" },
          },
        },
      },
      Services: {
        "svc:t3": {
          Web: {
            "t3.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } },
          },
        },
      },
      Foreground: {
        session1: { TCP: { "9000": { TCPForward: "localhost:3773" } } },
      },
    });
    assert.deepEqual(parseTailscaleServeRoutesTo(status, { host: "127.0.0.1", port: 3773 }), [
      { servePort: 7000 },
      { servePort: 443, mount: "/t3", host: "box.tailnet.ts.net" },
      // `localhost` and `[::]` can dial either loopback, so they might be another service's.
      ...(
        [
          ["/d", undefined],
          ["/e", undefined],
          ["/f", "localhost"],
          ["/g", undefined],
          ["/h", "localhost"],
          ["/i", "[::]"],
          ["/j", "ip6-localhost"],
          ["/k", "box.1"],
          ["/l", "127.1"],
          ["/n", undefined],
          ["/o", undefined],
          ["/p", undefined],
        ] as const
      ).map(([mount, ambiguous]) => ({
        servePort: 10000,
        mount,
        host: "box.tailnet.ts.net",
        ...(ambiguous === undefined ? {} : { ambiguous }),
      })),
      { servePort: 443, mount: "/", host: "t3.tailnet.ts.net", owner: "svc:t3" },
      { servePort: 9000, ambiguous: "localhost", owner: "foreground" },
    ]);
    assert.deepEqual(
      parseTailscaleServeRoutesTo(
        JSON.stringify({
          Web: { "box:443": { Handlers: { "/": { Proxy: "http://127.0.0.1" } } } },
        }),
        { host: "127.0.0.1", port: 80 },
      ),
      [{ servePort: 443, mount: "/", host: "box" }],
    );
    assert.deepEqual(parseTailscaleServeRoutesTo("{}", { host: "127.0.0.1", port: 3773 }), []);
    assert.deepEqual(parseTailscaleServeRoutesTo("null", { host: "127.0.0.1", port: 3773 }), []);
    assert.isUndefined(parseTailscaleServeRoutesTo("not json", { host: "127.0.0.1", port: 3773 }));
  });

  it("finds what holds a Serve port's root", () => {
    const target = { host: "127.0.0.1", port: 3773 };
    const status = JSON.stringify({
      TCP: { "8443": { TCPForward: "127.0.0.1:22" } },
      Web: {
        "box.tailnet.ts.net:443": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
        },
        "old.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://[::1]:4000" } } },
        "box.tailnet.ts.net:10000": { Handlers: { "/": { Proxy: "http://127.0.0.1:4001" } } },
        "box.tailnet.ts.net:10001": { Handlers: { "/": { Proxy: "http://10.0.0.5:4002" } } },
        "box.tailnet.ts.net:10002": { Handlers: { "/": { Text: "hi" } } },
      },
      Services: {
        "svc:t3": {
          Web: { "t3.tailnet.ts.net:10000": { Handlers: { "/": { Proxy: "4003" } } } },
        },
      },
    });
    assert.deepEqual(parseTailscaleServeRootHolders(status, 443, target), [
      { ours: true },
      { ours: false, loopback: { host: "::1", port: 4000 } },
    ]);
    const current = "box.tailnet.ts.net";
    const shared = JSON.stringify({
      Web: {
        [current + ":443"]: { Handlers: { "/": { Proxy: "3773" }, "/oauth/": { Proxy: "9000" } } },
        [current + ":8443"]: { Handlers: { "/": { Proxy: "other-host:3773" } } },
        "old.tailnet.ts.net:8443": { Handlers: { "/": { Proxy: "3773" } } },
      },
    });
    assert.deepEqual(parseTailscaleServeRootHolders(shared, 443, target, current), [
      { ours: false },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(shared, 8443, target, current), [
      { ours: false },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10000, target), [
      { ours: false, loopback: { host: "127.0.0.1", port: 4001 } },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10001, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10002, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 8443, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders("null", 443, target), []);
    assert.isUndefined(parseTailscaleServeRootHolders("not json", 443, target));
  });

  it.effect("discovers only the user's online machines in the same MagicDNS suffix", () =>
    Effect.gen(function* () {
      const network = yield* parseTailscalePeers(`{
        "BackendState":"Running","Self":{"ID":"a","DNSName":"a.home.ts.net.","UserID":1},
        "Peer":{
          "ok":{"ID":"b","DNSName":"B.home.ts.net.","UserID":1,"Online":true},
          "self":{"ID":"a","DNSName":"old.home.ts.net.","UserID":1,"Online":true},
          "other":{"ID":"c","DNSName":"c.home.ts.net.","UserID":2,"Online":true},
          "tag":{"ID":"d","DNSName":"d.home.ts.net.","UserID":1,"Online":true,"Tags":["tag:server"]},
          "shared":{"ID":"e","DNSName":"e.elsewhere.ts.net.","UserID":1,"Online":true},
          "bad":{"ID":"f","DNSName":"localhost/#.home.ts.net.","UserID":1,"Online":true},
          "down":{"ID":"g","DNSName":"g.home.ts.net.","UserID":1,"Online":false}
        }
      }`);
      assert.deepEqual(network?.peers, [{ nodeId: "b", host: "b.home.ts.net" }]);
    }),
  );

  it.effect("parses status facts", () =>
    Effect.gen(function* () {
      const status = yield* parseTailscaleStatus(tailscaleStatusJson);
      assert.deepEqual(status, {
        running: null,
        needsLogin: false,
        magicDnsName: "desktop.tail.ts.net",
        tailnetIpv4Addresses: ["100.100.100.100"],
        httpsServeEnabled: null,
      });
    }),
  );

  it.effect("reads the HTTPS serve capability from the status capability map", () =>
    Effect.gen(function* () {
      const enabled = yield* parseTailscaleStatus(
        `{"Self":{"CapMap":{"https":null,"funnel":null}}}`,
      );
      assert.equal(enabled.httpsServeEnabled, true);

      const disabled = yield* parseTailscaleStatus(`{"Self":{"CapMap":{"funnel":null}}}`);
      assert.equal(disabled.httpsServeEnabled, false);
    }),
  );

  it.effect(
    "uses the macOS app when Serve needs it, without opening it for passive discovery",
    () =>
      Effect.gen(function* () {
        const commands: string[] = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
          commands.push(command.command);
          return command.command === "tailscale"
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                }),
              )
            : Effect.succeed(mockHandle({ stdout: tailscaleStatusJson }));
        });
        const run = Effect.gen(function* () {
          yield* Effect.flip(readTailscaleStatus);
          assert.deepEqual(commands, ["tailscale"]);
          const node = yield* readTailscaleServeStatus;
          assert.equal(node.magicDnsName, "desktop.tail.ts.net");
          assert.equal(commands.at(-1), "/Applications/Tailscale.app/Contents/MacOS/Tailscale");
        });
        yield* run.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
      }),
  );

  it.effect("keeps nonzero exit diagnostics structured", () => {
    const layer = layerMockSpawner(() => ({
      code: 7,
      stderr: "not logged in tskey-auth-secret-token-value",
    }));

    return Effect.gen(function* () {
      const error = yield* readTailscaleStatus.pipe(Effect.flip, Effect.provide(layer));

      assert.instanceOf(error, TailscaleCommandExitError);
      assert.equal(error.executable, "tailscale");
      assert.equal(error.subcommand, "status");
      assert.equal(error.argumentCount, 2);
      assert.equal(error.exitCode, 7);
      assert.equal(error.stdoutLength, 0);
      assert.equal(error.stderrLength, 43);
      assert.notProperty(error, "command");
      assert.notProperty(error, "stderr");
      assert.notInclude(error.message, "tskey-auth-secret-token-value");
      assert.equal(error.message, "tailscale status exited with code 7.");
      assert.equal(error.stderrDiagnostic, "not-logged-in");
      assertCarriesNoSecret(error, "tskey-auth-secret-token-value");
    });
  });

  // regression: #35510 - without the https capability `tailscale serve` prints an
  // enablement notice, writes no Serve config, and still exits 0.
  it.effect("fails serve when the tailnet has not enabled HTTPS", () => {
    const layer = layerMockSpawner((_command, args) => {
      if (args[0] === "status") {
        return {
          stdout:
            '{"BackendState":"Running","Self":{"DNSName":"desktop.tail.ts.net.","CapMap":{}}}',
        };
      }
      if (args[1] === "status") return { stdout: "{}\n" };
      return { stdout: "\nYou don't have permission to enable this feature.\n" };
    });

    return Effect.gen(function* () {
      const exit = yield* ensureTailscaleServe({ localPort: 3773 }).pipe(
        Effect.provide(layer),
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(exit), "no Serve route was configured");
    });
  });

  it.effect("preserves another app's Serve route while that app restarts", () =>
    Effect.gen(function* () {
      let otherLive = true;
      let currentRoot: string | null = "http://127.0.0.1:9000";
      const calls: Array<ReadonlyArray<string>> = [];
      const layer = Layer.mergeAll(
        layerMockSpawner((_command, args) => {
          calls.push(args);
          if (args[0] === "status") return { stdout: tailscaleStatusJson };
          if (args[1] === "status") {
            return {
              stdout:
                currentRoot === null
                  ? "{}"
                  : JSON.stringify({
                      TCP: { "8443": { HTTPS: true } },
                      Web: {
                        "desktop.tail.ts.net:8443": {
                          Handlers: { "/": { Proxy: currentRoot } },
                        },
                      },
                    }),
            };
          }
          if (args[args.length - 1] === "off") {
            currentRoot = null;
          } else {
            currentRoot = "http://127.0.0.1:3773";
          }
          return { stdout: "" };
        }),
        Layer.mock(NetService.NetService, {
          hasListenerOnHost: (port) => Effect.succeed(port === 9000 ? otherLive : port === 3773),
        }),
      );

      const scope = yield* Scope.make("sequential");
      yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.equal(currentRoot, "http://127.0.0.1:9000");
      assert.isFalse(calls.some((args) => args.includes("--bg")));

      otherLive = false;
      yield* TestClock.adjust(Duration.seconds(30));
      yield* Scope.close(scope, Exit.void);
      assert.equal(currentRoot, "http://127.0.0.1:9000");
      assert.isFalse(calls.some((args) => args.includes("--bg") || args.includes("off")));
    }),
  );

  // regression: #51110 - a clean restart leaves the Serve port empty, so a failed
  // startup read or configure must not leave it off for good.
  const layerEmptyServePort = (input: {
    readonly failServeStatus?: (call: number) => boolean;
    readonly failServeBg?: (call: number) => boolean;
    readonly serveStatusDelay?: Duration.Input;
  }) => {
    const state = {
      statusJson: tailscaleStatusJson,
      currentRoot: null as string | null,
      serveStatusCalls: 0,
      serveBgCalls: 0,
    };
    const layer = Layer.mergeAll(
      layerSpawner(
        ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          if (args[0] === "status") {
            return Effect.succeed(mockHandle({ stdout: state.statusJson }));
          }
          if (args[1] === "status") {
            state.serveStatusCalls += 1;
            const handle = input.failServeStatus?.(state.serveStatusCalls)
              ? mockHandle({ code: 1 })
              : mockHandle({
                  stdout:
                    state.currentRoot === null
                      ? "{}"
                      : JSON.stringify({
                          TCP: { "8443": { HTTPS: true } },
                          Web: {
                            "desktop.tail.ts.net:8443": {
                              Handlers: { "/": { Proxy: state.currentRoot } },
                            },
                          },
                        }),
                });
            return state.serveStatusCalls === 1 && input.serveStatusDelay !== undefined
              ? Effect.succeed(handle).pipe(Effect.delay(input.serveStatusDelay))
              : Effect.succeed(handle);
          }
          if (args.includes("--bg")) {
            state.serveBgCalls += 1;
            if (input.failServeBg?.(state.serveBgCalls)) {
              return Effect.succeed(
                mockHandle({ code: 1, stderr: "Access denied: serve config denied" }),
              );
            }
            state.currentRoot = "http://127.0.0.1:3773";
          }
          if (args[args.length - 1] === "off") state.currentRoot = null;
          return Effect.succeed(mockHandle({ stdout: "" }));
        }),
      ),
      Layer.mock(NetService.NetService, {
        hasListenerOnHost: (port) => Effect.succeed(port === 3773),
      }),
    );
    return { state, layer };
  };

  it.effect("manageTailscaleServe claims an empty Serve port after a failed startup read", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeStatus: (call) => call === 1 });
      const scope = yield* Scope.make("sequential");
      yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isNull(state.currentRoot);

      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("manageTailscaleServe retries after a transient startup configure failure", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeBg: (call) => call === 1 });
      const scope = yield* Scope.make("sequential");
      const changes: string[] = [];
      yield* manageTailscaleServe({
        localPort: 3773,
        servePort: 8443,
        onCheck: (status) =>
          Effect.sync(() => {
            changes.push(status);
          }),
      }).pipe(Scope.provide(scope), Effect.provide(layer));
      assert.isNull(state.currentRoot);

      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* TestClock.adjust(Duration.seconds(30));
      assert.deepEqual(changes, ["permission-denied", "configured", "configured"]);
      state.statusJson = '{"BackendState":"NeedsLogin","Self":null}';
      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(changes.at(-1), "not-logged-in");
      state.statusJson = tailscaleStatusJson;
      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(changes.at(-1), "configured");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("an empty Serve config on another profile cannot clear a pending removal", () =>
    Effect.gen(function* () {
      const route = {
        nodeId: "first",
        magicDnsName: "a.example.ts.net",
        host: "127.0.0.1",
        port: 3773,
        servePort: 443,
      };
      let saved = [route];
      let id = "second";
      using directory = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-serve-"));
      const owner = yield* makeTailscaleServeOwner(directory.path).pipe(
        Effect.provide(
          Layer.mergeAll(
            Path.layer,
            FileSystem.layerNoop({
              readFileString: () => Effect.sync(() => JSON.stringify(saved)),
              remove: () =>
                Effect.sync(() => {
                  saved = [];
                }),
            }),
            layerMockSpawner((_command, args) => ({
              stdout:
                args[0] === "status"
                  ? JSON.stringify({
                      BackendState: "Running",
                      Self: { ID: id, DNSName: route.magicDnsName },
                    })
                  : "null",
            })),
          ),
        ),
      );
      const error = yield* Effect.flip(owner.release(443));
      assert.equal(error.reason, "profile");
      assert.deepEqual(yield* owner.release(443, "disable"), ["a.example.ts.net:443"]);
      assert.deepEqual(yield* owner.read, [route]);
      id = "first";
      yield* owner.release(443);
      assert.deepEqual(yield* owner.read, []);
    }),
  );

  it.effect("a failed Serve acquisition leaves an existing proxy in place on shutdown", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeBg: () => true });
      state.currentRoot = "http://127.0.0.1:3773";
      const status = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Effect.scoped,
        Effect.provide(layer),
      );
      assert.equal(status, "permission-denied");
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
    }),
  );

  it.effect("manageTailscaleServe waits out a slow startup Serve status read", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ serveStatusDelay: Duration.seconds(5) });
      const scope = yield* Scope.make("sequential");
      const fiber = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Fiber.join(fiber);
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
