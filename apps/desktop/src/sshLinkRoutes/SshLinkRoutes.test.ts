import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
  SshLinkRoute,
  SshLinkRoutesState,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { targetConnectionKey } from "@t3tools/ssh/command";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as ReverseForwardGate from "./reverseForwardGate.ts";
import * as SshLinkRoutes from "./SshLinkRoutes.ts";

const TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.internal",
  username: "julius",
  port: null,
};
const OTHER_TARGET: DesktopSshEnvironmentTarget = {
  alias: "buildbox",
  hostname: "buildbox.internal",
  username: "julius",
  port: 2222,
};
const ROUTE_KEY = targetConnectionKey(TARGET);
const OTHER_ROUTE_KEY = targetConnectionKey(OTHER_TARGET);
const MAIN_TUNNEL_PORT = 41_773;
const REMOTE_SERVER_PORT = 3773;
const BACKEND_PORT = 13_773;
const GATE_PORT = 52_001;
const LOCAL_PORT = 45_001;
const REMOTE_PORT = 46_001;
const ENVIRONMENT_ID = "environment-devbox";
const RUCODE_HOME = "/rucode-home";
const ROUTES_FILE = `${RUCODE_HOME}/userdata/ssh-link-routes.json`;

const environmentLayer = DesktopEnvironment.layer({
  dirname: "/repo/apps/desktop/src",
  homeDirectory: "/home/julius",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: true,
  resourcesPath: "/missing/resources",
  runningUnderArm64Translation: false,
}).pipe(
  Layer.provide(Layer.mergeAll(Path.layer, DesktopConfig.layerTest({ T3CODE_HOME: RUCODE_HOME }))),
);

const SEEDED_ROUTES = JSON.stringify({
  enabled: true,
  routes: {
    [ROUTE_KEY]: {
      localPort: LOCAL_PORT,
      remotePort: REMOTE_PORT,
      previousLocalPorts: [],
      previousRemotePorts: [],
    },
    [OTHER_ROUTE_KEY]: {
      localPort: 47_001,
      remotePort: 48_001,
      previousLocalPorts: [],
      previousRemotePorts: [],
    },
  },
});

const bootstrapFor = (target = TARGET): DesktopSshEnvironmentBootstrap => ({
  target,
  httpBaseUrl: `http://127.0.0.1:${MAIN_TUNNEL_PORT}/`,
  wsBaseUrl: `ws://127.0.0.1:${MAIN_TUNNEL_PORT}/`,
  pairingToken: null,
  remotePort: REMOTE_SERVER_PORT,
});

const valueAfter = (args: ReadonlyArray<string>, flag: string) => args[args.indexOf(flag) + 1];

const loopbackListener = (remotePort: number) => `LISTEN 0 128 127.0.0.1:${remotePort} 0.0.0.0:*\n`;
const wildcardListener = (remotePort: number) =>
  `LISTEN 0 128 127.0.0.1:${remotePort} 0.0.0.0:*\nLISTEN 0 128 [::]:${remotePort} [::]:*\n`;

interface FakeChild {
  readonly args: ReadonlyArray<string>;
  readonly envKeys: ReadonlyArray<string>;
  readonly killed: Deferred.Deferred<void>;
  readonly exit: (code: number) => Effect.Effect<boolean>;
}

interface SpawnScript {
  readonly stderr?: string;
  readonly exitCode?: number;
}

