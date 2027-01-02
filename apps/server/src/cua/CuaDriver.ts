import * as NodeModule from "node:module";

import type {
  CuaDriverMcpConfiguration,
  CuaHostStatus,
  CuaInstallStatus,
  DesktopCuaDriverReport,
} from "@t3tools/contracts/cua";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { cuaDriverHostOptions, releaseEmbeddedCuaHost } from "@t3tools/shared/cuaDriverHostOptions";
import type {
  EmbeddedCuaDriverHost,
  EmbeddedDriverConnection,
  EmbeddedDriverHostOptions,
} from "@trycua/cua-driver/embedded";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as CuaDriverInstallation from "./CuaDriverInstallation.ts";
import type { CuaDriverInstallError } from "./CuaDriverInstallation.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ServerSettings from "../serverSettings.ts";

export class CuaDriverBusyError extends Schema.TaggedError<CuaDriverBusyError>()(
  "CuaDriverBusyError",
  {},
) {
  override get message() {
    return "The previous Cua Driver is still stopping.";
  }
}

export class CuaDriverSdkLoadError extends Schema.TaggedError<CuaDriverSdkLoadError>()(
  "CuaDriverSdkLoadError",
  {
    cause: Schema.Unknown,
  },
) {
  override get message() {
    return "Could not load the Cua Driver SDK.";
  }
}

export class CuaDriverHostCreateError extends Schema.TaggedError<CuaDriverHostCreateError>()(
  "CuaDriverHostCreateError",
  {
    binaryPath: Schema.String,
    cause: Schema.Unknown,
  },
) {
  override get message() {
    return "Could not create the Cua Driver host.";
  }
}

export class CuaDriverStopError extends Schema.TaggedError<CuaDriverStopError>()(
  "CuaDriverStopError",
  {
    binaryPath: Schema.String,
    cause: Schema.Unknown,
  },
) {
  override get message() {
    return "Could not stop Cua Driver.";
  }
}

export class CuaDriverStartError extends Schema.TaggedError<CuaDriverStartError>()(
  "CuaDriverStartError",
  {
    binaryPath: Schema.String,
    cause: Schema.Unknown,
  },
) {
  override get message() {
    return "Could not start Cua Driver.";
  }
}

export class CuaDriverExitError extends Schema.TaggedError<CuaDriverExitError>()(
  "CuaDriverExitError",
  {
    binaryPath: Schema.String,
    cause: Schema.Unknown,
  },
) {
  override get message() {
    return "Cua Driver exited unexpectedly.";
  }
}

export class CuaDriverDesktopRequestError extends Schema.TaggedError<CuaDriverDesktopRequestError>()(
  "CuaDriverDesktopRequestError",
  {
    requestId: Schema.String,
    cause: Schema.Unknown,
  },
) {
  override get message() {
    return "Could not request desktop Cua Driver.";
  }
}

export class CuaDriverDesktopStopError extends Schema.TaggedError<CuaDriverDesktopStopError>()(
  "CuaDriverDesktopStopError",
  {
    requestId: Schema.String,
    cause: Schema.Unknown,
  },
) {
  override get message() {
    return "Could not stop desktop Cua Driver.";
  }
}

