import type { ProviderInstanceId, ServerProviderUpdateWaitReason } from "@t3tools/contracts";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { fileInstallingMarker } from "./providerMaintenanceCommandCoordinator.ts";

export type ProviderSessionWaitReason = ServerProviderUpdateWaitReason;

export interface ProviderInstallationGateUpdateOptions {
  /** Called when the update must wait for active work or sessions, and again if the reason changes. */
  readonly onWaiting?: (reason: ProviderSessionWaitReason) => Effect.Effect<void>;
  /** Called once the gate is acquired and all in-flight work/sessions have drained. */
  readonly onDrained?: (info: { readonly waited: boolean }) => Effect.Effect<void>;
}

export interface ProviderInstallationGateTryUpdateOptions extends ProviderInstallationGateUpdateOptions {
  /** Bounded wait for drain acquisition; never interrupts the install effect once it starts. */
  readonly drainTimeout: Duration.Input;
}

interface RunningSession {
  readonly scope: Scope.Scope;
  /**
   * Requests idle release for the duration of the drain scope. Finalizers revoke the request if
   * the drain is cancelled or times out before the session closes.
   */
  readonly requestIdleRelease: Effect.Effect<unknown, never, Scope.Scope>;
  readonly closed: Deferred.Deferred<void>;
  readonly getWaitReason?: () => Effect.Effect<ProviderSessionWaitReason | null>;
}