const makeHarness = Effect.fn("makeHarness")(function* (
  options: {
    readonly script?: (index: number) => SpawnScript;
    readonly routesFile?: string;
    readonly localEnvironmentEnabled?: boolean;
    readonly spawnGate?: Deferred.Deferred<void>;
    readonly remoteListeners?: (remotePort: number) => string | null;
    readonly beforeWrite?: (data: string) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly holdGateOpen?: Deferred.Deferred<void>;
    readonly beforeLocalProbe?: () => Effect.Effect<void>;
  } = {},
) {
  const spawned: FakeChild[] = [];
  const spawnTimes: number[] = [];
  const spawns = yield* Queue.unbounded<FakeChild>();
  const spawnRequests = yield* Queue.unbounded<number>();
  const kills = yield* Queue.unbounded<number>();
  const localProbes = yield* Queue.unbounded<number>();
  const listenerChecks = yield* Queue.unbounded<number>();
  const gateOpens = yield* Queue.unbounded<number>();
  const gateBackendPorts: number[] = [];
  const gateEvents: string[] = [];
  const checkArgs: Array<ReadonlyArray<string>> = [];
  const answers = new Map<number, string>();
  const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
  const events: string[] = [];
  const attemptEvents: string[] = [];
  const files = new Map<string, string>([[ROUTES_FILE, options.routesFile ?? SEEDED_ROUTES]]);
  const tempDirectories = new Set<string>();
  let requested = 0;
  let tempDirectoryCount = 0;

  // A null answer stands for an ssh exec that fails, as an unreachable or refusing host does.
  const listenerCheck = (args: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const hostSpec = args.at(-2);
      const route = spawned.findLast((child) => child.args.at(-1) === hostSpec);
      const remotePort = Number(valueAfter(route?.args ?? [], "-R")?.split(":")[1]);
      checkArgs.push(args);
      yield* Queue.offer(listenerChecks, remotePort);
      const stdout = (options.remoteListeners ?? loopbackListener)(remotePort);
      const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(stdout === null ? 255 : 0));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(999),
        stdout: Stream.make(new TextEncoder().encode(stdout ?? "")),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    });

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag === "StandardCommand" && !command.args.includes("-N")) {
        return yield* listenerCheck(command.args.map(String));
      }
      const index = requested++;
      yield* Queue.offer(spawnRequests, index);
      if (options.spawnGate !== undefined) yield* Deferred.await(options.spawnGate);
      const script = options.script?.(index) ?? {};
      const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const killed = yield* Deferred.make<void>();
      if (script.exitCode !== undefined) {
        yield* Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(script.exitCode));
      }
      const stderr =
        script.stderr === undefined
          ? Stream.empty
          : Stream.make(new TextEncoder().encode(script.stderr));
      const child: FakeChild = {
        args: command._tag === "StandardCommand" ? command.args.map(String) : [],
        envKeys: command._tag === "StandardCommand" ? Object.keys(command.options.env ?? {}) : [],
        killed,
        exit: (code) => Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(code)),
      };
      spawned.push(child);
      spawnTimes.push(yield* Clock.currentTimeMillis);
      yield* Queue.offer(spawns, child);
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1_000 + index),
        stdout: Stream.empty,
        stderr,
        all: stderr,
        exitCode: Deferred.await(exitCode),
        exitStatus: Effect.map(Deferred.await(exitCode), (code) => ({ _tag: "Exited", code })),
        isRunning: Deferred.isDone(exitCode).pipe(Effect.map((done) => !done)),
        kill: () =>
          Effect.sync(() => {
            events.push(`kill:${index}`);
            attemptEvents.push(`kill:${index}`);
          }).pipe(
            Effect.andThen(Deferred.succeed(killed, undefined)),
            Effect.andThen(Deferred.succeed(exitCode, ChildProcessSpawner.ExitCode(143))),
            Effect.andThen(Queue.offer(kills, index)),
            Effect.asVoid,
          ),
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  const httpClient = HttpClient.make((request) =>
    Effect.suspend(() => {
      const port = Number(new URL(request.url).port);
      if (port !== MAIN_TUNNEL_PORT) Queue.offerUnsafe(localProbes, port);
      const beforeProbe =
        port === MAIN_TUNNEL_PORT ? Effect.void : (options.beforeLocalProbe?.() ?? Effect.void);
      const environmentId = port === MAIN_TUNNEL_PORT ? ENVIRONMENT_ID : answers.get(port);
      return beforeProbe.pipe(
        Effect.andThen(() =>
          environmentId === undefined
            ? Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    description: `connect ECONNREFUSED 127.0.0.1:${port}`,
                  }),
                }),
              )
            : Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ environmentId }))),
        ),
      );
    }),
  );

  const notFound = (method: string, path: string) =>
    PlatformError.systemError({
      _tag: "NotFound",
      module: "FileSystem",
      method,
      pathOrDescriptor: path,
    });
  const fileSystem = FileSystem.layerNoop({
    readFileString: (path) =>
      Effect.suspend(() => {
        const contents = files.get(path);
        return contents === undefined
          ? Effect.fail(notFound("readFileString", path))
          : Effect.succeed(contents);
      }),
    writeFileString: (path, data) =>
      (options.beforeWrite?.(data) ?? Effect.void).pipe(
        Effect.andThen(
          Effect.sync(() => {
            files.set(path, data);
          }),
        ),
      ),
    rename: (from, to) =>
      Effect.sync(() => {
        const contents = files.get(from);
        if (contents === undefined) return;
        files.set(to, contents);
        files.delete(from);
        if (to === ROUTES_FILE) events.push(`write:enabled=${JSON.parse(contents).enabled}`);
      }),
    makeDirectory: () => Effect.void,
    makeTempDirectoryScoped: (tempOptions) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const directory = `/tmp/${tempOptions?.prefix ?? ""}${tempDirectoryCount++}`;
          tempDirectories.add(directory);
          attemptEvents.push(`mkdtemp:${directory}`);
          return directory;
        }),
        (directory) =>
          Effect.sync(() => {
            tempDirectories.delete(directory);
            attemptEvents.push(`rmdir:${directory}`);
          }),
      ),
    remove: (path) =>
      Effect.sync(() => {
        files.delete(path);
      }),
  });

  const dependencies = Layer.mergeAll(
    fileSystem,
    Path.layer,
    NodeCrypto.layer,
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(HttpClient.HttpClient, httpClient),
    Layer.succeed(ReverseForwardGate.ReverseForwardGates, {
      make: (backendPort) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            gateBackendPorts.push(backendPort);
            gateEvents.push("make");
            return {
              port: GATE_PORT,
              open: Effect.sync(() => gateEvents.push(`open:checks=${checkArgs.length}`)).pipe(
                Effect.andThen(Queue.offer(gateOpens, gateBackendPorts.length - 1)),
                Effect.andThen(
                  options.holdGateOpen === undefined
                    ? Effect.void
                    : Deferred.await(options.holdGateOpen),
                ),
              ),
            };
          }),
          () => Effect.sync(() => gateEvents.push("close")),
        ),
    }),
    Layer.succeed(
      NetService.NetService,
      NetService.NetService.of({
        canListenOnHost: () => Effect.succeed(true),
        probeListenOnHost: () => Effect.succeed(true),
        isPortAvailableOnLoopback: () => Effect.succeed(true),
        hasListenerOnHost: () => Effect.succeed(false),
        reserveLoopbackPort: () => Effect.succeed(MAIN_TUNNEL_PORT),
        findAvailablePort: (preferred) => Effect.succeed(preferred),
      }),
    ),
    DesktopAppSettings.layerTest({
      ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
      localEnvironmentEnabled: options.localEnvironmentEnabled ?? true,
    }),
    Layer.mock(DesktopServerExposure.DesktopServerExposure, {
      backendConfig: Effect.succeed({
        port: BACKEND_PORT,
        bindHost: "127.0.0.1",
        httpBaseUrl: new URL(`http://127.0.0.1:${BACKEND_PORT}`),
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      }),
    }),
    environmentLayer,
    Logger.layer(
      [
        Logger.make(({ logLevel, message }) => {
          logs.push({ level: logLevel, message });
        }),
      ],
      { mergeWithExisting: false },
    ),
  );

  return {
    layer: SshLinkRoutes.layer.pipe(Layer.provideMerge(dependencies)),
    spawned,
    spawnTimes,
    spawns,
    spawnRequests,
    kills,
    localProbes,
    listenerChecks,
    gateOpens,
    gateBackendPorts,
    gateEvents,
    checkArgs,
    answers,
    logs,
    events,
    attemptEvents,
    files,
    tempDirectories,
  };
});