export class CuaDriverDesktopUnavailableError extends Schema.TaggedError<CuaDriverDesktopUnavailableError>()(
  "CuaDriverDesktopUnavailableError",
  {
    requestId: Schema.String,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message() {
    return this.detail ?? "Desktop Cua Driver is unavailable.";
  }
}

export type CuaDriverError =
  | CuaDriverInstallError
  | CuaDriverBusyError
  | CuaDriverSdkLoadError
  | CuaDriverHostCreateError
  | CuaDriverStopError
  | CuaDriverStartError
  | CuaDriverExitError
  | CuaDriverDesktopRequestError
  | CuaDriverDesktopStopError
  | CuaDriverDesktopUnavailableError;

export class CuaDriver extends Context.Service<
  CuaDriver,
  {
    readonly enabled: Effect.Effect<boolean>;
    readonly acquire: Effect.Effect<Option.Option<CuaDriverMcpConfiguration>>;
    /** Why the last start failed, until a later start succeeds. */
    readonly lastFailure: Effect.Effect<Option.Option<string>>;
    readonly status: Effect.Effect<CuaHostStatus>;
    readonly ensureInstalled: (options?: {
      readonly reinstall?: boolean | undefined;
    }) => Effect.Effect<CuaHostStatus>;
    readonly onStatusChange: (listener: () => void) => () => void;
  }
>()("t3/cua/CuaDriver") {}

export interface CuaDriverInstallControls {
  readonly status: Effect.Effect<CuaInstallStatus>;
  readonly ensureInstalled: (options?: {
    readonly reinstall?: boolean | undefined;
  }) => Effect.Effect<CuaInstallStatus>;
  readonly onStatusChange?: (listener: (status: CuaInstallStatus) => void) => () => void;
}

export interface CuaDriverHost {
  readonly start: Effect.Effect<CuaDriverMcpConfiguration, CuaDriverError>;
  readonly stop: Effect.Effect<void, CuaDriverError>;
  readonly waitForExit: Effect.Effect<void, CuaDriverError>;
}

const START_TIMEOUT = "30 seconds";
const STOP_TIMEOUT = "5 seconds";

/** One environment owns the host; cancelling a session only cancels its wait. */
export const make = Effect.fn("CuaDriver.make")(function* (
  createHost: Effect.Effect<CuaDriverHost, CuaDriverError>,
  installControls?: CuaDriverInstallControls,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const changes = yield* settings.subscribeChanges;
  const enabled = settings.getSettings.pipe(
    Effect.map((value) => value.enableCua),
    Effect.orElseSucceed(() => false),
  );
  const scope = yield* Effect.scope;
  const workers = yield* Scope.fork(scope);
  const mutex = yield* Semaphore.make(1);
  const statusListeners = new Set<() => void>();
  const notifyStatus = () => {
    for (const listener of statusListeners) {
      try {
        listener();
      } catch {
        // Best-effort status listeners.
      }
    }
  };
  if (installControls?.onStatusChange !== undefined) {
    const unsubscribeInstall = installControls.onStatusChange(() => notifyStatus());
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribeInstall));
  }
  type Attempt = {
    readonly ready: Deferred.Deferred<Option.Option<CuaDriverMcpConfiguration>>;
    host?: CuaDriverHost;
    stopped?: boolean;
    /** Message of the typed error that ended this attempt, for the readiness signal. */
    failure?: string;
    /** Set once the host reported its MCP descriptor. */
    running?: boolean;
  };
  let current: Attempt | undefined;
  let closed = false;
  let reinstallingCount = 0;
  let lastFailure: string | undefined;
  let autoInstallFiber: Fiber.Fiber<void, never> | null = null;

  const stop = Effect.fn("CuaDriver.stop")(function* (attempt: Attempt) {
    if (!attempt.host || attempt.stopped) return;
    attempt.stopped = true;
    yield* attempt.host.stop.pipe(
      Effect.interruptible,
      Effect.timeout(STOP_TIMEOUT),
      Effect.catchCause(() => Effect.logWarning("Cua Driver host cleanup did not complete.")),
    );
  });

  const revoke = mutex.withPermits(1)(
    Effect.gen(function* () {
      const previous = current;
      current = undefined;
      lastFailure = undefined;
      const pendingInstall = autoInstallFiber;
      autoInstallFiber = null;
      if (pendingInstall !== null) {
        yield* Fiber.interrupt(pendingInstall).pipe(Effect.ignore);
      }
      if (previous) {
        yield* Deferred.succeed(previous.ready, Option.none());
        yield* stop(previous);
      }
      notifyStatus();
    }),
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
    }).pipe(Effect.andThen(revoke)),
  );
  yield* changes.pipe(
    Stream.map((value) => value.enableCua),
    Stream.changes,
    Stream.runForEach((isEnabled) =>
      isEnabled
        ? Effect.gen(function* () {
            const fiber = yield* Effect.gen(function* () {
              if (installControls !== undefined) {
                yield* installControls.ensureInstalled().pipe(Effect.ignore);
              }
              if (yield* enabled) {
                yield* acquire.pipe(Effect.ignore);
              }
              notifyStatus();
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (autoInstallFiber === fiber) autoInstallFiber = null;
                }),
              ),
              Effect.forkIn(workers),
            );
            autoInstallFiber = fiber;
          })
        : revoke,
    ),
    Effect.forkIn(workers, { startImmediately: true }),
  );

  const launch = Effect.fn("CuaDriver.launch")(
    function* (attempt: Attempt) {
      const rememberFailure = (error: { readonly message: string }) =>
        Effect.sync(() => {
          attempt.failure = error.message;
        });
      // Assign attempt.host uninterruptibly so interrupting right after createHost still stops it.
      const host = yield* Effect.uninterruptibleMask((restore) =>
        restore(createHost.pipe(Effect.tapError(rememberFailure))).pipe(
          Effect.tap((created) =>
            Effect.sync(() => {
              attempt.host = created;
            }),
          ),
        ),
      );
      if (closed || current !== attempt) {
        yield* stop(attempt);
        return;
      }
      const mcp = yield* host.start.pipe(
        Effect.tapError(rememberFailure),
        Effect.timeout(START_TIMEOUT),
      );
      yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          if (closed || current !== attempt || !(yield* enabled)) {
            yield* stop(attempt);
            yield* Deferred.succeed(attempt.ready, Option.none());
            if (current === attempt) current = undefined;
            return;
          }
          lastFailure = undefined;
          attempt.running = true;
          notifyStatus();
          yield* Deferred.succeed(attempt.ready, Option.some(mcp));
        }),
      );
      if (current !== attempt) return;
      yield* host.waitForExit.pipe(
        Effect.catchCause(() =>
          Effect.logWarning("Cua Driver exited unexpectedly; a later session can restart it."),
        ),
      );
      yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          if (current !== attempt) return;
          current = undefined;
          yield* stop(attempt);
          notifyStatus();
        }),
      );
    },
    (effect, attempt) =>
      effect.pipe(
        Effect.catchCause(() =>
          mutex.withPermits(1)(
            Effect.gen(function* () {
              if (current === attempt) {
                current = undefined;
                if (!attempt.running) {
                  lastFailure = attempt.failure ?? "Cua Driver could not start.";
                }
                notifyStatus();
              }
              yield* stop(attempt);
              yield* Deferred.succeed(attempt.ready, Option.none());
              yield* Effect.logWarning(
                "Cua Driver is unavailable; this coding session will continue without computer use.",
              );
            }),
          ),
        ),
      ),
  );

  const acquire = Effect.gen(function* () {
    const attempt = yield* mutex.withPermits(1)(
      Effect.gen(function* () {
        if (closed || reinstallingCount > 0 || !(yield* enabled)) return undefined;
        if (current) return current;
        return yield* Effect.uninterruptible(
          Effect.gen(function* () {
            const next: Attempt = {
              ready: yield* Deferred.make<Option.Option<CuaDriverMcpConfiguration>>(),
            };
            current = next;
            yield* launch(next).pipe(Effect.interruptible, Effect.forkIn(workers));
            return next;
          }),
        );
      }),
    );
    return attempt ? yield* Deferred.await(attempt.ready) : Option.none();
  });

  const platform = yield* HostProcess.Platform;
  const readStatus = Effect.gen(function* () {
    const install = installControls !== undefined ? yield* installControls.status : undefined;
    return {
      platform:
        platform === "darwin" || platform === "linux" || platform === "win32" ? platform : "other",
      running: current?.running === true,
      ...(install !== undefined ? { install } : {}),
      ...(lastFailure === undefined ? {} : { failure: lastFailure }),
    } satisfies CuaHostStatus;
  });

  return CuaDriver.of({
    enabled: enabled,
    acquire,
    lastFailure: Effect.sync(() => Option.fromNullishOr(lastFailure)),
    status: readStatus,
    ensureInstalled: Effect.fn("CuaDriver.ensureInstalled")(function* (options) {
      if (!(yield* enabled)) return yield* readStatus;
      let install: CuaInstallStatus | undefined;
      if (options?.reinstall === true) {
        install = yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            reinstallingCount += 1;
          }),
          () =>
            mutex
              .withPermits(1)(
                Effect.gen(function* () {
                  const previous = current;
                  current = undefined;
                  lastFailure = undefined;
                  if (previous) {
                    yield* Deferred.succeed(previous.ready, Option.none());
                    yield* stop(previous);
                  }
                  notifyStatus();
                }),
              )
              .pipe(
                Effect.andThen(
                  installControls !== undefined
                    ? installControls.ensureInstalled(options)
                    : Effect.undefined,
                ),
              ),
          () =>
            Effect.sync(() => {
              reinstallingCount = Math.max(0, reinstallingCount - 1);
            }),
        );
      } else if (installControls !== undefined) {
        install = yield* installControls.ensureInstalled(options);
      }
      if (yield* enabled) {
        yield* acquire.pipe(Effect.ignore);
      }
      notifyStatus();
      const status = yield* readStatus;
      // A failed reinstall leaves the old driver installed and running, which would read as success.
      return install?.state === "error" ? { ...status, install } : status;
    }),
    onStatusChange: (listener) => {
      statusListeners.add(listener);
      return () => {
        statusListeners.delete(listener);
      };
    },
  });
});