// Executions share `room` and an update drains it. A Semaphore lets a smaller request overtake a
// waiting larger one, so an update first holds `turnstile` and new executions queue behind it.
interface InstanceGate {
  readonly turnstile: Semaphore.Semaphore;
  readonly room: Semaphore.Semaphore;
  readonly sessions: Set<RunningSession>;
  activeExecutions: number;
  activeUpdates: number;
}

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;
const WAIT_REASON_REFRESH_INTERVAL = Duration.seconds(2);
const WAIT_REASON_PRIORITY: Record<ProviderSessionWaitReason, number> = {
  active_turns: 0,
  listening_server: 1,
  background_work: 2,
  in_flight_work: 3,
};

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
    ) => Effect.Effect<A, E, R>;
    /**
     * Runs an installation update after the instances' in-flight work, excluding new work. Naming
     * the `installation` also holds back new work on other T3 servers on this machine.
     */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
      installation?: LocatedInstallation | null,
      options?: ProviderInstallationGateUpdateOptions,
    ) => Effect.Effect<A, E, R>;
    /**
     * Like `update`, but drops cleanly with `Option.none()` if sessions are busy/pinned or cannot
     * drain within `options.drainTimeout`, releasing all permits immediately.
     */
    readonly tryUpdate: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
      installation: LocatedInstallation | null | undefined,
      options: ProviderInstallationGateTryUpdateOptions,
    ) => Effect.Effect<Option.Option<A>, E, R>;
    /** Inspects why an update for these instances would currently wait, or `null` if idle. */
    readonly describeWaitReason: (
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      options?: { readonly ignoreIdleSessions?: boolean },
    ) => Effect.Effect<ProviderSessionWaitReason | null>;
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
      const gate: InstanceGate = {
        turnstile: Semaphore.makeUnsafe(1),
        room: Semaphore.makeUnsafe(ROOM_PERMITS),
        sessions: new Set<RunningSession>(),
        activeExecutions: 0,
        activeUpdates: 0,
      };
      gates.set(instanceId, gate);
      return gate;
    });
  let resolveInstallation = (_instanceId: ProviderInstanceId): Effect.Effect<Installation | null> =>
    Effect.succeed(null);

  const inspectSessionWaitReason = Effect.fnUntraced(function* (
    instanceGates: ReadonlyArray<InstanceGate>,
  ): Effect.fn.Return<ProviderSessionWaitReason | null> {
    const sessions = instanceGates.flatMap((gate) => [...gate.sessions]);
    let best: ProviderSessionWaitReason | null = null;
    for (const session of sessions) {
      if (!session.getWaitReason) continue;
      const reason = yield* session
        .getWaitReason()
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (
        reason !== null &&
        (best === null || WAIT_REASON_PRIORITY[reason] < WAIT_REASON_PRIORITY[best])
      ) {
        best = reason;
      }
    }
    return best;
  });

  const describeWaitReason = Effect.fn("ProviderInstallationGate.describeWaitReason")(function* (
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    options?: { readonly ignoreIdleSessions?: boolean },
  ): Effect.fn.Return<ProviderSessionWaitReason | null> {
    const existingGates: Array<InstanceGate> = [];
    for (const instanceId of new Set(instanceIds)) {
      const gate = gates.get(instanceId);
      if (gate) existingGates.push(gate);
    }
    if (existingGates.length === 0) return null;
    const sessionReason = yield* inspectSessionWaitReason(existingGates);
    if (sessionReason !== null) return sessionReason;
    return existingGates.some(
      (gate) =>
        gate.activeUpdates > 0 ||
        gate.activeExecutions > 0 ||
        (options?.ignoreIdleSessions !== true && gate.sessions.size > 0),
    )
      ? "in_flight_work"
      : null;
  });

  const acquireDrainedGate = Effect.fn("ProviderInstallationGate.acquireDrainedGate")(function* (
    instanceGates: ReadonlyArray<InstanceGate>,
    onWaiting?: (reason: ProviderSessionWaitReason) => Effect.Effect<void>,
  ): Effect.fn.Return<{ readonly waited: boolean }, never, Scope.Scope> {
    let waited = false;
    let lastReportedReason: ProviderSessionWaitReason | null = null;
    // Shares acquireDrainedGate's enclosing span.
    const reportWaitReason = Effect.fnUntraced(function* (reason: ProviderSessionWaitReason) {
      waited = true;
      if (!onWaiting || reason === lastReportedReason) return;
      lastReportedReason = reason;
      yield* onWaiting(reason);
    });

    if (
      instanceGates.some(
        (gate) => gate.activeUpdates > 0 || gate.activeExecutions > 0 || gate.sessions.size > 0,
      )
    ) {
      const reason = (yield* inspectSessionWaitReason(instanceGates)) ?? "in_flight_work";
      yield* reportWaitReason(reason);
    }

    for (const gate of instanceGates) {
      if (gate.activeUpdates > 0) {
        yield* reportWaitReason("in_flight_work");
      }
      yield* gate.turnstile.takeScoped(1);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          gate.activeUpdates += 1;
        }),
        () =>
          Effect.sync(() => {
            gate.activeUpdates -= 1;
          }),
      );
    }
    for (const gate of instanceGates) {
      if (gate.activeExecutions > 0) {
        yield* reportWaitReason("in_flight_work");
      }
      yield* gate.room.takeScoped(ROOM_PERMITS);
    }

    // No launch can register another session while all rooms are held. Wake every idle
    // check before waiting, so a busy session doesn't delay teardown of its siblings.
    const sessions = instanceGates.flatMap((gate) => [...gate.sessions]);
    if (sessions.length > 0) {
      const reason = (yield* inspectSessionWaitReason(instanceGates)) ?? "in_flight_work";
      yield* reportWaitReason(reason);
      yield* Effect.scoped(
        Effect.gen(function* () {
          for (const session of sessions) {
            yield* session.requestIdleRelease;
          }
          if (onWaiting) {
            yield* Effect.sleep(WAIT_REASON_REFRESH_INTERVAL).pipe(
              Effect.andThen(inspectSessionWaitReason(instanceGates)),
              Effect.flatMap((next) => reportWaitReason(next ?? "in_flight_work")),
              Effect.forever,
              Effect.forkScoped,
            );
          }
          for (const session of sessions) {
            yield* Deferred.await(session.closed);
          }
        }),
      );
    }
    return { waited };
  });

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
    session?: RunningSession,
  ) {
    // Waited for before taking a permit, so this server's own update can still drain its work.
    const installation = yield* resolveInstallation(instanceId);
    if (installation !== null) {
      yield* marker.isInstalling(installation).pipe(
        Effect.repeat({
          while: (installing) => installing,
          schedule: Schedule.spaced("1 second"),
        }),
      );
    }
    const gate = yield* gateFor(instanceId);
    yield* gate.turnstile.withPermits(1)(Effect.void);
    return yield* gate.room.withPermit(
      Effect.acquireUseRelease(
        Effect.sync(() => {
          gate.activeExecutions += 1;
        }),
        () =>
          session === undefined
            ? effect
            : Effect.gen(function* () {
                gate.sessions.add(session);
                yield* Scope.addFinalizer(
                  session.scope,
                  Effect.sync(() => gate.sessions.delete(session)),
                );
                return yield* effect;
              }),
        () =>
          Effect.sync(() => {
            gate.activeExecutions -= 1;
          }),
      ),
    );
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
    installation?: LocatedInstallation | null,
    options?: ProviderInstallationGateUpdateOptions,
  ) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        // A stable order keeps two updates that share instances from deadlocking.
        const instanceGates = yield* Effect.forEach(
          Array.from(new Set(instanceIds)).sort(),
          gateFor,
        );
        const drained = yield* acquireDrainedGate(instanceGates, options?.onWaiting);
        if (options?.onDrained) {
          yield* options.onDrained(drained);
        }
        // Marked only once this server's own work has drained, so other servers wait for the install
        // alone.
        if (installation) {
          yield* marker.hold(installation);
        }
        return yield* effect;
      }),
    );
  });

  const tryUpdate = Effect.fn("ProviderInstallationGate.tryUpdate")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
    installation: LocatedInstallation | null | undefined,
    options: ProviderInstallationGateTryUpdateOptions,
  ): Effect.fn.Return<Option.Option<A>, E, R> {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const instanceGates = yield* Effect.forEach(
          Array.from(new Set(instanceIds)).sort(),
          gateFor,
        );
        // Cover both the initial session probe and gate drain under one timeout budget.
        const drainFiber = yield* Effect.gen(function* () {
          const busyReason = yield* inspectSessionWaitReason(instanceGates);
          if (busyReason !== null) {
            return null;
          }
          return yield* acquireDrainedGate(instanceGates, options.onWaiting);
        }).pipe(Effect.forkChild);
        const exit = yield* Fiber.await(drainFiber).pipe(
          Effect.timeoutOrElse({
            duration: options.drainTimeout,
            // Wait synchronously so all drain-release finalizers complete before returning.
            orElse: () => Fiber.interrupt(drainFiber).pipe(Effect.as(null)),
          }),
        );
        if (exit === null) {
          return Option.none<A>();
        }
        const drained = yield* Fiber.join(drainFiber);
        if (drained === null) {
          return Option.none<A>();
        }
        if (options.onDrained) {
          yield* options.onDrained(drained);
        }
        if (installation) {
          yield* marker.hold(installation);
        }
        return Option.some(yield* effect);
      }),
    );
  });

  const setInstallationResolver = (
    resolve: (instanceId: ProviderInstanceId) => Effect.Effect<Installation | null>,
  ) =>
    Effect.sync(() => {
      resolveInstallation = resolve;
    });

  return ProviderInstallationGate.of({
    execute,
    update,
    tryUpdate,
    describeWaitReason,
    setInstallationResolver,
  });
};

export const layer = Layer.sync(ProviderInstallationGate, () => make(fileInstallingMarker()));
