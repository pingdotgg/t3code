import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";

import {
  ensureTailscaleServe,
  isPrivateTailscaleHttpsRootRoute,
  manageTailscaleServe,
  parseTailscaleServeRootHolders,
  parseTailscaleServeRoutesTo,
  parseTailscaleStatus,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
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
  it.effect("tells this server from any other HTTPS answer on the Serve URL", () =>
    Effect.gen(function* () {
      const answerJson = (environmentId: string) =>
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                environmentId,
                label: "T3 server",
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.1.9",
                capabilities: { repositoryIdentity: true },
              }),
            ),
          ),
        );
      const probeWith = (client: HttpClient.HttpClient) =>
        probeTailscaleHttpsEndpoint({
          baseUrl: "https://desktop.example.ts.net",
          environmentId: "this-environment",
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

      assert.equal(yield* probeWith(answerJson("this-environment")), "matched");
      assert.equal(yield* probeWith(answerJson("another-environment")), "other-https");

      // Headers alone prove HTTPS owns the port, even when the body never arrives.
      const stalledBody = yield* Effect.forkScoped(
        probeWith(
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(new ReadableStream({ start() {} }), { status: 200 }),
              ),
            ),
          ),
        ),
      );
      yield* TestClock.adjust(Duration.seconds(3));
      assert.equal(yield* Fiber.join(stalledBody), "other-https");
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
      TCP: {
        "443": { HTTPS: true },
        "8443": { TCPForward: "127.0.0.1:22" },
        "8444": { HTTP: true },
        "8445": { HTTPS: true },
        "8446": { HTTPS: true },
        "8447": { TerminateTLS: "box.tailnet.ts.net", TCPForward: "127.0.0.1:3773" },
        "10000": { HTTPS: true },
        "10001": { HTTPS: true },
        "10002": { HTTPS: true },
      },
      Web: {
        "box.tailnet.ts.net:443": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:3773" }, "/x": { Proxy: "9000" } },
        },
        "old.tailnet.ts.net:443": { Handlers: { "/": { Proxy: "http://[::1]:4000" } } },
        "box.tailnet.ts.net:8444": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } },
        "box.tailnet.ts.net:8445": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } },
        "box.tailnet.ts.net:8446": { Handlers: { "/app": { Proxy: "http://127.0.0.1:9000" } } },
        "box.tailnet.ts.net:10000": { Handlers: { "/": { Proxy: "http://127.0.0.1:4001" } } },
        "box.tailnet.ts.net:10001": { Handlers: { "/": { Proxy: "http://10.0.0.5:4002" } } },
        "box.tailnet.ts.net:10002": { Handlers: { "/": { Text: "hi" } } },
        "box.tailnet.ts.net:10003": { Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } } },
      },
      AllowFunnel: {
        "box.tailnet.ts.net:8445": true,
        "box.tailnet.ts.net:8446": true,
        "box.tailnet.ts.net:443": false,
      },
      Services: {
        "svc:t3": {
          Web: { "t3.tailnet.ts.net:10000": { Handlers: { "/": { Proxy: "4003" } } } },
        },
      },
    });
    assert.deepEqual(parseTailscaleServeRootHolders(status, 443, target), [
      { ours: true, host: "box.tailnet.ts.net" },
      { ours: false, loopback: { host: "::1", port: 4000 } },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10000, target), [
      { ours: false, loopback: { host: "127.0.0.1", port: 4001 } },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10001, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10002, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10003, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 8443, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 8444, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 8445, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 8446, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 8447, target), [{ ours: false }]);
    // Upstream proxies using https or a subpath are not managed root routes.
    for (const proxy of ["https://127.0.0.1:3773", "http://127.0.0.1:3773/sub"]) {
      assert.deepEqual(
        parseTailscaleServeRootHolders(
          JSON.stringify({
            TCP: { "443": { HTTPS: true } },
            Web: { "box.tailnet.ts.net:443": { Handlers: { "/": { Proxy: proxy } } } },
          }),
          443,
          target,
        ),
        [{ ours: false }],
      );
    }
    // Hostname proxies and hostname targets remain ours (marked ambiguous so shutdown leaves them).
    const wrapRoot = (proxy: string) =>
      JSON.stringify({
        TCP: { "443": { HTTPS: true } },
        Web: { "box.tailnet.ts.net:443": { Handlers: { "/": { Proxy: proxy } } } },
      });
    assert.deepEqual(
      parseTailscaleServeRootHolders(wrapRoot("http://localhost:3773"), 443, target),
      [{ ours: true, host: "box.tailnet.ts.net", ambiguous: true }],
    );
    assert.deepEqual(
      parseTailscaleServeRootHolders(wrapRoot("http://127.0.0.1:3773"), 443, {
        host: "localhost",
        port: 3773,
      }),
      [{ ours: true, host: "box.tailnet.ts.net", ambiguous: true }],
    );
    assert.deepEqual(
      parseTailscaleServeRootHolders(wrapRoot("http://[::1]:3773"), 443, {
        host: "localhost",
        port: 3773,
      }),
      [{ ours: true, host: "box.tailnet.ts.net", ambiguous: true }],
    );
    assert.deepEqual(
      parseTailscaleServeRootHolders(wrapRoot("http://10.0.0.5:3773"), 443, {
        host: "localhost",
        port: 3773,
      }),
      [{ ours: false }],
    );
    assert.deepEqual(
      parseTailscaleServeRootHolders(wrapRoot("http://192.168.1.10:3773"), 443, {
        host: "my-box",
        port: 3773,
      }),
      [{ ours: true, host: "box.tailnet.ts.net", ambiguous: true }],
    );
    assert.deepEqual(parseTailscaleServeRootHolders("null", 443, target), []);
    assert.isUndefined(parseTailscaleServeRootHolders("not json", 443, target));
  });

  it("recognizes private foreground HTTPS Serve routes while keeping them unclaimable", () => {
    const target = { host: "127.0.0.1", port: 3773 };
    const route = { servePort: 443, magicDnsName: "box.tailnet.ts.net", target };
    const privateForeground = JSON.stringify({
      Foreground: {
        session1: {
          TCP: { "443": { HTTPS: true } },
          Web: {
            "box.tailnet.ts.net:443": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
            },
          },
        },
      },
    });
    const funneledForeground = JSON.stringify({
      Foreground: {
        session1: {
          TCP: { "443": { HTTPS: true } },
          Web: {
            "box.tailnet.ts.net:443": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
            },
          },
          AllowFunnel: { "box.tailnet.ts.net:443": true },
        },
      },
    });
    const foregroundWithBackgroundFunnel = JSON.stringify({
      AllowFunnel: { "box.tailnet.ts.net:443": true },
      Foreground: {
        session1: {
          TCP: { "443": { HTTPS: true } },
          Web: {
            "box.tailnet.ts.net:443": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
            },
          },
        },
      },
    });
    const plainHttpForeground = JSON.stringify({
      Foreground: {
        session1: {
          TCP: { "443": { HTTP: true } },
          Web: {
            "box.tailnet.ts.net:443": {
              Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
            },
          },
        },
      },
    });

    assert.isTrue(isPrivateTailscaleHttpsRootRoute(privateForeground, route));
    assert.deepEqual(parseTailscaleServeRootHolders(privateForeground, 443, target), [
      { ours: false },
    ]);
    assert.isFalse(isPrivateTailscaleHttpsRootRoute(funneledForeground, route));
    assert.isFalse(isPrivateTailscaleHttpsRootRoute(foregroundWithBackgroundFunnel, route));
    assert.isFalse(isPrivateTailscaleHttpsRootRoute(plainHttpForeground, route));
  });

  it.effect("parses status facts", () =>
    Effect.gen(function* () {
      const status = yield* parseTailscaleStatus(tailscaleStatusJson);
      assert.deepEqual(status, {
        running: null,
        stopped: false,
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

  it.effect(
    "manageTailscaleServe preserves a live third-party route and takes over once that listener dies",
    () =>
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
        assert.equal(currentRoot, "http://127.0.0.1:3773");

        yield* Scope.close(scope, Exit.void);
        assert.isNull(currentRoot);
      }),
  );

  // regression: #51110 - a clean restart leaves the Serve port empty, so a failed
  // startup read or configure must not leave it off for good.
  const layerEmptyServePort = (input: {
    readonly failServeStatus?: (call: number) => boolean;
    readonly failServeBg?: (call: number) => boolean;
    readonly serveStatusDelay?: Duration.Input;
    readonly stallOnShutdown?: "status" | "off";
  }) => {
    const state = {
      machineName: "desktop.tail.ts.net",
      // Tailscale keeps the route under the old name when the machine is renamed.
      routeNames: ["desktop.tail.ts.net"],
      currentRoot: null as string | null,
      serveStatusCalls: 0,
      serveBgCalls: 0,
    };
    const layer = Layer.mergeAll(
      layerSpawner(
        ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          if (args[0] === "status") {
            return Effect.succeed(
              mockHandle({
                stdout: JSON.stringify({ Self: { DNSName: `${state.machineName}.` } }),
              }),
            );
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
                          Web: Object.fromEntries(
                            state.routeNames.map((name) => [
                              `${name}:8443`,
                              { Handlers: { "/": { Proxy: state.currentRoot } } },
                            ]),
                          ),
                        }),
                });
            if (state.serveStatusCalls > 1 && input.stallOnShutdown === "status")
              return Effect.never;
            return state.serveStatusCalls === 1 && input.serveStatusDelay !== undefined
              ? Effect.succeed(handle).pipe(Effect.delay(input.serveStatusDelay))
              : Effect.succeed(handle);
          }
          if (args.includes("--bg")) {
            state.serveBgCalls += 1;
            if (input.failServeBg?.(state.serveBgCalls)) {
              return Effect.succeed(mockHandle({ code: 1, stderr: "connection refused" }));
            }
            state.routeNames = [...new Set([...state.routeNames, state.machineName])];
            state.currentRoot = "http://127.0.0.1:3773";
          }
          if (args[args.length - 1] === "off") {
            if (input.stallOnShutdown === "off") return Effect.never;
            state.currentRoot = null;
          }
          return Effect.succeed(mockHandle({ stdout: "" }));
        }),
      ),
      Layer.mock(NetService.NetService, {
        hasListenerOnHost: (port) => Effect.succeed(port === 3773),
      }),
    );
    return { state, layer };
  };

  it.effect("skips shutdown probes when Serve was unreachable and never claimed", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeStatus: () => true });
      const scope = yield* Scope.make("sequential");
      yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      yield* TestClock.adjust("30 seconds");
      const checks = state.serveStatusCalls;
      yield* Scope.close(scope, Exit.void);
      assert.equal(state.serveStatusCalls, checks);
    }),
  );

  it.effect.each(["status", "off"] as const)(
    "macOS shutdown finishes if the daemon hangs during Serve %s",
    (stallOnShutdown) =>
      Effect.gen(function* () {
        const { state, layer } = layerEmptyServePort({ stallOnShutdown });
        const scope = yield* Scope.make("sequential");
        yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
          Scope.provide(scope),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(layer),
        );
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        assert.isDefined(closing.pollUnsafe());
        yield* Fiber.join(closing);
        assert.equal(state.serveStatusCalls, 2);
        assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      }),
  );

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
      assert.isNull(state.currentRoot);
    }),
  );

  it.effect("manageTailscaleServe retries after a transient startup configure failure", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({ failServeBg: (call) => call === 1 });
      const scope = yield* Scope.make("sequential");
      const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isFalse(published);
      assert.isNull(state.currentRoot);

      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("manageTailscaleServe publishes under the new name after a machine rename", () =>
    Effect.gen(function* () {
      const { state, layer } = layerEmptyServePort({});
      const scope = yield* Scope.make("sequential");
      yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      state.machineName = "renamed.tail.ts.net";
      yield* TestClock.adjust(Duration.seconds(30));
      assert.deepEqual(state.routeNames, ["desktop.tail.ts.net", "renamed.tail.ts.net"]);

      yield* TestClock.adjust(Duration.seconds(30));
      assert.equal(state.serveBgCalls, 2, "a route under the current name is left alone");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  // regression: #55136 - setting the route again can fail (no Tailscale operator, Tailscale
  // still connecting) although the route a previous run left already reaches this server.
  it.effect("manageTailscaleServe counts a route already reaching this server as published", () =>
    Effect.gen(function* () {
      const layer = Layer.mergeAll(
        layerMockSpawner((_command, args) => {
          if (args[0] === "status") return { stdout: tailscaleStatusJson };
          if (args[1] === "status") {
            return {
              stdout: JSON.stringify({
                TCP: { "8443": { HTTPS: true } },
                Web: {
                  "desktop.tail.ts.net:8443": {
                    Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
                  },
                },
              }),
            };
          }
          return { code: 1, stderr: "Access denied: serve config denied" };
        }),
        Layer.mock(NetService.NetService, {
          hasListenerOnHost: (port) => Effect.succeed(port === 3773),
        }),
      );
      const scope = yield* Scope.make("sequential");
      const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isTrue(published);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect.each([
    {
      name: "public Funnel route",
      serveStatus: JSON.stringify({
        TCP: { "8443": { HTTPS: true } },
        Web: {
          "desktop.tail.ts.net:8443": {
            Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
          },
        },
        AllowFunnel: { "desktop.tail.ts.net:8443": true },
      }),
    },
    {
      name: "plain HTTP Serve route",
      serveStatus: JSON.stringify({
        TCP: { "8443": { HTTP: true } },
        Web: {
          "desktop.tail.ts.net:8443": {
            Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
          },
        },
      }),
    },
    {
      name: "Web route without HTTPS TCP listener",
      serveStatus: JSON.stringify({
        Web: {
          "desktop.tail.ts.net:8443": {
            Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
          },
        },
      }),
    },
    {
      name: "private foreground Serve session",
      serveStatus: JSON.stringify({
        Foreground: {
          session1: {
            TCP: { "8443": { HTTPS: true } },
            Web: {
              "desktop.tail.ts.net:8443": {
                Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
              },
            },
          },
        },
      }),
    },
    {
      name: "foreground Funnel session",
      serveStatus: JSON.stringify({
        Foreground: {
          session1: {
            TCP: { "8443": { HTTPS: true } },
            Web: {
              "desktop.tail.ts.net:8443": {
                Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
              },
            },
            AllowFunnel: { "desktop.tail.ts.net:8443": true },
          },
        },
      }),
    },
  ])(
    "manageTailscaleServe does not accept or modify a $name forwarding to this server",
    ({ serveStatus }) =>
      Effect.gen(function* () {
        const mutatingCalls: Array<ReadonlyArray<string>> = [];
        const layer = Layer.mergeAll(
          layerMockSpawner((_command, args) => {
            if (args[0] === "status") return { stdout: tailscaleStatusJson };
            if (args[1] === "status") return { stdout: serveStatus };
            mutatingCalls.push(args);
            return { code: 1, stderr: "Access denied: serve config denied" };
          }),
          Layer.mock(NetService.NetService, {
            hasListenerOnHost: (port) => Effect.succeed(port === 3773),
          }),
        );
        const scope = yield* Scope.make("sequential");
        const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
          Scope.provide(scope),
          Effect.provide(layer),
        );
        assert.isFalse(published);
        assert.deepEqual(mutatingCalls, []);
        yield* Scope.close(scope, Exit.void);
        assert.deepEqual(mutatingCalls, []);
      }),
  );

  it.effect(
    "manageTailscaleServe does not count a stale route as published when tailnet HTTPS is disabled",
    () =>
      Effect.gen(function* () {
        const layer = Layer.mergeAll(
          layerMockSpawner((_command, args) => {
            if (args[0] === "status") {
              return {
                stdout: JSON.stringify({
                  BackendState: "Running",
                  Self: { DNSName: "desktop.tail.ts.net.", CapMap: {} },
                }),
              };
            }
            if (args[1] === "status") {
              return {
                stdout: JSON.stringify({
                  TCP: { "8443": { HTTPS: true } },
                  Web: {
                    "desktop.tail.ts.net:8443": {
                      Handlers: { "/": { Proxy: "http://127.0.0.1:3773" } },
                    },
                  },
                }),
              };
            }
            return { stdout: "" };
          }),
          Layer.mock(NetService.NetService, {
            hasListenerOnHost: (port) => Effect.succeed(port === 3773),
          }),
        );
        const scope = yield* Scope.make("sequential");
        const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
          Scope.provide(scope),
          Effect.provide(layer),
        );
        assert.isFalse(published);
        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect(
    "manageTailscaleServe accepts a private localhost Serve route and leaves it alone on shutdown when unrewritten",
    () =>
      Effect.gen(function* () {
        const mutatingCalls: Array<ReadonlyArray<string>> = [];
        const layer = Layer.mergeAll(
          layerMockSpawner((_command, args) => {
            if (args[0] === "status") return { stdout: tailscaleStatusJson };
            if (args[1] === "status") {
              return {
                stdout: JSON.stringify({
                  TCP: { "8443": { HTTPS: true } },
                  Web: {
                    "desktop.tail.ts.net:8443": {
                      Handlers: { "/": { Proxy: "http://localhost:3773" } },
                    },
                  },
                }),
              };
            }
            mutatingCalls.push(args);
            return { code: 1, stderr: "Access denied: serve config denied" };
          }),
          Layer.mock(NetService.NetService, {
            hasListenerOnHost: (port) => Effect.succeed(port === 3773),
          }),
        );
        const scope = yield* Scope.make("sequential");
        const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
          Scope.provide(scope),
          Effect.provide(layer),
        );
        assert.isTrue(published);
        yield* Scope.close(scope, Exit.void);
        assert.isFalse(mutatingCalls.some((args) => args[args.length - 1] === "off"));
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
      assert.isTrue(yield* Fiber.join(fiber));
      assert.equal(state.currentRoot, "http://127.0.0.1:3773");
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