type StandaloneHostModule = {
  readonly EmbeddedCuaDriverHost: {
    readonly withOptions: (
      options: EmbeddedDriverHostOptions,
    ) => Pick<EmbeddedCuaDriverHost, "start" | "stop" | "waitForExit" | "uniffiDestroy">;
  };
};

// A Node single-executable cannot `import()` the external SDK from disk, and the SDK exposes
// only `import` conditions, so find its package on the usual paths and `require` the entry file.
const requireForCuaDriver = NodeModule.createRequire(import.meta.url);

const loadEmbeddedCuaDriver = Effect.fn("CuaDriver.loadEmbeddedSdk")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const lookupPath of requireForCuaDriver.resolve.paths("@trycua/cua-driver") ?? []) {
    const packageDir = path.join(lookupPath, "@trycua", "cua-driver");
    if (
      yield* fs
        .exists(path.join(packageDir, "package.json"))
        .pipe(Effect.orElseSucceed(() => false))
    ) {
      return yield* Effect.try({
        try: () =>
          requireForCuaDriver(path.join(packageDir, "dist", "embedded.js")) as StandaloneHostModule,
        catch: (cause) => new CuaDriverSdkLoadError({ cause }),
      });
    }
  }
  return yield* new CuaDriverSdkLoadError({
    cause: "@trycua/cua-driver is not installed beside this server.",
  });
});

