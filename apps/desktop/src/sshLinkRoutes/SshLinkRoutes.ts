import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
  SshLinkRoute,
  SshLinkRouteReason,
  SshLinkRoutesState,
} from "@t3tools/contracts";
import * as SshAuth from "@t3tools/ssh/auth";
import {
  baseSshArgs,
  buildSshHostSpecEffect,
  resolveSshCommand,
  targetConnectionKey,
} from "@t3tools/ssh/command";
import type { SshInvalidTargetError } from "@t3tools/ssh/errors";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import { REMOTE_LISTENERS_COMMAND, remoteListenerBinds } from "./remoteListenerBinds.ts";
import * as ReverseForwardGate from "./reverseForwardGate.ts";
import { makeSshLinkRoutePortsStore } from "./sshLinkRoutePorts.ts";

const STDERR_TAIL_CHARS = 16_384;
const LOGGED_LINE_MAX_CHARS = 300;
const PROBE_INTERVAL = Duration.millis(500);
const PROBE_TIMEOUT = Duration.seconds(2);
const READY_DEADLINE = Duration.seconds(60);
const SETTLE_WINDOW = Duration.seconds(2);
const HEALTHY_AFTER = Duration.seconds(60);
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
const MAX_CONSECUTIVE_FAILURES = 5;
const KILL_GRACE = Duration.seconds(2);
const LISTENER_CHECK_TIMEOUT = Duration.seconds(10);
// Overflowing output could hide an exposed listener, so it reads as unverified.
const LISTENER_OUTPUT_MAX_CHARS = 1_048_576;

const EnvironmentIdentity = Schema.Struct({ environmentId: Schema.String });

export class SshLinkRoutes extends Context.Service<
  SshLinkRoutes,
  {
    readonly ensure: (bootstrap: DesktopSshEnvironmentBootstrap) => Effect.Effect<void>;
    readonly stop: (target: DesktopSshEnvironmentTarget) => Effect.Effect<void>;
    readonly revalidate: Effect.Effect<void>;
    readonly stopAll: Effect.Effect<void>;
    readonly state: Effect.Effect<SshLinkRoutesState>;
    readonly changes: Stream.Stream<SshLinkRoutesState>;
    readonly setEnabled: (
      enabled: boolean,
    ) => Effect.Effect<SshLinkRoutesState, PlatformError.PlatformError | Schema.SchemaError>;
  }
>()("@t3tools/desktop/sshLinkRoutes/SshLinkRoutes") {}

interface RoutePorts {
  readonly localPort: number;
  readonly remotePort: number;
  readonly previousLocalPorts: ReadonlyArray<number>;
  readonly previousRemotePorts: ReadonlyArray<number>;
}

type RouteStatus =
  | { readonly status: "starting" }
  | { readonly status: "ready" }
  | { readonly status: "unavailable"; readonly reason: SshLinkRouteReason };

interface AttemptFailure {
  readonly reason: Extract<
    SshLinkRouteReason,
    "auth" | "forward-failed" | "exited" | "exposed" | "unverified"
  >;
  readonly move: "local" | "remote" | null;
  readonly exitCode: number | null;
  readonly line: string | null;
}

interface RouteRuntime {
  readonly lock: Semaphore.Semaphore;
  generation: number;
  fiber: Fiber.Fiber<void> | undefined;
  active: boolean;
  backingOff: boolean;
  remoteServerPort: number | undefined;
  readyAttempt: { readonly controlPath: string } | undefined;
}

const stderrLines = (stderr: string) =>
  stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

const loggedLine = (line: string) => line.slice(0, LOGGED_LINE_MAX_CHARS);

type ListenerFailure = Extract<SshLinkRouteReason, "exposed" | "unverified">;

const isFinalReason = (reason: SshLinkRouteReason) =>
  reason === "auth" || reason === "exposed" || reason === "unverified";

