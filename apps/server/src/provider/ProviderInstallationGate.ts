import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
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
     * no other T3 server on this machine is installing a CLI the launch could run.
     */
    readonly execute: <A, E, R>(
      instanceId: ProviderInstanceId,
      launch: ProviderLaunch,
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

/** What `execute` is about to launch. Without `maintenance`, any install of the driver is waited for. */
export interface ProviderLaunch {
  readonly driver: ProviderDriverKind;
  /** Resolved only while another server is installing the driver. */
  readonly maintenance?: Effect.Effect<ProviderMaintenanceCapabilities | undefined> | undefined;
}

type InstallingMarker = ReturnType<typeof makeInstallingMarker>;

/**
 * Waits while another T3 server installs a CLI the launch could run: the installation it provably
 * shares, or any of the driver's when this server cannot prove which installer owns its CLI (the
 * updating server may prove what this one cannot). A launch that runs no replaceable CLI passes.
 */
const awaitOtherServers = Effect.fn("ProviderInstallationGate.awaitOtherServers")(function* (
  marker: InstallingMarker,
  launch: ProviderLaunch,
) {
  if (!marker.isInstalling(launch.driver, null)) return;
  const capabilities = launch.maintenance === undefined ? undefined : yield* launch.maintenance;
  const update = capabilities?.update ?? null;
  // A runtime T3 Code installed itself is one no update command replaces.
  if (
    capabilities?.externalRuntime === true ||
    (update === null && capabilities?.managedUpdate !== undefined)
  ) {
    return;
  }
  // The wait ends with the install, or with the marker's lease when its server dies.
  while (marker.isInstalling(launch.driver, update?.lockKey ?? null)) {
    yield* Effect.sleep("1 second");
  }
});

/** Without a `marker`, the gate neither waits for other T3 servers nor holds them back. */
export const make = (marker: InstallingMarker | null) => {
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
    launch: ProviderLaunch,
    effect: Effect.Effect<A, E, R>,
  ) {
    // Before taking a permit, so an update here can still drain.
    if (marker !== null) yield* awaitOtherServers(marker, launch);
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
