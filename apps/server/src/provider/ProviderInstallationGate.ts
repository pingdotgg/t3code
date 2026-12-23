import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { fileInstallingMarker } from "./providerMaintenanceCommandCoordinator.ts";

interface RunningSession {
  readonly scope: Scope.Scope;
  readonly requestIdleRelease: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
}

// Executions share `room` and an update drains it. A Semaphore lets a smaller request overtake a
// waiting larger one, so an update first holds `turnstile` and new executions queue behind it.
interface InstanceGate {
  readonly turnstile: Semaphore.Semaphore;
  readonly room: Semaphore.Semaphore;
  readonly sessions: Set<RunningSession>;
}

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;

/** One driver's CLI at one location; a `null` location matches the driver's CLI anywhere. */
export interface Installation {
  readonly provider: string;
  readonly location: string | null;
}

/** An installation an update replaces, which always has a location. */
export type LocatedInstallation = Installation & { readonly location: string };

/** Tells other T3 servers on this machine that an installation is being replaced. */
export interface InstallingMarker {
  readonly isInstalling: (installation: Installation) => Effect.Effect<boolean>;
  readonly hold: (installation: LocatedInstallation) => Effect.Effect<void, never, Scope.Scope>;
}

export class ProviderInstallationGate extends Context.Service<
  ProviderInstallationGate,
  {
    /** Runs provider work once no update of the instance's installation is running or waiting. */
    readonly execute: <A, E, R>(
      instanceId: ProviderInstanceId,
      effect: Effect.Effect<A, E, R>,
      session?: RunningSession,
      onUpdateWait?: (waiting: boolean) => Effect.Effect<void>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Runs an installation update after the instances' in-flight work, excluding new work. Naming
     * the `installation` also holds back new work on other T3 servers on this machine.
     */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
      installation?: LocatedInstallation | null,
      options?: {
        readonly drainTimeout: Duration.Input;
        readonly onTimeout: Effect.Effect<A, E, R>;
      },
    ) => Effect.Effect<A, E, R>;
    /** Names the installation an instance runs, so `execute` can wait for another server's update. */
    readonly setInstallationResolver: (
      resolve: (instanceId: ProviderInstanceId) => Effect.Effect<Installation | null>,
    ) => Effect.Effect<void>;
  }
>()("t3/provider/ProviderInstallationGate") {}

type MaintenanceIdentity = Pick<
  ProviderMaintenanceCapabilities,
  "provider" | "update" | "commandPath"
>;

// Keyed by driver, not package: a driver whose version probe fails cannot name its package.
const installation = <Location extends string | null>(
  capabilities: MaintenanceIdentity,
  location: Location,
) => ({ provider: capabilities.provider, location });

/** The installation a command update replaces, named as the resolver names its command. */
export const installingIdentity = (capabilities: MaintenanceIdentity): LocatedInstallation | null =>
  capabilities.update
    ? installation(capabilities, capabilities.commandPath ?? capabilities.update.lockKey)
    : null;

/**
 * The installation an instance launches. A CLI not found now may be one an update is replacing, so
 * it waits on that package at any location: its launch would fail anyway.
 */
export const launchedInstallation = (
  capabilities: MaintenanceIdentity &
    Pick<ProviderMaintenanceCapabilities, "managedUpdate" | "installPath">,
): Installation | null => {
  if (capabilities.commandPath !== undefined) {
    return installation(capabilities, capabilities.commandPath);
  }
  const found =
    capabilities.update !== null ||
    capabilities.managedUpdate !== undefined ||
    capabilities.installPath !== undefined;
  return found ? installingIdentity(capabilities) : installation(capabilities, null);
};