// ExitOnForwardFailure=no keeps ssh up when one of its forwards fails; stderr is the only signal.
function forwardFailure(stderr: string, ports: RoutePorts): AttemptFailure | null {
  const lines = stderrLines(stderr);
  const local = lines.find((line) => line.includes(`bind [127.0.0.1]:${ports.localPort}: `));
  if (local !== undefined) {
    return { reason: "forward-failed", move: "local", exitCode: null, line: loggedLine(local) };
  }
  const remotePattern = new RegExp(
    `remote port forwarding failed for listen port ${ports.remotePort}(?!\\d)`,
    "u",
  );
  const remote = lines.find((line) => remotePattern.test(line));
  if (remote !== undefined) {
    return { reason: "forward-failed", move: "remote", exitCode: null, line: loggedLine(remote) };
  }
  return null;
}

function exitFailure(stderr: string, ports: RoutePorts, exitCode: number | null): AttemptFailure {
  const auth = stderrLines(stderr).find((line) => SshAuth.isSshAuthFailure(line));
  if (auth !== undefined) {
    return { reason: "auth", move: null, exitCode, line: loggedLine(auth) };
  }
  const forward = forwardFailure(stderr, ports);
  if (forward !== null) return { ...forward, exitCode };
  return { reason: "exited", move: null, exitCode, line: null };
}

const routeView = (
  key: string,
  target: DesktopSshEnvironmentTarget,
  ports: RoutePorts,
  status: RouteStatus,
): SshLinkRoute => ({
  key,
  target,
  localPort: ports.localPort,
  remotePort: ports.remotePort,
  previousLocalPorts: ports.previousLocalPorts,
  previousRemotePorts: ports.previousRemotePorts,
  ...status,
});

const reasonOf = (route: SshLinkRoute | undefined) =>
  route?.status === "unavailable" ? route.reason : undefined;

const sameRoute = (left: SshLinkRoute | undefined, right: SshLinkRoute) =>
  left !== undefined &&
  left.status === right.status &&
  reasonOf(left) === reasonOf(right) &&
  left.localPort === right.localPort &&
  left.remotePort === right.remotePort &&
  left.previousLocalPorts.join() === right.previousLocalPorts.join() &&
  left.previousRemotePorts.join() === right.previousRemotePorts.join() &&
  targetConnectionKey(left.target) === targetConnectionKey(right.target);