/** A timed-out native cleanup still owns the factory until every call settles. */
export const makeStandaloneHostFactory = Effect.fn("CuaDriver.standaloneHostFactory")(function* (
  resolveBinary: Effect.Effect<string, CuaDriverInstallError>,
  loadEmbedded: Effect.Effect<StandaloneHostModule, CuaDriverSdkLoadError>,
) {
  const platform = yield* HostProcess.Platform;
  const mutex = yield* Semaphore.make(1);
  let occupied = false;
  // Return a lazy acquisition effect so one factory owns all subsequent host attempts.
  return mutex.withPermits(1)(
    Effect.gen(function* () {
      if (occupied) {
        return yield* new CuaDriverBusyError({});
      }
      const binaryPath = yield* resolveBinary;
      const { EmbeddedCuaDriverHost } = yield* loadEmbedded;
      const host = yield* Effect.try({
        try: () =>
          EmbeddedCuaDriverHost.withOptions(
            cuaDriverHostOptions(binaryPath, "com.t3tools.t3code.server", platform, process.env),
          ),
        catch: (cause) => new CuaDriverHostCreateError({ binaryPath, cause }),
      });
      occupied = true;
      // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Stopping the host aborts its start and exit monitor independently of the starting fiber.
      const abort = new AbortController();
      let starting: Promise<EmbeddedDriverConnection> | undefined;
      let monitoring: Promise<unknown> | undefined;
      let releasing: Promise<void> | undefined;
      let retired = false;
      const stop = Effect.tryPromise({
        try: () => {
          if (!releasing) {
            retired = true;
            abort.abort();
            releasing = releaseEmbeddedCuaHost({
              host,
              startPromise: starting,
              monitorPromise: monitoring,
              onReleased: () => {
                occupied = false;
              },
            });
          }
          return releasing;
        },
        catch: (cause) => new CuaDriverStopError({ binaryPath, cause }),
      });
      return {
        start: Effect.tryPromise({
          try: async (signal) => {
            if (retired) throw new Error("Cua Driver start was revoked.");
            signal.addEventListener("abort", () => abort.abort(), { once: true });
            starting ??= (async () => {
              const connection = await host.start({ signal: abort.signal });
              if (retired) throw new Error("Cua Driver start was revoked.");
              monitoring = host.waitForExit(connection.generation, { signal: abort.signal });
              void monitoring.catch(() => undefined);
              return connection;
            })();
            const connection = await starting;
            return { ...connection.mcp, socketPath: connection.socketPath };
          },
          catch: (cause) => new CuaDriverStartError({ binaryPath, cause }),
        }),
        stop,
        waitForExit: Effect.tryPromise({
          try: async () => {
            await monitoring;
          },
          catch: (cause) => new CuaDriverExitError({ binaryPath, cause }),
        }),
      } satisfies CuaDriverHost;
    }),
  );
});