export const make = (marker: InstallingMarker) => {
  // Instances are few and configured, so their gates are kept for the server's lifetime.
  const gates = new Map<ProviderInstanceId, InstanceGate>();
  const gateFor = (instanceId: ProviderInstanceId) =>
    Effect.sync(() => {
      const existing = gates.get(instanceId);
      if (existing) return existing;
      const gate = {
        turnstile: Semaphore.makeUnsafe(1),
        room: Semaphore.makeUnsafe(ROOM_PERMITS),
        sessions: new Set<RunningSession>(),
      };
      gates.set(instanceId, gate);
      return gate;
    });
  let resolveInstallation = (_instanceId: ProviderInstanceId): Effect.Effect<Installation | null> =>
    Effect.succeed(null);

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
    session?: RunningSession,
    onUpdateWait?: (waiting: boolean) => Effect.Effect<void>,
  ) {
    // Waited for before taking a permit, so this server's own update can still drain its work.
    const installation = yield* resolveInstallation(instanceId);
    const isInstalling =
      installation === null ? Effect.succeed(false) : marker.isInstalling(installation);
    const marked = yield* isInstalling;
    const gate = yield* gateFor(instanceId);
    const enter = gate.turnstile.withPermit(gate.room.takeScoped(1));
    const ready = marked
      ? isInstalling.pipe(
          Effect.delay("1 second"),
          Effect.repeat({ while: (installing) => installing }),
          Effect.andThen(enter),
        )
      : enter;
    // Only the room permit belongs to this execution. The adapter keeps its own session scope.
    return yield* Effect.scopedWith((scope) =>
      Effect.gen(function* () {
        const admit = ready.pipe(Scope.provide(scope));
        if (onUpdateWait === undefined) {
          yield* admit;
        } else {
          // Queue once and hold the permit while clearing the wait, so a later update cannot pass.
          const admission = yield* Effect.forkIn(admit, scope, { startImmediately: true });
          if (admission.pollUnsafe() === undefined) {
            yield* Effect.acquireUseRelease(
              onUpdateWait(true),
              () => Fiber.join(admission),
              () => onUpdateWait(false),
            );
          } else {
            yield* Fiber.join(admission);
          }
        }
        if (session !== undefined) {
          gate.sessions.add(session);
          yield* Scope.addFinalizer(
            session.scope,
            Effect.sync(() => gate.sessions.delete(session)),
          );
        }
        return yield* effect;
      }),
    );
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
    installation?: LocatedInstallation | null,
    options?: {
      readonly drainTimeout: Duration.Input;
      readonly onTimeout: Effect.Effect<A, E, R>;
    },
  ) {
    // A stable order keeps two updates that share instances from deadlocking.
    const instanceGates = yield* Effect.forEach(Array.from(new Set(instanceIds)).sort(), gateFor);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        for (const gate of instanceGates) yield* gate.turnstile.takeScoped(1);
        const drain = Effect.gen(function* () {
          for (const gate of instanceGates) yield* gate.room.takeScoped(ROOM_PERMITS);
          // No launch can register another session while all rooms are held. Wake every idle
          // check before waiting, so a busy session doesn't delay teardown of its siblings.
          const sessions = instanceGates.flatMap((gate) => [...gate.sessions]);
          for (const session of sessions)
            yield* Deferred.succeed(session.requestIdleRelease, undefined);
          for (const session of sessions) yield* Deferred.await(session.closed);
        });
        if (options !== undefined) {
          if (Option.isNone(yield* drain.pipe(Effect.timeoutOption(options.drainTimeout))))
            return yield* options.onTimeout;
        } else {
          yield* drain;
        }
        // Marked only once this server's own work has drained, so other servers wait for the
        // install alone.
        if (installation) yield* marker.hold(installation);
        return yield* effect;
      }),
    );
  });

  const setInstallationResolver = (
    resolve: (instanceId: ProviderInstanceId) => Effect.Effect<Installation | null>,
  ) =>
    Effect.sync(() => {
      resolveInstallation = resolve;
    });

  return ProviderInstallationGate.of({ execute, update, setInstallationResolver });
};

export const layer = Layer.sync(ProviderInstallationGate, () => make(fileInstallingMarker()));