// A saved target may carry the alias as its hostname where the bootstrap carries the resolved one.
const matchesTarget = (
  wanted: DesktopSshEnvironmentTarget,
  requested: DesktopSshEnvironmentTarget,
) =>
  targetConnectionKey(wanted) === targetConnectionKey(requested) ||
  (wanted.alias === requested.alias &&
    wanted.port === requested.port &&
    (requested.username === null || wanted.username === requested.username));

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = yield* Path.Path;
  const exposure = yield* DesktopServerExposure.DesktopServerExposure;
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const reverseForwardGates = yield* ReverseForwardGate.ReverseForwardGates;
  const serviceScope = yield* Scope.Scope;
  const toggleLock = yield* Semaphore.make(1);
  const childEnvironmentContext = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();
  const launcherId = yield* Effect.cached(
    DesktopSshEnvironment.readOrCreateLauncherId(
      path.join(environment.stateDir, "ssh-launcher-id"),
    ).pipe(
      Effect.provide(yield* Effect.context<FileSystem.FileSystem | SecureRandom.SecureRandom>()),
    ),
  );
  const store = yield* makeSshLinkRoutePortsStore({
    filePath: path.join(environment.stateDir, "ssh-link-routes.json"),
    launcherId,
  });
  const stateRef = yield* SubscriptionRef.make<SshLinkRoutesState>({
    enabled: yield* store.enabled,
    routes: [],
  });
  const wanted = new Map<string, DesktopSshEnvironmentBootstrap>();
  const runtimes = new Map<string, RouteRuntime>();

  const runtimeFor = (key: string): RouteRuntime => {
    const existing = runtimes.get(key);
    if (existing !== undefined) return existing;
    const created: RouteRuntime = {
      lock: Semaphore.makeUnsafe(1),
      generation: 0,
      fiber: undefined,
      active: false,
      backingOff: false,
      remoteServerPort: undefined,
      readyAttempt: undefined,
    };
    runtimes.set(key, created);
    return created;
  };

  const publishRoute = Effect.fn("SshLinkRoutes.publishRoute")(function* (
    key: string,
    route: SshLinkRoute | null,
    generation?: number,
  ) {
    const changed = yield* SubscriptionRef.modifySome(stateRef, (state) => {
      if (generation !== undefined && runtimeFor(key).generation !== generation) {
        return [false, Option.none()] as const;
      }
      const previous = state.routes.find((entry) => entry.key === key);
      if (route === null) {
        return previous === undefined
          ? ([false, Option.none()] as const)
          : ([
              true,
              Option.some({ ...state, routes: state.routes.filter((entry) => entry.key !== key) }),
            ] as const);
      }
      if (sameRoute(previous, route)) return [false, Option.none()] as const;
      const routes =
        previous === undefined
          ? [...state.routes, route]
          : state.routes.map((entry) => (entry.key === key ? route : entry));
      const transition =
        previous?.status !== route.status || reasonOf(previous) !== reasonOf(route);
      return [transition, Option.some({ ...state, routes })] as const;
    });
    if (!changed) return;
    yield* Effect.logInfo("ssh.linkRoute.status", {
      routeKey: key,
      localPort: route?.localPort ?? null,
      remotePort: route?.remotePort ?? null,
      status: route?.status ?? "stopped",
      reason: reasonOf(route ?? undefined) ?? null,
    });
  });

  const environmentIdAt = (baseUrl: string) =>
    httpClient.get(`${baseUrl.replace(/\/+$/u, "")}/.well-known/t3/environment`).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(EnvironmentIdentity)),
      Effect.map(({ environmentId }) => Option.some(environmentId)),
      Effect.timeoutOrElse({
        duration: PROBE_TIMEOUT,
        orElse: () => Effect.succeed(Option.none<string>()),
      }),
      Effect.orElseSucceed(() => Option.none<string>()),
    );

  const forwardServesEnvironment = Effect.fn("SshLinkRoutes.probeForward")(function* (
    localPort: number,
    httpBaseUrl: string,
  ) {
    const local = yield* environmentIdAt(`http://127.0.0.1:${localPort}`);
    if (Option.isNone(local)) return false;
    const main = yield* environmentIdAt(httpBaseUrl);
    return Option.isSome(main) && main.value === local.value;
  });

  const sshChildEnvironment = SshAuth.buildSshChildEnvironment({ interactiveAuth: false }).pipe(
    Effect.provide(childEnvironmentContext),
  );

  const remoteListenersOutput = Effect.fnUntraced(function* (
    target: DesktopSshEnvironmentTarget,
    controlPath: string,
  ) {
    const hostSpec = yield* buildSshHostSpecEffect(target);
    const childEnvironment = yield* sshChildEnvironment;
    const sshCommand = yield* resolveSshCommand;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        sshCommand,
        [
          ...baseSshArgs(target, { batchMode: "yes" }),
          // The check must see the route's own host: with the mux socket gone, ProxyCommand=false
          // fails the fallback connection instead of dialing an alias that may resolve elsewhere.
          "-o",
          "ControlMaster=no",
          "-o",
          `ControlPath=${controlPath}`,
          "-o",
          "ProxyCommand=false",
          "--",
          hostSpec,
          REMOTE_LISTENERS_COMMAND,
        ],
        {
          env: childEnvironment,
          extendEnv: true,
          stdin: { stream: Stream.empty, endOnDone: true },
        },
      ),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => "",
            (output, chunk) => (output + chunk).slice(0, LISTENER_OUTPUT_MAX_CHARS + 1),
          ),
        ),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) !== 0) return { stdout: null, cause: "exit", exitCode: Number(exitCode) };
    if (stdout.length > LISTENER_OUTPUT_MAX_CHARS) return { stdout: null, cause: "oversized" };
    return { stdout, cause: "no-listener" };
  }, Effect.scoped);

  // A remote sshd with GatewayPorts yes binds the -R listener on every interface despite the
  // 127.0.0.1 bind address, which would expose this Mac's server to the remote host's network.
  const reverseForwardFailure = Effect.fn("SshLinkRoutes.checkReverseForward")(function* (
    key: string,
    target: DesktopSshEnvironmentTarget,
    remotePort: number,
    controlPath: string,
  ) {
    const output = yield* remoteListenersOutput(target, controlPath).pipe(
      Effect.timeoutOrElse({
        duration: LISTENER_CHECK_TIMEOUT,
        orElse: () => Effect.succeed({ stdout: null, cause: "timeout" }),
      }),
      Effect.catch((error) =>
        Effect.succeed({
          stdout: null,
          cause: "error",
          error: error._tag,
          code: error._tag === "PlatformError" ? error.reason._tag : null,
        }),
      ),
    );
    const binds =
      output.stdout === null ? "unknown" : remoteListenerBinds(output.stdout, remotePort);
    if (binds === "private") return null;
    const failure: ListenerFailure = binds === "exposed" ? "exposed" : "unverified";
    const { stdout: _stdout, ...diagnostics } = output;
    yield* Effect.logWarning(`ssh.linkRoute.${failure}`, {
      routeKey: key,
      remotePort,
      ...(failure === "unverified" ? diagnostics : {}),
    });
    return failure;
  });

  const logSetupFailure =
    (
      key: string,
      category: "resolve-command" | "environment" | "control-path" | "gate" | "spawn",
    ) =>
    (
      error:
        | SshInvalidTargetError
        | PlatformError.PlatformError
        | ReverseForwardGate.ReverseForwardGateError,
    ) =>
      Effect.logWarning("ssh.linkRoute.setupFailed", {
        routeKey: key,
        category,
        error: error._tag,
        code: error._tag === "PlatformError" ? error.reason._tag : null,
        message: loggedLine(error.message),
      });

  const runAttempt = Effect.fn("SshLinkRoutes.attempt")(
    function* (input: {
      readonly key: string;
      readonly target: DesktopSshEnvironmentTarget;
      readonly remoteServerPort: number;
      readonly backendPort: number;
      readonly ports: RoutePorts;
      readonly onReady: Effect.Effect<void>;
      readonly onHealthy: Effect.Effect<void>;
    }) {
      const { ports } = input;
      const hostSpec = yield* buildSshHostSpecEffect(input.target).pipe(
        Effect.tapError(logSetupFailure(input.key, "resolve-command")),
      );
      const childEnvironment = yield* sshChildEnvironment.pipe(
        Effect.tapError(logSetupFailure(input.key, "environment")),
      );
      const sshCommand = yield* resolveSshCommand;
      // `<dir>/m` keeps ssh's socket path, plus its temporary suffix, under macOS's 104-byte limit.
      const controlDirectory = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-ssh-" })
        .pipe(Effect.tapError(logSetupFailure(input.key, "control-path")));
      const controlPath = path.join(controlDirectory, "m");
      // The -R forward lands on this gate, which reaches the backend only once the remote
      // listener has been checked private; until then a GatewayPorts host could expose it.
      const gate = yield* reverseForwardGates
        .make(input.backendPort)
        .pipe(Effect.tapError(logSetupFailure(input.key, "gate")));
      const args = [
        ...baseSshArgs(input.target, { batchMode: "yes", forwardsPorts: true }),
        "-o",
        "ControlMaster=yes",
        "-o",
        `ControlPath=${controlPath}`,
        "-o",
        "ControlPersist=no",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-n",
        "-N",
        "-L",
        `127.0.0.1:${ports.localPort}:127.0.0.1:${input.remoteServerPort}`,
        "-R",
        `127.0.0.1:${ports.remotePort}:127.0.0.1:${gate.port}`,
        "--",
        hostSpec,
      ];
      const child = yield* Effect.acquireRelease(
        spawner
          .spawn(
            ChildProcess.make(sshCommand, args, {
              env: childEnvironment,
              extendEnv: true,
              stdin: { stream: Stream.empty, endOnDone: true },
            }),
          )
          .pipe(Effect.tapError(logSetupFailure(input.key, "spawn"))),
        (handle) =>
          handle.kill({ killSignal: "SIGTERM", forceKillAfter: KILL_GRACE }).pipe(Effect.ignore),
      );
      let stderrTail = "";
      const stderrDrain = yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
          }),
        ),
        Effect.ignore,
        Effect.forkScoped,
      );
      const exited = yield* Effect.all(
        [
          Fiber.join(stderrDrain),
          child.exitCode.pipe(
            Effect.map(Number),
            Effect.orElseSucceed(() => null),
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map(([, exitCode]) => exitFailure(stderrTail, ports, exitCode)),
        Effect.forkScoped,
      );

      const verified = Effect.gen(function* () {
        while (true) {
          const failure = forwardFailure(stderrTail, ports);
          if (failure !== null) return failure;
          const httpBaseUrl = wanted.get(input.key)?.httpBaseUrl;
          if (
            httpBaseUrl !== undefined &&
            (yield* forwardServesEnvironment(ports.localPort, httpBaseUrl))
          ) {
            return null;
          }
          yield* Effect.sleep(PROBE_INTERVAL);
        }
      }).pipe(
        Effect.timeoutOrElse({
          duration: READY_DEADLINE,
          orElse: () =>
            Effect.succeed<AttemptFailure>({
              reason: "forward-failed",
              move: null,
              exitCode: null,
              line: null,
            }),
        }),
      );
      // ssh reports a refused -R after the -L already listens, so ready waits out a settle window.
      const settled = Effect.gen(function* () {
        const failure = yield* verified;
        if (failure !== null) return failure;
        yield* Effect.sleep(SETTLE_WINDOW);
        const settleFailure = forwardFailure(stderrTail, ports);
        if (settleFailure !== null) return settleFailure;
        const listenerFailure = yield* reverseForwardFailure(
          input.key,
          input.target,
          ports.remotePort,
          controlPath,
        );
        return listenerFailure === null
          ? null
          : { reason: listenerFailure, move: null, exitCode: null, line: null };
      });
      const startupFailure = yield* Effect.raceFirst(settled, Fiber.join(exited));
      if (startupFailure !== null) return startupFailure;
      yield* gate.open;
      const runtime = runtimeFor(input.key);
      const attempt = { controlPath };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          runtime.readyAttempt = attempt;
        }),
        () =>
          Effect.sync(() => {
            if (runtime.readyAttempt === attempt) runtime.readyAttempt = undefined;
          }),
      );
      yield* input.onReady;
      yield* Effect.sleep(HEALTHY_AFTER).pipe(Effect.andThen(input.onHealthy), Effect.forkScoped);
      return yield* Fiber.join(exited);
    },
    Effect.orElseSucceed((): AttemptFailure => ({
      reason: "exited",
      move: null,
      exitCode: null,
      line: null,
    })),
  );

  const supervise = Effect.fn("SshLinkRoutes.supervise")(
    function* (
      key: string,
      generation: number,
      bootstrap: DesktopSshEnvironmentBootstrap,
      remoteServerPort: number,
    ) {
      const runtime = runtimeFor(key);
      const isCurrent = () => runtime.generation === generation;
      let failures = 0;
      while (isCurrent()) {
        const ports = yield* store.ports(key);
        const backend = yield* exposure.backendConfig;
        const publish = (route: RoutePorts, status: RouteStatus) =>
          publishRoute(key, routeView(key, bootstrap.target, route, status), generation);
        yield* publish(ports, { status: "starting" });
        const failure = yield* runAttempt({
          key,
          target: bootstrap.target,
          remoteServerPort,
          backendPort: backend.port,
          ports,
          onReady: publish(ports, { status: "ready" }),
          onHealthy: Effect.sync(() => {
            failures = 0;
          }),
        }).pipe(Effect.scoped);
        if (!isCurrent()) return;
        const nextPorts =
          failure.move === "local"
            ? yield* store.moveLocalPort(key)
            : failure.move === "remote"
              ? yield* store.moveRemotePort(key)
              : ports;
        failures += 1;
        const logFields = {
          routeKey: key,
          localPort: nextPorts.localPort,
          remotePort: nextPorts.remotePort,
          attempt: failures,
          exitCode: failure.exitCode,
          reason: failure.reason,
          line: failure.line,
        };
        if (isFinalReason(failure.reason) || failures >= MAX_CONSECUTIVE_FAILURES) {
          yield* Effect.logWarning("ssh.linkRoute.gaveUp", { ...logFields, nextDelayMs: null });
          yield* publish(nextPorts, { status: "unavailable", reason: failure.reason });
          return;
        }
        const nextDelayMs = Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), BACKOFF_MAX_MS);
        yield* Effect.logWarning("ssh.linkRoute.attempt.failed", { ...logFields, nextDelayMs });
        yield* publish(nextPorts, { status: "starting" });
        runtime.backingOff = true;
        yield* Effect.sleep(Duration.millis(nextDelayMs)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (isCurrent()) runtime.backingOff = false;
            }),
          ),
        );
      }
    },
    (effect, key, generation) =>
      effect.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            const runtime = runtimeFor(key);
            if (runtime.generation === generation) runtime.active = false;
          }),
        ),
      ),
  );

  const halt = Effect.fnUntraced(function* (runtime: RouteRuntime) {
    runtime.generation += 1;
    runtime.active = false;
    runtime.backingOff = false;
    const fiber = runtime.fiber;
    runtime.fiber = undefined;
    if (fiber !== undefined) yield* Fiber.interrupt(fiber);
  });

  const reconcile = Effect.fn("SshLinkRoutes.reconcile")(function* (
    key: string,
    options: { readonly restart: boolean; readonly ifGeneration?: number },
  ) {
    const runtime = runtimeFor(key);
    yield* runtime.lock.withPermit(
      Effect.gen(function* () {
        if (options.ifGeneration !== undefined && options.ifGeneration !== runtime.generation) {
          return;
        }
        const bootstrap = wanted.get(key);
        const remoteServerPort = bootstrap?.remotePort;
        if (bootstrap === undefined || remoteServerPort === undefined) {
          yield* halt(runtime);
          yield* publishRoute(key, null);
          return;
        }
        const enabled = yield* store.enabled;
        const settings = yield* appSettings.get;
        if (!enabled || !settings.localEnvironmentEnabled) {
          yield* halt(runtime);
          const ports = yield* store.ports(key);
          yield* publishRoute(
            key,
            routeView(key, bootstrap.target, ports, {
              status: "unavailable",
              reason: enabled ? "no-local-server" : "disabled",
            }),
          );
          return;
        }
        if (!options.restart && runtime.active && runtime.remoteServerPort === remoteServerPort) {
          return;
        }
        yield* halt(runtime);
        runtime.active = true;
        runtime.remoteServerPort = remoteServerPort;
        runtime.fiber = yield* supervise(key, runtime.generation, bootstrap, remoteServerPort).pipe(
          Effect.forkIn(serviceScope),
        );
      }),
    );
  });

  const reconcileAll = (keys: ReadonlyArray<string>, options: { readonly restart: boolean }) =>
    Effect.forEach(keys, (key) => reconcile(key, options), {
      concurrency: "unbounded",
      discard: true,
    });

  const stopUnsafe = Effect.fn("SshLinkRoutes.stopUnsafe")(function* (
    key: string,
    generation: number,
    attempt: RouteRuntime["readyAttempt"],
    reason: ListenerFailure,
  ) {
    const runtime = runtimeFor(key);
    yield* runtime.lock.withPermit(
      Effect.gen(function* () {
        const bootstrap = wanted.get(key);
        if (
          runtime.generation !== generation ||
          runtime.readyAttempt !== attempt ||
          bootstrap === undefined
        ) {
          return;
        }
        yield* halt(runtime);
        const ports = yield* store.ports(key);
        yield* publishRoute(
          key,
          routeView(key, bootstrap.target, ports, { status: "unavailable", reason }),
        );
      }),
    );
  });

  const revalidateRoute = Effect.fn("SshLinkRoutes.revalidateRoute")(function* (key: string) {
    const runtime = runtimeFor(key);
    const generation = runtime.generation;
    const attempt = runtime.readyAttempt;
    const route = (yield* SubscriptionRef.get(stateRef)).routes.find((entry) => entry.key === key);
    if (route?.status === "unavailable" && isFinalReason(route.reason)) return;
    const httpBaseUrl = wanted.get(key)?.httpBaseUrl;
    const healthy =
      runtime.active &&
      !runtime.backingOff &&
      (route?.status !== "ready" ||
        (httpBaseUrl !== undefined &&
          (yield* forwardServesEnvironment(route.localPort, httpBaseUrl))));
    if (healthy && route?.status === "ready" && attempt !== undefined) {
      // A replacement attempt may have started during the probe; the supervisor owns that one.
      if (runtime.readyAttempt !== attempt) return;
      const listenerFailure = yield* reverseForwardFailure(
        key,
        route.target,
        route.remotePort,
        attempt.controlPath,
      );
      if (listenerFailure !== null) {
        return yield* stopUnsafe(key, generation, attempt, listenerFailure);
      }
    }
    yield* reconcile(
      key,
      healthy ? { restart: false } : { restart: true, ifGeneration: generation },
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.forEach([...runtimes.values()], halt, { concurrency: "unbounded", discard: true }),
  );

  return SshLinkRoutes.of({
    ensure: Effect.fn("SshLinkRoutes.ensure")(function* (bootstrap) {
      const key = targetConnectionKey(bootstrap.target);
      if (bootstrap.remotePort === undefined) {
        wanted.delete(key);
      } else {
        wanted.set(key, bootstrap);
      }
      yield* reconcile(key, { restart: false }).pipe(Effect.forkIn(serviceScope));
    }),
    stop: Effect.fn("SshLinkRoutes.stop")(function* (target) {
      const keys = new Set([targetConnectionKey(target)]);
      for (const [key, bootstrap] of wanted) {
        if (matchesTarget(bootstrap.target, target)) keys.add(key);
      }
      for (const key of keys) wanted.delete(key);
      yield* reconcileAll([...keys], { restart: false });
    }),
    revalidate: Effect.suspend(() =>
      Effect.forEach([...wanted.keys()], revalidateRoute, {
        concurrency: "unbounded",
        discard: true,
      }),
    ).pipe(Effect.withSpan("SshLinkRoutes.revalidate")),
    stopAll: Effect.suspend(() => {
      const keys = [...runtimes.keys()];
      wanted.clear();
      return reconcileAll(keys, { restart: false });
    }).pipe(Effect.withSpan("SshLinkRoutes.stopAll")),
    state: SubscriptionRef.get(stateRef),
    changes: SubscriptionRef.changes(stateRef),
    setEnabled: Effect.fn("SshLinkRoutes.setEnabled")(
      function* (enabled) {
        if ((yield* store.enabled) === enabled && (yield* store.savedEnabled) === enabled) {
          return yield* SubscriptionRef.get(stateRef);
        }
        const persisted = yield* Effect.exit(store.setEnabled(enabled));
        if ((yield* store.enabled) === enabled) {
          yield* SubscriptionRef.update(stateRef, (state) => ({ ...state, enabled }));
          yield* reconcileAll([...wanted.keys()], { restart: false });
        }
        yield* persisted;
        return yield* SubscriptionRef.get(stateRef);
      },
      (effect) => toggleLock.withPermit(effect),
    ),
  });
});

export const layer = Layer.effect(SshLinkRoutes, make);
