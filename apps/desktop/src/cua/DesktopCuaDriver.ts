import { CuaDriverMcpConfiguration, type DesktopCuaDriverRequest } from "@t3tools/contracts/cua";
import type { DesktopMacPermissionStates } from "@t3tools/contracts/ipc";
import { cuaDriverHostOptions, releaseEmbeddedCuaHost } from "@t3tools/shared/cuaDriverHostOptions";
import type {
  EmbeddedCuaDriverHost,
  EmbeddedDriverConnection,
  EmbeddedDriverHostOptions,
} from "@trycua/cua-driver/embedded";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";

export interface DesktopCuaDriverDependencies {
  readonly loadEmbedded: () => Promise<{
    readonly EmbeddedCuaDriverHost: {
      readonly withOptions: (
        options: EmbeddedDriverHostOptions,
      ) => Pick<EmbeddedCuaDriverHost, "start" | "stop" | "waitForExit" | "uniffiDestroy">;
    };
  }>;
  readonly readMacPermissions: () => Promise<DesktopMacPermissionStates>;
  readonly requestMacPermission: (
    permission: "accessibility" | "screen-recording",
  ) => Promise<void>;
}
const decodeMcpConfiguration = Schema.decodeEffect(CuaDriverMcpConfiguration);

/** A step of hosting the driver failed; the request is then reported unavailable. */
class DesktopCuaDriverHostError extends Schema.TaggedError<DesktopCuaDriverHostError>()(
  "DesktopCuaDriverHostError",
  { step: Schema.String, cause: Schema.Defect() },
) {}
const hostStep = (step: string) => (cause: unknown) =>
  new DesktopCuaDriverHostError({ step, cause });

// The SDK loads its native libraries from the archive's .unpacked sibling
// through our @ubjs/node patch, so a packaged app imports it in place.
const defaultDependencies: DesktopCuaDriverDependencies = {
  loadEmbedded: async () => {
    const module = await import("@trycua/cua-driver/embedded");
    return {
      EmbeddedCuaDriverHost: {
        withOptions: (options) => {
          const host = module.EmbeddedCuaDriverHost.withOptions(options);
          // The generated factory's interface omits the native object's disposal method.
          if (!(host instanceof module.EmbeddedCuaDriverHost)) {
            throw new Error("Cua Driver returned an unexpected host object.");
          }
          return host;
        },
      },
    };
  },
  readMacPermissions: async () =>
    (await import("../permissions/macPermissionStatus.ts")).readMacPermissionStates(),
  requestMacPermission: async (permission) =>
    (await import("../permissions/macPermissionStatus.ts")).requestMacPermission(permission),
};

const MAC_PERMISSION_NAMES = {
  accessibility: "Accessibility",
  screenRecording: "Screen Recording",
} as const;

const joinPermissionNames = (names: readonly string[]) => names.join(" and ");

/** Agent-facing reason Cua Driver cannot start yet, or null when both grants apply to this process. */
function macPermissionRefusal(states: DesktopMacPermissionStates): string | null {
  const keys = ["accessibility", "screenRecording"] as const;
  const denied = keys
    .filter((key) => states[key] === "denied")
    .map((key) => MAC_PERMISSION_NAMES[key]);
  const pending = keys
    .filter((key) => states[key] === "restart-required")
    .map((key) => MAC_PERMISSION_NAMES[key]);
  const sentences = [
    ...(denied.length > 0
      ? [`Computer Use needs ${joinPermissionNames(denied)}. Allow T3 Code in Settings → Computer.`]
      : []),
    ...(pending.length > 0
      ? [
          pending.length > 1
            ? `${joinPermissionNames(pending)} are granted, but macOS applies them only after T3 Code restarts. Restart T3 Code from Settings → Computer.`
            : `${joinPermissionNames(pending)} is granted, but macOS applies it only after T3 Code restarts. Restart T3 Code from Settings → Computer.`,
        ]
      : []),
  ];
  return sentences.length > 0 ? sentences.join(" ") : null;
}

const resolveEmbeddedDriverPath = (
  environment: NodeJS.ProcessEnv,
  desktop: Pick<
    DesktopEnvironment.DesktopEnvironment["Service"],
    "isPackaged" | "platform" | "resourcesPath" | "path"
  >,
): Option.Option<string> =>
  desktop.isPackaged
    ? Option.some(
        desktop.platform === "darwin"
          ? desktop.path.join(desktop.resourcesPath, "cua-driver")
          : desktop.path.join(
              desktop.resourcesPath,
              "cua-driver",
              desktop.platform === "win32" ? "cua-driver.exe" : "cua-driver",
            ),
      )
    : Option.fromNullishOr(environment.T3CODE_CUA_DRIVER_PATH).pipe(
        Option.map((value) => value.trim()),
        Option.filter((value) => value.length > 0),
      );