const routeIn = (state: SshLinkRoutesState, key = ROUTE_KEY) =>
  state.routes.find((route) => route.key === key);

const awaitRoute = (
  routes: SshLinkRoutes.SshLinkRoutes["Service"],
  predicate: (route: SshLinkRoute | undefined) => boolean,
  key = ROUTE_KEY,
) =>
  routes.changes.pipe(
    Stream.map((state) => routeIn(state, key)),
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
  );

// Readiness reads HTTP bodies, which settle on the event loop rather than on the TestClock, so
// virtual time keeps moving in small steps while the test awaits the milestone, as a wall clock would.
const whileTimePasses = <A, E, R>(milestone: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(milestone, Effect.forever(TestClock.adjust(Duration.millis(100))));

const sshOptions = (args: ReadonlyArray<string>) =>
  args.filter((_, index) => args[index - 1] === "-o");

const persistedRoute = (files: ReadonlyMap<string, string>) => {
  const document = JSON.parse(files.get(ROUTES_FILE) ?? "{}");
  return document.routes?.[ROUTE_KEY];
};

type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const withRoutes = <A, E, R>(
  harness: Harness,
  use: (routes: SshLinkRoutes.SshLinkRoutes["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    return yield* use(yield* SshLinkRoutes.SshLinkRoutes);
  }).pipe(Effect.provide(harness.layer));

describe("SshLinkRoutes", () => {
  it.effect("starts one batch-mode ssh child forwarding both ways on the persisted ports", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const child = yield* Queue.take(harness.spawns);
          const options = sshOptions(child.args);
          assert.include(options, "BatchMode=yes");
          assert.include(options, "ControlMaster=yes");
          assert.include(options, `ControlPath=${[...harness.tempDirectories][0]}/m`);
          assert.include(options, "ControlPersist=no");
          assert.include(options, "ExitOnForwardFailure=no");
          assert.isFalse(child.args.some((arg) => arg.includes("ClearAllForwardings")));
          assert.include(child.args, "-N");
          assert.equal(
            valueAfter(child.args, "-L"),
            `127.0.0.1:${LOCAL_PORT}:127.0.0.1:${REMOTE_SERVER_PORT}`,
          );
          assert.equal(
            valueAfter(child.args, "-R"),
            `127.0.0.1:${REMOTE_PORT}:127.0.0.1:${GATE_PORT}`,
          );
          assert.deepEqual(child.args.slice(-2), ["--", "julius@devbox"]);
          assert.deepEqual(harness.gateBackendPorts, [BACKEND_PORT]);
          assert.notInclude(child.envKeys, "SSH_ASKPASS");
          assert.notInclude(child.envKeys, "T3_SSH_AUTH_SECRET");
        }),
      );
    }),
  );

  it.effect("reports ready only once the local forward serves the main tunnel's environment", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      harness.answers.set(LOCAL_PORT, "some-other-environment");
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          yield* Queue.take(harness.spawns);
          yield* whileTimePasses(
            Effect.all(Array.from({ length: 3 }, () => Queue.take(harness.localProbes))),
          );
          assert.equal(routeIn(yield* routes.state)?.status, "starting");

          harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
          const ready = yield* whileTimePasses(
            awaitRoute(routes, (route) => route?.status === "ready"),
          );
          assert.equal(ready?.localPort, LOCAL_PORT);
          assert.equal(harness.spawned.length, 1);
        }),
      );
    }),
  );

  it.effect("moves, persists and restarts on the remote port when ssh says it is taken", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        script: (index) =>
          index === 0
            ? {
                stderr: `Warning: remote port forwarding failed for listen port ${REMOTE_PORT}\r\n`,
              }
            : {},
      });
      harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          const statuses: string[] = [];
          yield* routes.changes.pipe(
            Stream.runForEach((state) =>
              Effect.sync(() => {
                const route = routeIn(state);
                if (route !== undefined) statuses.push(route.status);
              }),
            ),
            Effect.forkChild,
          );
          yield* routes.ensure(bootstrapFor());
          const first = yield* Queue.take(harness.spawns);
          const second = yield* whileTimePasses(
            Effect.raceFirst(
              Queue.take(harness.spawns),
              awaitRoute(routes, (route) => route?.status === "ready").pipe(
                Effect.andThen(Effect.die("reported ready while ssh refused the remote port")),
              ),
            ),
          );

          assert.isTrue(yield* Deferred.isDone(first.killed));
          assert.notInclude(statuses, "ready");
          assert.equal(
            valueAfter(second.args, "-R"),
            `127.0.0.1:${REMOTE_PORT + 1}:127.0.0.1:${GATE_PORT}`,
          );
          assert.equal(valueAfter(second.args, "-L"), valueAfter(first.args, "-L"));
          assert.deepEqual(persistedRoute(harness.files), {
            localPort: LOCAL_PORT,
            remotePort: REMOTE_PORT + 1,
            previousLocalPorts: [],
            previousRemotePorts: [REMOTE_PORT],
          });
          const route = routeIn(yield* routes.state);
          assert.equal(route?.remotePort, REMOTE_PORT + 1);
          assert.deepEqual(route?.previousRemotePorts, [REMOTE_PORT]);
        }),
      );
    }),
  );

  it.effect("moves, persists and restarts on the local port when ssh cannot bind it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        script: (index) =>
          index === 0
            ? { stderr: `bind [127.0.0.1]:${LOCAL_PORT}: Address already in use\r\n` }
            : {},
      });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const first = yield* Queue.take(harness.spawns);
          const second = yield* whileTimePasses(Queue.take(harness.spawns));

          assert.isTrue(yield* Deferred.isDone(first.killed));
          assert.equal(
            valueAfter(second.args, "-L"),
            `127.0.0.1:${LOCAL_PORT + 1}:127.0.0.1:${REMOTE_SERVER_PORT}`,
          );
          assert.equal(valueAfter(second.args, "-R"), valueAfter(first.args, "-R"));
          assert.deepEqual(persistedRoute(harness.files), {
            localPort: LOCAL_PORT + 1,
            remotePort: REMOTE_PORT,
            previousLocalPorts: [LOCAL_PORT],
            previousRemotePorts: [],
          });
          assert.deepEqual(routeIn(yield* routes.state)?.previousLocalPorts, [LOCAL_PORT]);
        }),
      );
    }),
  );

  it.effect("ignores forward failures that name some other listener", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        script: () => ({
          stderr:
            "Warning: remote port forwarding failed for listen path /home/julius/.t3/bridge.sock\r\n" +
            "Warning: remote port forwarding failed for listen port 52698\r\n" +
            "bind [127.0.0.1]:8080: Address already in use\r\n",
        }),
      });
      harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const ready = yield* whileTimePasses(
            awaitRoute(routes, (route) => route?.status === "ready"),
          );
          assert.equal(ready?.localPort, LOCAL_PORT);
          assert.equal(ready?.remotePort, REMOTE_PORT);
          assert.equal(harness.spawned.length, 1);
        }),
      );
    }),
  );

  it.effect.each([
    { listeners: "wildcard", outcome: "unavailable", reason: "exposed", diagnostics: {} },
    { listeners: "loopback", outcome: "ready", reason: null, diagnostics: {} },
    {
      listeners: "other ports",
      outcome: "unavailable",
      reason: "unverified",
      diagnostics: { cause: "no-listener" },
    },
    {
      listeners: "exec failed",
      outcome: "unavailable",
      reason: "unverified",
      diagnostics: { cause: "exit", exitCode: 255 },
    },
  ] as const)(
    "checks the remote host's listeners before ready ($listeners: $outcome $reason)",
    ({ listeners, outcome, reason, diagnostics }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          remoteListeners: (remotePort) =>
            listeners === "wildcard"
              ? wildcardListener(remotePort)
              : listeners === "loopback"
                ? loopbackListener(remotePort)
                : listeners === "other ports"
                  ? loopbackListener(remotePort + 1)
                  : null,
        });
        harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
        yield* withRoutes(harness, (routes) =>
          Effect.gen(function* () {
            const statuses: string[] = [];
            yield* routes.changes.pipe(
              Stream.runForEach((state) =>
                Effect.sync(() => {
                  const route = routeIn(state);
                  if (route !== undefined) statuses.push(route.status);
                }),
              ),
              Effect.forkChild,
            );
            yield* routes.ensure(bootstrapFor());
            const child = yield* Queue.take(harness.spawns);
            const route = yield* whileTimePasses(
              awaitRoute(routes, (entry) => entry?.status === outcome),
            );
            assert.equal(yield* Queue.take(harness.listenerChecks), REMOTE_PORT);
            if (reason === null) {
              assert.isFalse(yield* Deferred.isDone(child.killed));
              assert.deepEqual(harness.gateEvents, ["make", "open:checks=1"]);
              return;
            }
            assert.deepEqual(harness.gateEvents, ["make", "close"]);
            assert.equal(route?.status === "unavailable" ? route.reason : null, reason);
            assert.isTrue(yield* Deferred.isDone(child.killed));
            assert.notInclude(statuses, "ready");
            assert.isTrue(
              harness.logs.some(
                ({ level, message }) =>
                  level === "Warn" &&
                  Array.isArray(message) &&
                  message[0] === `ssh.linkRoute.${reason}` &&
                  JSON.stringify(message[1]) ===
                    JSON.stringify({
                      routeKey: ROUTE_KEY,
                      remotePort: REMOTE_PORT,
                      ...diagnostics,
                    }),
              ),
            );

            yield* TestClock.adjust(Duration.minutes(10));
            assert.equal(harness.spawned.length, 1);
            yield* routes.ensure(bootstrapFor());
            yield* Queue.take(harness.spawns);
          }),
        );
      }),
  );

  it.effect("opens the reverse-forward gate once, after the listener check and before ready", () =>
    Effect.gen(function* () {
      const holdGateOpen = yield* Deferred.make<void>();
      const harness = yield* makeHarness({ holdGateOpen });
      harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          yield* Queue.take(harness.spawns);
          yield* whileTimePasses(Queue.take(harness.gateOpens));
          assert.deepEqual(harness.gateEvents, ["make", "open:checks=1"]);
          assert.equal(routeIn(yield* routes.state)?.status, "starting");

          yield* Deferred.succeed(holdGateOpen, undefined);
          yield* awaitRoute(routes, (route) => route?.status === "ready");
          yield* TestClock.adjust(Duration.minutes(2));
          yield* routes.revalidate;
          assert.deepEqual(harness.gateEvents, ["make", "open:checks=1"]);
          assert.equal(routeIn(yield* routes.state)?.status, "ready");
          const controlPath = `ControlPath=${[...harness.tempDirectories][0]}/m`;
          assert.deepEqual(
            harness.checkArgs.map((args) => sshOptions(args).includes(controlPath)),
            [true, true],
          );
        }),
      );
    }),
  );

  it.effect("never opens the gate of an attempt whose local forward never comes up", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const first = yield* Queue.take(harness.spawns);
          yield* whileTimePasses(Queue.take(harness.spawns));
          assert.isTrue(yield* Deferred.isDone(first.killed));
          assert.deepEqual(harness.gateEvents, ["make", "close", "make"]);
          assert.lengthOf(harness.checkArgs, 0);
          assert.deepEqual(harness.attemptEvents, [
            "mkdtemp:/tmp/t3-ssh-0",
            "kill:0",
            "rmdir:/tmp/t3-ssh-0",
            "mkdtemp:/tmp/t3-ssh-1",
          ]);
        }),
      );
    }),
  );

  it.effect(
    "runs the listener check as a batch-mode exec over the route's own control socket",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
        yield* withRoutes(harness, (routes) =>
          Effect.gen(function* () {
            yield* routes.ensure(bootstrapFor());
            const child = yield* Queue.take(harness.spawns);
            yield* whileTimePasses(awaitRoute(routes, (route) => route?.status === "ready"));
            assert.equal(harness.checkArgs.length, 1);
            const args = harness.checkArgs[0] ?? [];
            const options = sshOptions(args);
            const controlPath = sshOptions(child.args).find((option) =>
              option.startsWith("ControlPath="),
            );
            assert.equal(controlPath, `ControlPath=${[...harness.tempDirectories][0]}/m`);
            assert.include(options, "BatchMode=yes");
            assert.include(options, "ClearAllForwardings=yes");
            assert.include(options, "ControlMaster=no");
            assert.include(options, controlPath);
            assert.include(options, "ProxyCommand=false");
            assert.notInclude(args, "-L");
            assert.notInclude(args, "-R");
            assert.deepEqual(args.slice(-3, -1), ["--", "julius@devbox"]);
            assert.include(args.at(-1), "ss -Hltn");
            assert.include(args.at(-1), "netstat -an");
          }),
        );
      }),
  );

  it.effect.each([
    { now: "wildcard", reason: "exposed" },
    { now: "exec failed", reason: "unverified" },
  ] as const)(
    "revalidate stops a ready route whose listener check now fails ($reason) and leaves it stopped",
    ({ now, reason }) =>
      Effect.gen(function* () {
        let listeners: (remotePort: number) => string | null = loopbackListener;
        const harness = yield* makeHarness({ remoteListeners: (port) => listeners(port) });
        harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
        yield* withRoutes(harness, (routes) =>
          Effect.gen(function* () {
            yield* routes.ensure(bootstrapFor());
            const child = yield* Queue.take(harness.spawns);
            yield* whileTimePasses(awaitRoute(routes, (route) => route?.status === "ready"));

            listeners = now === "wildcard" ? wildcardListener : () => null;
            yield* routes.revalidate;
            assert.isTrue(yield* Deferred.isDone(child.killed));
            const route = routeIn(yield* routes.state);
            assert.equal(route?.status === "unavailable" ? route.reason : null, reason);

            yield* routes.revalidate;
            yield* routes.revalidate;
            yield* TestClock.adjust(Duration.minutes(10));
            assert.equal(harness.spawned.length, 1);
            assert.equal(routeIn(yield* routes.state)?.status, "unavailable");
          }),
        );
      }),
  );

  it.effect("revalidate leaves alone the attempt that replaced the one it was probing", () =>
    Effect.gen(function* () {
      let listeners: (remotePort: number) => string | null = loopbackListener;
      let holdProbe: Deferred.Deferred<void> | undefined;
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        remoteListeners: (port) => listeners(port),
        beforeLocalProbe: () =>
          holdProbe === undefined
            ? Effect.void
            : Deferred.succeed(probeStarted, undefined).pipe(
                Effect.andThen(Deferred.await(holdProbe)),
              ),
      });
      harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const first = yield* Queue.take(harness.spawns);
          yield* whileTimePasses(awaitRoute(routes, (route) => route?.status === "ready"));

          const releaseProbe = yield* Deferred.make<void>();
          holdProbe = releaseProbe;
          const revalidating = yield* routes.revalidate.pipe(Effect.forkChild);
          yield* Deferred.await(probeStarted);
          holdProbe = undefined;
          yield* first.exit(255);
          const replacement = yield* whileTimePasses(Queue.take(harness.spawns));
          // The replacement's master socket is not up yet, so a check over it cannot succeed.
          listeners = () => null;
          yield* Deferred.succeed(releaseProbe, undefined);
          yield* Fiber.join(revalidating);
          assert.isFalse(yield* Deferred.isDone(replacement.killed));
          assert.isFalse(
            harness.logs.some(
              ({ message }) => Array.isArray(message) && message[0] === "ssh.linkRoute.unverified",
            ),
          );

          listeners = loopbackListener;
          yield* whileTimePasses(awaitRoute(routes, (route) => route?.status === "ready"));
          assert.isFalse(yield* Deferred.isDone(replacement.killed));
          assert.equal(harness.spawned.length, 2);
        }),
      );
    }),
  );

  it.effect("gives up with reason auth and retries only on the next ensure", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        script: () => ({
          stderr: "julius@devbox.internal: Permission denied (publickey).\r\n",
          exitCode: 255,
        }),
      });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const route = yield* awaitRoute(routes, (entry) => entry?.status === "unavailable");
          assert.equal(route?.status === "unavailable" ? route.reason : null, "auth");

          yield* TestClock.adjust(Duration.minutes(10));
          assert.equal(harness.spawned.length, 1);

          yield* routes.ensure(bootstrapFor());
          yield* Queue.take(harness.spawns);
          yield* Queue.take(harness.spawns);
          assert.equal(harness.spawned.length, 2);
        }),
      );
    }),
  );

  it.effect("restarts an exited child after 1, 2, 4 and 8 s, then stays unavailable", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ script: () => ({ exitCode: 255 }) });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          yield* Queue.take(harness.kills);
          for (const [index, delayMs] of [1_000, 2_000, 4_000, 8_000].entries()) {
            yield* TestClock.adjust(Duration.millis(delayMs - 1));
            assert.equal(harness.spawned.length, index + 1, `no restart before ${delayMs} ms`);
            yield* TestClock.adjust(Duration.millis(1));
            assert.equal(harness.spawned.length, index + 2, `a restart after ${delayMs} ms`);
            yield* Queue.take(harness.kills);
          }
          const route = yield* awaitRoute(routes, (entry) => entry?.status === "unavailable");
          assert.equal(route?.status === "unavailable" ? route.reason : null, "exited");

          yield* TestClock.adjust(Duration.minutes(10));
          assert.equal(harness.spawned.length, 5);
          assert.deepEqual(harness.spawnTimes, [0, 1_000, 3_000, 7_000, 15_000]);
        }),
      );
    }),
  );

  it.effect("gives up on a route that drops right after it comes up, five times over", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          for (const _attempt of [1, 2, 3, 4, 5]) {
            const child = yield* whileTimePasses(Queue.take(harness.spawns));
            yield* whileTimePasses(awaitRoute(routes, (route) => route?.status === "ready"));
            yield* child.exit(255);
          }
          const route = yield* whileTimePasses(
            awaitRoute(routes, (entry) => entry?.status === "unavailable"),
          );
          assert.equal(route?.status === "unavailable" ? route.reason : null, "exited");
          yield* TestClock.adjust(Duration.minutes(10));
          assert.equal(harness.spawned.length, 5);
        }),
      );
    }),
  );

  it.effect.each([
    { readyFor: Duration.seconds(59), outcome: "gave up" },
    { readyFor: Duration.seconds(60), outcome: "restarted" },
  ])(
    "resets the failure count only after a route stays ready for 60 s ($outcome)",
    ({ readyFor, outcome }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
        yield* withRoutes(harness, (routes) =>
          Effect.gen(function* () {
            yield* routes.ensure(bootstrapFor());
            for (const _attempt of [1, 2, 3, 4]) {
              const child = yield* whileTimePasses(Queue.take(harness.spawns));
              yield* whileTimePasses(awaitRoute(routes, (route) => route?.status === "ready"));
              yield* child.exit(255);
            }
            const fifth = yield* whileTimePasses(Queue.take(harness.spawns));
            yield* whileTimePasses(awaitRoute(routes, (route) => route?.status === "ready"));
            yield* TestClock.adjust(readyFor);
            yield* fifth.exit(255);
            const result = yield* whileTimePasses(
              Effect.raceFirst(
                Queue.take(harness.spawns).pipe(Effect.as("restarted")),
                awaitRoute(routes, (route) => route?.status === "unavailable").pipe(
                  Effect.as("gave up"),
                ),
              ),
            );
            assert.equal(result, outcome);
          }),
        );
      }),
  );

  it.effect.each([
    { name: "stop", run: (routes: SshLinkRoutes.SshLinkRoutes["Service"]) => routes.stop(TARGET) },
    { name: "stopAll", run: (routes: SshLinkRoutes.SshLinkRoutes["Service"]) => routes.stopAll },
    {
      name: "setEnabled(false)",
      run: (routes: SshLinkRoutes.SshLinkRoutes["Service"]) => routes.setEnabled(false),
    },
  ])("kills the route child on $name", ({ name, run }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const child = yield* Queue.take(harness.spawns);
          yield* run(routes);
          assert.isTrue(yield* Deferred.isDone(child.killed));
          const route = routeIn(yield* routes.state);
          if (name === "setEnabled(false)") {
            assert.equal(route?.status === "unavailable" ? route.reason : null, "disabled");
          } else {
            assert.isUndefined(route);
          }
        }),
      );
    }),
  );

  it.effect("ends with no child when stop arrives while the start is still spawning", () =>
    Effect.gen(function* () {
      const spawnGate = yield* Deferred.make<void>();
      const harness = yield* makeHarness({ spawnGate });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          yield* Queue.take(harness.spawnRequests);
          const stopping = yield* Effect.forkChild(routes.stop(TARGET));
          yield* Deferred.succeed(spawnGate, undefined);
          yield* Fiber.join(stopping);
          const child = yield* Queue.take(harness.spawns);
          assert.isTrue(yield* Deferred.isDone(child.killed));
          assert.isUndefined(routeIn(yield* routes.state));
          yield* TestClock.adjust(Duration.minutes(10));
          assert.equal(harness.spawned.length, 1);
        }),
      );
    }),
  );

  it.effect("starts one child for two concurrent ensures of the same target", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* Effect.all([routes.ensure(bootstrapFor()), routes.ensure(bootstrapFor())], {
            concurrency: "unbounded",
          });
          yield* whileTimePasses(awaitRoute(routes, (route) => route?.status === "ready"));
          assert.equal(harness.spawned.length, 1);
          assert.isFalse(yield* Deferred.isDone(harness.spawned[0]!.killed));
        }),
      );
    }),
  );

  it.effect("stops the route when ensure arrives without a remote port, and creates none", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const { remotePort: _remotePort, ...withoutRemotePort } = bootstrapFor();
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const child = yield* Queue.take(harness.spawns);
          yield* routes.ensure(withoutRemotePort);
          yield* Deferred.await(child.killed);
          assert.isUndefined(yield* awaitRoute(routes, (route) => route === undefined));

          const state = yield* routes.setEnabled(false);
          assert.deepEqual(state.routes, []);
          assert.equal(harness.spawned.length, 1);
        }),
      );
    }),
  );

  it.effect("re-enabling starts routes only for targets that are still connected", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor(TARGET));
          yield* routes.ensure(bootstrapFor(OTHER_TARGET));
          yield* Queue.take(harness.spawns);
          yield* Queue.take(harness.spawns);
          yield* routes.stop(TARGET);
          yield* routes.setEnabled(false);
          const state = yield* routes.setEnabled(true);
          assert.deepEqual(
            state.routes.map((route) => route.key),
            [OTHER_ROUTE_KEY],
          );
          const restarted = yield* Queue.take(harness.spawns);
          assert.equal(valueAfter(restarted.args, "-L"), "127.0.0.1:47001:127.0.0.1:3773");
          assert.equal(harness.spawned.length, 3);
        }),
      );
    }),
  );

  it.effect("runs concurrent toggles one whole transaction at a time, so the last one wins", () =>
    Effect.gen(function* () {
      const disableWriting = yield* Queue.unbounded<void>();
      const enableRequested = yield* Queue.unbounded<void>();
      const releaseDisableWrite = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        beforeWrite: (data) =>
          JSON.parse(data).enabled === false
            ? Queue.offer(disableWriting, undefined).pipe(
                Effect.andThen(Deferred.await(releaseDisableWrite)),
              )
            : Effect.void,
      });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          yield* Queue.take(harness.spawns);
          const disabling = yield* Effect.forkChild(routes.setEnabled(false));
          yield* Queue.take(disableWriting);
          const enabling = yield* Effect.forkChild(
            Queue.offer(enableRequested, undefined).pipe(Effect.andThen(routes.setEnabled(true))),
          );
          yield* Queue.take(enableRequested);
          yield* Deferred.succeed(releaseDisableWrite, undefined);
          yield* Fiber.join(disabling);
          const state = yield* Fiber.join(enabling);
          yield* Queue.take(harness.spawns);

          assert.deepEqual(harness.events, ["write:enabled=false", "kill:0", "write:enabled=true"]);
          assert.isTrue(state.enabled);
          assert.isTrue((yield* routes.state).enabled);
          assert.isTrue(JSON.parse(harness.files.get(ROUTES_FILE) ?? "{}").enabled);
          assert.equal(routeIn(yield* routes.state)?.status, "starting");
        }),
      );
    }),
  );

  it.effect.each([true, false])(
    "setEnabled(%s) when it is already set writes, stops and publishes nothing",
    (enabled) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          routesFile: JSON.stringify({ ...JSON.parse(SEEDED_ROUTES), enabled }),
        });
        yield* withRoutes(harness, (routes) =>
          Effect.gen(function* () {
            yield* routes.ensure(bootstrapFor());
            yield* awaitRoute(routes, (route) => route !== undefined);
            if (enabled) yield* Queue.take(harness.spawns);
            const before = yield* routes.state;

            assert.strictEqual(yield* routes.setEnabled(enabled), before);
            assert.strictEqual(yield* routes.state, before);
            assert.deepEqual(harness.events, []);
          }),
        );
      }),
  );

  it.effect.each([
    { enabledBefore: true, requested: false },
    { enabledBefore: false, requested: true },
  ])(
    "setEnabled($requested) fails when the flag cannot be saved and leaves routes off",
    ({ enabledBefore, requested }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          routesFile: JSON.stringify({ ...JSON.parse(SEEDED_ROUTES), enabled: enabledBefore }),
          beforeWrite: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "writeFileString",
                pathOrDescriptor: ROUTES_FILE,
              }),
            ),
        });
        yield* withRoutes(harness, (routes) =>
          Effect.gen(function* () {
            yield* routes.ensure(bootstrapFor());
            yield* awaitRoute(routes, (route) => route !== undefined);
            if (enabledBefore) yield* Queue.take(harness.spawns);

            const error = yield* Effect.flip(routes.setEnabled(requested));
            assert.equal(error._tag, "PlatformError");
            const state = yield* routes.state;
            assert.isFalse(state.enabled);
            const route = routeIn(state);
            assert.equal(route?.status === "unavailable" ? route.reason : null, "disabled");
            for (const child of harness.spawned) {
              assert.isTrue(yield* Deferred.isDone(child.killed));
            }
            assert.equal(JSON.parse(harness.files.get(ROUTES_FILE) ?? "{}").enabled, enabledBefore);
          }),
        );
      }),
  );

  it.effect("retrying a disable whose save failed writes it, so the next launch stays off", () =>
    Effect.gen(function* () {
      let writable = false;
      const harness = yield* makeHarness({
        beforeWrite: () =>
          writable
            ? Effect.void
            : Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "writeFileString",
                  pathOrDescriptor: ROUTES_FILE,
                }),
              ),
      });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const child = yield* Queue.take(harness.spawns);

          const error = yield* Effect.flip(routes.setEnabled(false));
          assert.equal(error._tag, "PlatformError");
          assert.isTrue(yield* Deferred.isDone(child.killed));
          assert.isTrue(JSON.parse(harness.files.get(ROUTES_FILE) ?? "{}").enabled);

          writable = true;
          const state = yield* routes.setEnabled(false);
          assert.isFalse(state.enabled);
          assert.isFalse(JSON.parse(harness.files.get(ROUTES_FILE) ?? "{}").enabled);
          assert.equal(harness.spawned.length, 1);
        }),
      );

      const relaunched = yield* makeHarness({
        routesFile: harness.files.get(ROUTES_FILE) ?? SEEDED_ROUTES,
      });
      yield* withRoutes(relaunched, (routes) =>
        Effect.gen(function* () {
          assert.isFalse((yield* routes.state).enabled);
        }),
      );
    }),
  );

  it.effect.each([
    { forward: "still answers", restarts: false },
    { forward: "stopped answering", restarts: true },
  ])("revalidate restarts a ready route only when its forward $forward", ({ restarts }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      harness.answers.set(LOCAL_PORT, ENVIRONMENT_ID);
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const child = yield* Queue.take(harness.spawns);
          yield* whileTimePasses(awaitRoute(routes, (route) => route?.status === "ready"));
          if (restarts) harness.answers.delete(LOCAL_PORT);
          yield* routes.revalidate;
          assert.equal(yield* Deferred.isDone(child.killed), restarts);
          if (restarts) {
            yield* Queue.take(harness.spawns);
            assert.equal(harness.spawned.length, 2);
          } else {
            assert.equal(harness.spawned.length, 1);
          }
        }),
      );
    }),
  );

  it.effect("revalidate restarts a route waiting out its backoff without waiting", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        script: (index) => (index === 0 ? { exitCode: 255 } : {}),
      });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          yield* Queue.take(harness.kills);
          yield* routes.revalidate;
          yield* Queue.take(harness.spawns);
          yield* Queue.take(harness.spawns);
          assert.deepEqual(harness.spawnTimes, [0, 0]);
        }),
      );
    }),
  );

  it.effect("kills every route child when the service scope closes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(harness.layer, scope);
      const routes = Context.get(context, SshLinkRoutes.SshLinkRoutes);
      yield* routes.ensure(bootstrapFor(TARGET));
      yield* routes.ensure(bootstrapFor(OTHER_TARGET));
      const first = yield* Queue.take(harness.spawns);
      const second = yield* Queue.take(harness.spawns);
      yield* Scope.close(scope, Exit.void);
      assert.isTrue(yield* Deferred.isDone(first.killed));
      assert.isTrue(yield* Deferred.isDone(second.killed));
      assert.equal(harness.tempDirectories.size, 0);
    }),
  );

  it.effect("lists every wanted target as unavailable/disabled while routes are off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor(TARGET));
          yield* Queue.take(harness.spawns);
          yield* routes.setEnabled(false);
          yield* routes.ensure(bootstrapFor(OTHER_TARGET));
          const other = yield* awaitRoute(routes, (route) => route !== undefined, OTHER_ROUTE_KEY);
          const state = yield* routes.state;
          assert.isFalse(state.enabled);
          for (const route of [routeIn(state), other]) {
            assert.equal(route?.status, "unavailable");
            assert.equal(route?.status === "unavailable" ? route.reason : null, "disabled");
          }
          assert.equal(harness.spawned.length, 1);
        }),
      );
    }),
  );

  it.effect("loads disabled and warns when the persisted route file is corrupt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ routesFile: "{not json" });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          assert.isFalse((yield* routes.state).enabled);
          assert.isTrue(
            harness.logs.some(
              (log) =>
                log.level === "Warn" &&
                Array.isArray(log.message) &&
                log.message[0] === "ssh.linkRoute.store.unreadable",
            ),
          );
          yield* routes.ensure(bootstrapFor());
          const route = yield* awaitRoute(routes, (entry) => entry !== undefined);
          assert.equal(route?.status === "unavailable" ? route.reason : null, "disabled");
          assert.equal(harness.spawned.length, 0);
        }),
      );
    }),
  );

  it.effect("waits for the local server and starts on the next ensure once it is back", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ localEnvironmentEnabled: false });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          const route = yield* awaitRoute(routes, (entry) => entry !== undefined);
          assert.equal(route?.status === "unavailable" ? route.reason : null, "no-local-server");
          assert.equal(harness.spawned.length, 0);

          const settings = yield* DesktopAppSettings.DesktopAppSettings;
          yield* settings.setLocalEnvironmentEnabled(true);
          yield* routes.ensure(bootstrapFor());
          const child = yield* Queue.take(harness.spawns);
          assert.equal(
            valueAfter(child.args, "-R"),
            `127.0.0.1:${REMOTE_PORT}:127.0.0.1:${GATE_PORT}`,
          );
        }),
      );
    }),
  );

  it.effect("logs only the classified stderr line, never other stderr text", () =>
    Effect.gen(function* () {
      const secret = "proxy-token-8f2c41";
      const harness = yield* makeHarness({
        script: (index) =>
          index === 0
            ? { stderr: `ProxyCommand helper: using ${secret}\r\n`, exitCode: 255 }
            : {
                stderr:
                  `ProxyCommand helper: using ${secret}\r\n` +
                  "julius@devbox.internal: Permission denied (publickey).\r\n",
                exitCode: 255,
              },
      });
      yield* withRoutes(harness, (routes) =>
        Effect.gen(function* () {
          yield* routes.ensure(bootstrapFor());
          yield* Queue.take(harness.kills);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* awaitRoute(routes, (route) => route?.status === "unavailable");

          const warnings = harness.logs
            .filter((log) => log.level === "Warn" && Array.isArray(log.message))
            .map((log) => log.message as ReadonlyArray<unknown>);
          const failed = warnings.find(([event]) => event === "ssh.linkRoute.attempt.failed");
          const gaveUp = warnings.find(([event]) => event === "ssh.linkRoute.gaveUp");
          assert.deepInclude(failed?.[1] as object, {
            attempt: 1,
            exitCode: 255,
            nextDelayMs: 1_000,
            reason: "exited",
            line: null,
          });
          assert.deepInclude(gaveUp?.[1] as object, {
            reason: "auth",
            line: "julius@devbox.internal: Permission denied (publickey).",
          });
          assert.notInclude(JSON.stringify(harness.logs), secret);
        }),
      );
    }),
  );
});
