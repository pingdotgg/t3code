import { assert, describe, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import {
  ensureTailscaleServe,
  manageTailscaleServe,
  parseTailscaleServeRootHolders,
  parseTailscaleServeRoutesTo,
  parseTailscaleStatus,
  probeTailscaleHttpsEndpoint,
  readFreshTailscaleStatus,
  readTailscaleServeRootHolder,
  readTailscaleSshEnabled,
  readTailscaleStatus,
  TailscaleCommandExitError,
  TailscaleCommandSpawnError,
  TailscaleServeHttpsDisabledError,
} from "./tailscale.ts";

const encoder = new TextEncoder();

/** Records the exit status of every ended span, so a test can tell success from failure spans. */
function spanRecorder() {
  const spans: Array<Tracer.NativeSpan> = [];
  return {
    tracer: Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    }),
    exits: (name: string) =>
      spans
        .filter((span) => span.name === name)
        .map((span) => (span.status._tag === "Ended" ? span.status.exit._tag : "Started")),
  };
}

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
const tailscaleStatusJson = `{"Self":{"DNSName":"desktop.tail.ts.net.","TailscaleIPs":["100.100.100.100","fd7a:115c:a1e0::1","192.168.1.20","100.100.100.100/32","100.100.100.010"]}}`;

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

function layerSpawner(spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) {
  return Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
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
          Handlers: { "/": { Proxy: "http://127.0.0.1:3773" }, "/x": { Proxy: "9000" } },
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
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10000, target), [
      { ours: false, loopback: { host: "127.0.0.1", port: 4001 } },
    ]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10001, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 10002, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders(status, 8443, target), [{ ours: false }]);
    assert.deepEqual(parseTailscaleServeRootHolders("null", 443, target), []);
    assert.isUndefined(parseTailscaleServeRootHolders("not json", 443, target));
  });

  it.effect("parses status facts", () =>
    Effect.gen(function* () {
      const status = yield* parseTailscaleStatus(tailscaleStatusJson);
      assert.deepEqual(status, {
        running: null,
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

  it.effect("reads Tailscale SSH enablement from local prefs", () => {
    const prefsJson =
      '{\n\t"ControlURL": "https://controlplane.tailscale.com",\n\t"RunSSH": true,\n\t"WantRunning": true\n}\n';
    const layer = layerMockSpawner((command, args) => {
      assert.equal(command, "tailscale");
      assert.deepEqual(args, ["debug", "prefs"]);
      return { stdout: prefsJson };
    });

    return Effect.gen(function* () {
      assert.isTrue(yield* readTailscaleSshEnabled.pipe(Effect.provide(layer)));
    });
  });

  it.effect("turns spawn defects into typed spawn failures", () => {
    // A non-directory entry on PATH makes node's spawn throw ENOTDIR
    // synchronously. The platform spawner calls `NodeChildProcess.spawn` from
    // inside an `Effect.callback` registration, so that throw arrives as a
    // defect rather than a typed error - the shape reproduced here.
    const defect = Object.assign(new Error("spawn tailscale ENOTDIR"), { code: "ENOTDIR" });
    const layer = layerSpawner(
      ChildProcessSpawner.make(() =>
        Effect.callback<never, never>(() => {
          throw defect;
        }),
      ),
    );
    const record = spanRecorder();

    return Effect.gen(function* () {
      const statusError = yield* readTailscaleStatus.pipe(Effect.flip, Effect.provide(layer));
      assert.instanceOf(statusError, TailscaleCommandSpawnError);
      assert.equal(statusError.subcommand, "status");
      assert.strictEqual(statusError.cause, defect);

      const serveError = yield* ensureTailscaleServe({ localPort: 13773, servePort: 8443 }).pipe(
        Effect.flip,
        Effect.provide(layer),
      );
      assert.instanceOf(serveError, TailscaleCommandSpawnError);
      assert.equal(serveError.subcommand, "serve");
      assert.strictEqual(serveError.cause, defect);

      const degraded = yield* readTailscaleStatus.pipe(
        Effect.orElseSucceed(() => null),
        Effect.provide(layer),
      );
      assert.equal(degraded, null);

      // ENOTDIR is not a missing binary, so every probe span is a real failure.
      const exits = record.exits("tailscale.readTailscaleOutput");
      assert.isAbove(exits.length, 0);
      assert.isTrue(exits.every((tag) => tag === "Failure"));
    }).pipe(Effect.provideService(Tracer.Tracer, record.tracer));
  });

  it.effect("keeps background probe spans successful when tailscale is missing", () => {
    let spawns = 0;
    const layer = layerSpawner(
      ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          spawns += 1;
        }).pipe(
          Effect.andThen(
            Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                pathOrDescriptor: "tailscale",
              }),
            ),
          ),
        ),
      ),
    );
    const record = spanRecorder();
    const target = { host: "localhost", port: 3773 };

    return Effect.gen(function* () {
      // The default probe and the cached miss still return the spawn error to their caller...
      const first = yield* readTailscaleStatus.pipe(Effect.flip);
      assert.instanceOf(first, TailscaleCommandSpawnError);
      const cached = yield* readTailscaleStatus.pipe(Effect.flip);
      assert.instanceOf(cached, TailscaleCommandSpawnError);
      const holder = yield* readTailscaleServeRootHolder(443, target, {
        bypassMissingExecutableCache: false,
      }).pipe(Effect.flip);
      assert.instanceOf(holder, TailscaleCommandSpawnError);
      assert.equal(spawns, 1, "the route check reuses the miss");

      // ...but neither records a failure span: no binary is an expected answer, not an error.
      assert.deepEqual(record.exits("tailscale.readTailscaleOutput"), [
        "Success",
        "Success",
        "Success",
      ]);
      assert.deepEqual(record.exits("tailscale.readTailscaleServeRootHolder"), ["Success"]);

      // An explicit command bypasses the cache and is a real failure for its caller and span.
      const fresh = yield* readFreshTailscaleStatus.pipe(Effect.flip);
      assert.instanceOf(fresh, TailscaleCommandSpawnError);
      assert.equal(spawns, 2, "the explicit probe dials again");
      assert.deepEqual(record.exits("tailscale.readTailscaleOutput"), [
        "Success",
        "Success",
        "Success",
        "Failure",
      ]);
    }).pipe(
      Effect.provideService(Tracer.Tracer, record.tracer),
      Effect.provide(Layer.merge(layer, NetService.layer)),
    );
  });

  it.effect("remembers a missing tailscale executable for five minutes", () => {
    let spawns = 0;
    const layer = layerSpawner(
      ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          spawns += 1;
        }).pipe(
          Effect.andThen(
            Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                pathOrDescriptor: "tailscale",
              }),
            ),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const status = yield* readTailscaleStatus.pipe(Effect.flip, Effect.provide(layer));
      assert.instanceOf(status, TailscaleCommandSpawnError);
      assert.equal(spawns, 1);

      const repeated = yield* readTailscaleStatus.pipe(Effect.flip, Effect.provide(layer));
      assert.instanceOf(repeated, TailscaleCommandSpawnError);
      const target = { host: "localhost", port: 3773 };
      const readHolder = (fresh: boolean) =>
        readTailscaleServeRootHolder(443, target, {
          bypassMissingExecutableCache: fresh,
        }).pipe(Effect.flip, Effect.provide(Layer.merge(layer, NetService.layer)));
      yield* readHolder(false);
      assert.equal(spawns, 1, "the background route check reuses the miss");
      yield* readHolder(true);
      assert.equal(spawns, 2, "the setup route check probes again");
      const serve = yield* ensureTailscaleServe({ localPort: 3773 }).pipe(
        Effect.flip,
        Effect.provide(layer),
      );
      assert.instanceOf(serve, TailscaleCommandSpawnError);
      assert.equal(spawns, 3, "the explicit preflight probes again");

      yield* TestClock.adjust(Duration.minutes(5));
      const expired = yield* readTailscaleStatus.pipe(Effect.flip, Effect.provide(layer));
      assert.instanceOf(expired, TailscaleCommandSpawnError);
      assert.equal(spawns, 4, "the cache expires after five minutes");

      // The cache follows the environment's PATH, not whatever the spawner keeps.
      const otherPath = yield* readTailscaleStatus.pipe(
        Effect.flip,
        Effect.provideService(HostProcess.Environment, { PATH: "/opt/other-bin" }),
        Effect.provide(layer),
      );
      assert.instanceOf(otherPath, TailscaleCommandSpawnError);
      assert.equal(spawns, 5, "a new PATH probes again");
    });
  });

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
  it.effect("checks HTTPS on the first Serve attempt after Tailscale is installed", () => {
    let installed = false;
    const commands: string[] = [];
    const layer = layerSpawner(
      ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return Effect.die("unexpected pipeline");
        commands.push(command.args.join(" "));
        if (!installed)
          return Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: "tailscale",
            }),
          );
        return Effect.succeed(
          mockHandle({
            stdout:
              command.args[0] === "status"
                ? '{"BackendState":"Running","Self":{"DNSName":"desktop.tail.ts.net.","CapMap":{}}}'
                : "You don't have permission to enable this feature.",
          }),
        );
      }),
    );

    return Effect.gen(function* () {
      yield* Effect.flip(readTailscaleStatus);
      installed = true;
      const error = yield* Effect.flip(ensureTailscaleServe({ localPort: 3773 }));
      assert.instanceOf(error, TailscaleServeHttpsDisabledError);
      assert.deepEqual(commands, ["status --json", "status --json"]);
    }).pipe(Effect.provide(layer));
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
    const state = { currentRoot: null as string | null, serveStatusCalls: 0, serveBgCalls: 0 };
    const layer = Layer.mergeAll(
      layerSpawner(
        ChildProcessSpawner.make((command) => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          if (args[0] === "status") {
            return Effect.succeed(mockHandle({ stdout: tailscaleStatusJson }));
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
      const published = yield* manageTailscaleServe({ localPort: 3773, servePort: 8443 }).pipe(
        Scope.provide(scope),
        Effect.provide(layer),
      );
      assert.isFalse(published);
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