export const makeDesktopHostFactory = Effect.fn("CuaDriver.desktopHostFactory")(function* () {
  const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
  const random = yield* SecureRandom.SecureRandom;
  const pending = new Map<string, Deferred.Deferred<DesktopCuaDriverReport>>();
  const exits = new Map<string, Deferred.Deferred<void>>();
  yield* receiver.cuaReports.pipe(
    Stream.runForEach((report) =>
      Effect.gen(function* () {
        const reply = pending.get(report.requestId);
        if (reply) yield* Deferred.succeed(reply, report);
        if (report.status !== "ready") {
          const exit = exits.get(report.requestId);
          if (exit) yield* Deferred.succeed(exit, undefined);
        }
      }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );

  const reportsClosed = Effect.gen(function* () {
    const health = yield* receiver.subscribeHealth;
    if (health.latest.status === "stopped") return;
    yield* health.changes.pipe(
      Stream.filter((next) => next.status === "stopped"),
      Stream.runHead,
    );
  }).pipe(Effect.scoped);

  // Subscribe once for the service, then allocate a fresh request for each lazy start.
  return Effect.gen(function* () {
    const requestId = yield* random.uuidV4();
    const ready = yield* Deferred.make<DesktopCuaDriverReport>();
    const exit = yield* Deferred.make<void>();
    let requested = false;
    pending.set(requestId, ready);
    exits.set(requestId, exit);
    return {
      start: Effect.gen(function* () {
        requested = true;
        yield* receiver
          .requestCuaDriver(requestId, true)
          .pipe(Effect.mapError((cause) => new CuaDriverDesktopRequestError({ requestId, cause })));
        const reportOption = yield* Deferred.await(ready).pipe(Effect.timeoutOption(START_TIMEOUT));
        if (Option.isNone(reportOption)) {
          return yield* new CuaDriverDesktopUnavailableError({
            requestId,
            detail: "Desktop Cua Driver timed out while starting.",
          });
        }
        const report = reportOption.value;
        if (report.status === "ready") return report.mcp;
        if (report.message)
          yield* Effect.logWarning("Cua Driver host reported unavailable.", {
            message: report.message,
          });
        return yield* new CuaDriverDesktopUnavailableError({
          requestId,
          ...(report.message ? { detail: report.message } : {}),
        });
      }),
      stop: Effect.gen(function* () {
        if (!requested) {
          pending.delete(requestId);
          exits.delete(requestId);
          return;
        }
        const stopId = yield* random.uuidV4();
        const stopped = yield* Deferred.make<DesktopCuaDriverReport>();
        pending.set(stopId, stopped);
        yield* receiver.requestCuaDriver(stopId, false).pipe(
          Effect.mapError((cause) => new CuaDriverDesktopStopError({ requestId: stopId, cause })),
          // A desktop that quits closes its reports before this server stops, and stops the driver
          // itself, so no reply can follow.
          Effect.andThen(Effect.raceFirst(Deferred.await(stopped), reportsClosed)),
          Effect.ensuring(
            Effect.sync(() => {
              pending.delete(stopId);
              pending.delete(requestId);
              exits.delete(requestId);
            }).pipe(Effect.andThen(Deferred.succeed(exit, undefined))),
          ),
        );
      }),
      waitForExit: Deferred.await(exit),
    } satisfies CuaDriverHost;
  });
});

export const layer = Layer.effect(
  CuaDriver,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // The desktop host owns the driver it bundles. Elsewhere an explicit
    // executable wins, then the pinned release T3 downloads on first use.
    if (config.mode === "desktop" && config.desktopTelemetryControlFd !== undefined) {
      return yield* make(yield* makeDesktopHostFactory(), {
        status: Effect.succeed({ state: "bundled" as const }),
        ensureInstalled: () => Effect.succeed({ state: "bundled" as const }),
      });
    }
    // macOS grants Screen Recording and Accessibility to the app that started the driver, so a dev
    // server or benchmark run attaches to one an installed T3 Code already runs.
    const attachedSocket = Option.getOrUndefined(
      yield* Config.String("T3CODE_CUA_DRIVER_SOCKET").pipe(Config.option),
    )?.trim();
    if (attachedSocket) {
      const attached = { state: "installed" as const, detail: attachedSocket };
      return yield* make(
        Effect.succeed({
          start: Effect.succeed({
            command: "cua-driver",
            args: [],
            environment: [],
            socketPath: attachedSocket,
          }),
          stop: Effect.void,
          waitForExit: Effect.never,
        }),
        { status: Effect.succeed(attached), ensureInstalled: () => Effect.succeed(attached) },
      );
    }
    const override = Option.getOrUndefined(
      yield* Config.String("T3CODE_CUA_DRIVER_PATH").pipe(Config.option),
    )?.trim();
    const installation = yield* CuaDriverInstallation.CuaDriverInstallation;
    return yield* make(
      yield* makeStandaloneHostFactory(
        override ? Effect.succeed(override) : installation.executable,
        loadEmbeddedCuaDriver().pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        ),
      ),
      override
        ? {
            status: Effect.succeed({ state: "installed" as const, detail: override }),
            ensureInstalled: () =>
              Effect.succeed({ state: "installed" as const, detail: override }),
          }
        : {
            status: installation.status,
            ensureInstalled: installation.ensureInstalled,
            onStatusChange: installation.onStatusChange,
          },
    );
  }),
).pipe(Layer.provide(CuaDriverInstallation.layer));
