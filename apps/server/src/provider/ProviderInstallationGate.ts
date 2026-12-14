import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import { makeInstallingMarker } from "./providerMaintenanceCommandCoordinator.ts";

// Executions share `room` and an update drains it. A Semaphore lets a smaller request overtake a
// waiting larger one, so an update first holds `turnstile` and new executions queue behind it.
interface InstanceGate {
  readonly turnstile: Semaphore.Semaphore;
  readonly room: Semaphore.Semaphore;
}

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;

export class ProviderInstallationGate extends Context.Service<
  ProviderInstallationGate,
  {
    /**
     * Runs provider work once no update of the instance's installation is running or waiting, and
     * no other T3 server on this machine is installing the driver's CLI.
     */
    readonly execute: <A, E, R>(
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Runs an installation update after the instances' in-flight work, excluding new work here and
     * new work on the driver in other T3 servers on this machine.
     */
    readonly update: <A, E, R>(
      installation: { readonly driver: ProviderDriverKind; readonly lockKey: string },
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
  }
>()("t3/provider/ProviderInstallationGate") {}

/** Without a `marker`, the gate neither waits for other T3 servers nor holds them back. */
export const make = (marker: ReturnType<typeof makeInstallingMarker> | null) => {
  // Instances are few and configured, so their gates are kept for the server's lifetime.
  const gates = new Map<ProviderInstanceId, InstanceGate>();
  const gateFor = (instanceId: ProviderInstanceId) =>
    Effect.sync(() => {
      const existing = gates.get(instanceId);
      if (existing) return existing;
      const gate = {
        turnstile: Semaphore.makeUnsafe(1),
        room: Semaphore.makeUnsafe(ROOM_PERMITS),
      };
      gates.set(instanceId, gate);
      return gate;
    });

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    effect: Effect.Effect<A, E, R>,
  ) {
    // Before taking a permit, so an update here can still drain. The wait ends with the other
    // server's install, or with its marker's lease when that server dies.
    while (marker?.isInstalling(driver)) {
      yield* Effect.sleep("1 second");
    }
    const gate = yield* gateFor(instanceId);
    yield* gate.turnstile.withPermits(1)(Effect.void);
    return yield* gate.room.withPermits(1)(effect);
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    installation: { readonly driver: ProviderDriverKind; readonly lockKey: string },
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
  ) {
    // A stable order keeps two updates that share instances from deadlocking.
    const instanceGates = yield* Effect.forEach(Array.from(new Set(instanceIds)).sort(), gateFor);
    // Marked only once this server's work has drained: other servers wait for the install, not
    // for work here that they cannot see.
    const marked =
      marker === null
        ? effect
        : marker
            .hold(installation.driver, installation.lockKey)
            .pipe(Effect.andThen(effect), Effect.scoped);
    const drained = instanceGates.reduceRight(
      (inner, gate) => gate.room.withPermits(ROOM_PERMITS)(inner),
      marked,
    );
    return yield* instanceGates.reduceRight(
      (inner, gate) => gate.turnstile.withPermits(1)(inner),
      drained,
    );
  });

  return ProviderInstallationGate.of({ execute, update });
};

export const layer = Layer.sync(ProviderInstallationGate, () => make(makeInstallingMarker()));
