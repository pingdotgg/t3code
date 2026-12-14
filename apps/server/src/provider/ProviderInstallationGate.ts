import type { ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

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
  updating: boolean;
}

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;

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
    /** Runs an installation update after the instances' in-flight work, excluding new work. */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/provider/ProviderInstallationGate") {}

export const layer = Layer.sync(ProviderInstallationGate, () => {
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
        updating: false,
      };
      gates.set(instanceId, gate);
      return gate;
    });

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
    session?: RunningSession,
    onUpdateWait?: (waiting: boolean) => Effect.Effect<void>,
  ) {
    const gate = yield* gateFor(instanceId);
    const enter = gate.turnstile.withPermits(1)(Effect.void);
    if (gate.updating && onUpdateWait !== undefined) {
      yield* Effect.acquireUseRelease(
        onUpdateWait(true),
        () => enter,
        () => onUpdateWait(false),
      );
    } else {
      yield* enter;
    }
    return yield* gate.room.withPermit(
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
    );
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
  ) {
    // A stable order keeps two updates that share instances from deadlocking.
    const instanceGates = yield* Effect.forEach(Array.from(new Set(instanceIds)).sort(), gateFor);
    // No launch can register another session while all rooms are held. Wake every idle
    // check before waiting, so a busy session doesn't delay teardown of its siblings.
    const drainSessions = Effect.gen(function* () {
      const sessions = instanceGates.flatMap((gate) => [...gate.sessions]);
      for (const session of sessions)
        yield* Deferred.succeed(session.requestIdleRelease, undefined);
      for (const session of sessions) yield* Deferred.await(session.closed);
    });
    const drained = instanceGates.reduceRight(
      (inner, gate) => gate.room.withPermits(ROOM_PERMITS)(inner),
      Effect.andThen(drainSessions, effect),
    );
    return yield* instanceGates.reduceRight(
      (inner, gate) =>
        gate.turnstile.withPermits(1)(
          Effect.acquireUseRelease(
            Effect.sync(() => {
              gate.updating = true;
            }),
            () => inner,
            () =>
              Effect.sync(() => {
                gate.updating = false;
              }),
          ),
        ),
      drained,
    );
  });

  return ProviderInstallationGate.of({ execute, update });
});