interface OwnedHost {
  readonly host: Pick<EmbeddedCuaDriverHost, "start" | "stop" | "waitForExit" | "uniffiDestroy">;
  readonly abort: AbortController;
  startPromise?: Promise<EmbeddedDriverConnection>;
  monitorPromise?: Promise<unknown>;
  releasePromise?: Promise<void>;
}

interface HostedDriver {
  readonly owned: OwnedHost;
  readonly connection: EmbeddedDriverConnection;
  requestId: string;
}

export class DesktopCuaDriver extends Context.Service<
  DesktopCuaDriver,
  {
    readonly listen: Effect.Effect<void, never, Scope.Scope>;
    /**
     * Stops the running host so the next agent session starts a fresh one.
     * macOS caches TCC decisions per process, so a driver started before the
     * user granted access keeps seeing the old answer until it restarts.
     */
    readonly restart: Effect.Effect<void>;
  }
>()("@t3tools/desktop/cua/DesktopCuaDriver") {}

export const make = Effect.fn("desktop.cuaDriver.make")(function* (
  dependencyOverrides?: DesktopCuaDriverDependencies,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const dependencies = dependencyOverrides ?? defaultDependencies;
  const publisher = yield* DesktopTelemetryPublisher.DesktopTelemetryPublisher;
  const scope = yield* Scope.Scope;
  const mutex = yield* Semaphore.make(1);
  let active: HostedDriver | undefined;
  const hosts = new Set<OwnedHost>();

  const cleanup = (owned: OwnedHost) =>
    Effect.suspend(() => {
      if (active?.owned === owned) active = undefined;
      if (!owned.releasePromise) {
        owned.abort.abort();
        // A native call may ignore cancellation. Keep its host alive until it
        // settles, then stop it and destroy it exactly once, even after timeout.
        owned.releasePromise = releaseEmbeddedCuaHost({
          host: owned.host,
          startPromise: owned.startPromise,
          monitorPromise: owned.monitorPromise,
          swallowDestroyError: true,
          onReleased: () => {
            hosts.delete(owned);
          },
        });
      }
      return Effect.tryPromise({
        try: () => owned.releasePromise!,
        catch: hostStep("release"),
      }).pipe(Effect.interruptible, Effect.timeout("3 seconds"), Effect.ignoreCause);
    });
  const stop = Effect.suspend(() => {
    const current = [...hosts];
    active = undefined;
    return Effect.forEach(current, cleanup, { concurrency: "unbounded", discard: true });
  });
  const retireNewHosts = Effect.suspend(() => {
    active = undefined;
    return Effect.forEach(
      [...hosts].filter((owned) => !owned.releasePromise),
      cleanup,
      { concurrency: "unbounded", discard: true },
    );
  });
  yield* Effect.addFinalizer(() => retireNewHosts);

  const unavailable = (requestId: string, message: string) =>
    publisher.publishCuaReport({
      version: 1,
      type: "cuaDriverReport",
      requestId,
      status: "unavailable",
      message,
    });
  const handle = Effect.fn("desktop.cuaDriver.handle")(function* (
    request: DesktopCuaDriverRequest,
  ) {
    if (!request.enabled) {
      yield* stop;
      yield* hosts.size === 0
        ? publisher.publishCuaReport({
            version: 1,
            type: "cuaDriverReport",
            requestId: request.requestId,
            status: "stopped",
          })
        : unavailable(
            request.requestId,
            "Cua Driver is still stopping. Wait for it to exit before starting another session.",
          );
      return;
    }
    if (active) {
      active.requestId = request.requestId;
      yield* publisher.publishCuaReport({
        version: 1,
        type: "cuaDriverReport",
        requestId: request.requestId,
        status: "ready",
        mcp: { ...active.connection.mcp, socketPath: active.connection.socketPath },
      });
      return;
    }
    if (hosts.size > 0) {
      yield* unavailable(
        request.requestId,
        "The previous Cua Driver is still stopping. Try a new agent session after it exits.",
      );
      return;
    }
    const binaryPath = resolveEmbeddedDriverPath(process.env, environment);
    if (Option.isNone(binaryPath)) {
      yield* unavailable(
        request.requestId,
        "Cua Driver is not configured for this desktop installation.",
      );
      return;
    }
    if (environment.platform === "darwin") {
      // The driver child inherits T3 Code's grants, so T3 Code's own TCC state decides readiness.
      const permissions = yield* Effect.tryPromise({
        try: dependencies.readMacPermissions,
        catch: hostStep("macos-permissions"),
      });
      const refusal = macPermissionRefusal(permissions);
      if (refusal !== null) {
        // Prompting lists T3 Code in System Settings, so first use still finds the switch to flip.
        yield* Effect.forEach(
          [
            ...(permissions.accessibility === "denied" ? (["accessibility"] as const) : []),
            ...(permissions.screenRecording === "denied" ? (["screen-recording"] as const) : []),
          ],
          (permission) =>
            Effect.tryPromise({
              try: () => dependencies.requestMacPermission(permission),
              catch: hostStep("macos-permission-request"),
            }).pipe(Effect.ignore),
          { discard: true },
        );
        yield* unavailable(request.requestId, refusal);
        return;
      }
    }
    const module = yield* Effect.tryPromise({
      try: dependencies.loadEmbedded,
      catch: hostStep("load-sdk"),
    });
    const owned = yield* Effect.try({
      try: () => {
        const owned: OwnedHost = {
          host: module.EmbeddedCuaDriverHost.withOptions(
            cuaDriverHostOptions(
              binaryPath.value,
              environment.appUserModelId,
              environment.platform,
              process.env,
            ),
          ),
          abort: new AbortController(),
        };
        hosts.add(owned);
        return owned;
      },
      catch: hostStep("create-host"),
    });
    yield* Effect.gen(function* () {
      const connection = yield* Effect.tryPromise({
        try: (signal) => {
          signal.addEventListener("abort", () => owned.abort.abort(), { once: true });
          owned.startPromise = owned.host.start({ signal: owned.abort.signal });
          return owned.startPromise;
        },
        catch: hostStep("start"),
      });
      const mcp = yield* decodeMcpConfiguration({
        ...connection.mcp,
        socketPath: connection.socketPath,
      });
      yield* Effect.try({
        try: () => {
          owned.monitorPromise = owned.host.waitForExit(connection.generation, {
            signal: owned.abort.signal,
          });
          void owned.monitorPromise.catch(() => undefined);
        },
        catch: hostStep("monitor"),
      });
      const hosted: HostedDriver = { owned, connection, requestId: request.requestId };
      active = hosted;
      yield* publisher.publishCuaReport({
        version: 1,
        type: "cuaDriverReport",
        requestId: request.requestId,
        status: "ready",
        mcp,
      });
      yield* Effect.tryPromise({
        try: () => owned.monitorPromise!,
        catch: hostStep("monitor"),
      }).pipe(
        Effect.ignore,
        Effect.andThen(
          mutex.withPermits(1)(
            Effect.suspend(() => {
              if (active !== hosted) return Effect.void;
              active = undefined;
              return cleanup(owned).pipe(
                Effect.andThen(
                  unavailable(
                    hosted.requestId,
                    "Cua Driver exited. A new agent session can try starting it again.",
                  ),
                ),
              );
            }),
          ),
        ),
        Effect.forkIn(scope),
      );
    }).pipe(Effect.onError(() => cleanup(owned)));
  });
  const restart = mutex.withPermits(1)(
    Effect.gen(function* () {
      const requestId = active?.requestId;
      yield* stop;
      if (requestId === undefined) return;
      yield* hosts.size === 0
        ? publisher.publishCuaReport({
            version: 1,
            type: "cuaDriverReport",
            requestId,
            status: "stopped",
          })
        : unavailable(
            requestId,
            "Cua Driver is still stopping. Wait for it to exit before starting another session.",
          );
    }),
  );
  return DesktopCuaDriver.of({
    restart,
    listen: publisher.cuaRequests.pipe(
      Stream.runForEach((request) =>
        mutex.withPermits(1)(
          handle(request).pipe(
            Effect.timeout("30 seconds"),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              () =>
                retireNewHosts.pipe(
                  Effect.andThen(
                    unavailable(
                      request.requestId,
                      "Cua Driver could not start. Check its installation and operating system permissions.",
                    ),
                  ),
                ),
            ),
          ),
        ),
      ),
      Effect.forkScoped,
      Effect.asVoid,
    ),
  });
});

export const layer = Layer.effect(DesktopCuaDriver, make());
