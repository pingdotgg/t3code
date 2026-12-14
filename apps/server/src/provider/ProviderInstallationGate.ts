// oxlint-disable effecttsgo/node-builtin-import -- The installing marker coordinates Node server processes.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { check, lock } from "proper-lockfile";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { lockDirectory } from "./providerMaintenanceCommandCoordinator.ts";

// Executions share `room` and an update drains it. A Semaphore lets a smaller request overtake a
// waiting larger one, so an update first holds `turnstile` and new executions queue behind it.
interface InstanceGate {
  readonly turnstile: Semaphore.Semaphore;
  readonly room: Semaphore.Semaphore;
}

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;

/** `null` when T3 does not update the instance's CLI; `undefined` when the CLI is not found now. */
export type ResolvedInstallation = string | null | undefined;

/** Tells other T3 servers on this machine that an installation is being replaced. */
export interface InstallingMarker {
  readonly isInstalling: (installation: string) => Effect.Effect<boolean>;
  readonly hold: (installation: string) => Effect.Effect<void, never, Scope.Scope>;
}

export class ProviderInstallationGate extends Context.Service<
  ProviderInstallationGate,
  {
    /** Runs provider work once no update of the instance's installation is running or waiting. */
    readonly execute: <A, E, R>(
      instanceId: ProviderInstanceId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Runs an installation update after the instances' in-flight work, excluding new work. Naming
     * the `installation` also holds back new work on other T3 servers on this machine.
     */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
      installation?: string | null,
    ) => Effect.Effect<A, E, R>;
    /** Names the installation an instance runs, so `execute` can wait for another server's update. */
    readonly setInstallationResolver: (
      resolve: (
        instanceId: ProviderInstanceId,
        options: { readonly fresh: boolean },
      ) => Effect.Effect<ResolvedInstallation>,
    ) => Effect.Effect<void>;
  }
>()("t3/provider/ProviderInstallationGate") {}

const INSTALLING_STALE_MS = 20_000;
// An installation the cached lookup cannot name is looked up again, at most this often.
const FRESH_LOOKUP_INTERVAL_MS = 10 * 60_000;

/** One package in one package-manager location; npm and Homebrew lock keys span many packages. */
export const installingIdentity = (
  capabilities: Pick<ProviderMaintenanceCapabilities, "provider" | "packageName" | "update">,
): string | null =>
  capabilities.update
    ? `${capabilities.update.lockKey}\0${capabilities.packageName ?? capabilities.provider}`
    : null;

export const fileInstallingMarker = (directory: string): InstallingMarker => {
  const file = (installation: string) =>
    NodePath.join(
      directory,
      `installing-${NodeCrypto.createHash("sha256").update(installation).digest("hex").slice(0, 32)}`,
    );
  return {
    // A marker that cannot be read is not waited for: an unusable directory must not stop sessions.
    isInstalling: (installation) =>
      Effect.promise(() =>
        check(file(installation), { realpath: false, stale: INSTALLING_STALE_MS }).catch(
          () => false,
        ),
      ),
    hold: (installation) =>
      Effect.acquireRelease(
        Effect.promise(async () => {
          try {
            await NodeFSP.mkdir(directory, { recursive: true });
            return await lock(file(installation), {
              realpath: false,
              stale: INSTALLING_STALE_MS,
              update: 5_000,
              onCompromised: () => {},
            });
          } catch {
            return null;
          }
        }),
        (release) =>
          release === null ? Effect.void : Effect.promise(() => release().catch(() => undefined)),
      ).pipe(Effect.asVoid),
  };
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
      };
      gates.set(instanceId, gate);
      return gate;
    });
  // A CLI being replaced can briefly resolve as not installed, so an instance keeps its last one.
  const knownInstallations = new Map<ProviderInstanceId, string>();
  const freshLookupAt = new Map<ProviderInstanceId, number>();
  let resolveInstallation = (
    _instanceId: ProviderInstanceId,
    _options: { readonly fresh: boolean },
  ): Effect.Effect<ResolvedInstallation> => Effect.succeed(null);

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
  ) {
    // Waited for before taking a permit, so this server's own update can still drain its work.
    let resolved = yield* resolveInstallation(instanceId, { fresh: false });
    // A first lookup during another server's install can cache "not installed" for an hour.
    if (resolved === undefined && !knownInstallations.has(instanceId)) {
      const now = yield* Clock.currentTimeMillis;
      if (now - (freshLookupAt.get(instanceId) ?? -Infinity) >= FRESH_LOOKUP_INTERVAL_MS) {
        freshLookupAt.set(instanceId, now);
        resolved = yield* resolveInstallation(instanceId, { fresh: true });
      }
    }
    // A CLI that is missing mid-install keeps its installation; one T3 no longer updates drops it.
    if (resolved === null) knownInstallations.delete(instanceId);
    else if (resolved !== undefined) knownInstallations.set(instanceId, resolved);
    const installation =
      resolved === undefined ? (knownInstallations.get(instanceId) ?? null) : resolved;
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
    return yield* gate.room.withPermits(1)(effect);
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
    installation?: string | null,
  ) {
    // A stable order keeps two updates that share instances from deadlocking.
    const instanceGates = yield* Effect.forEach(Array.from(new Set(instanceIds)).sort(), gateFor);
    // Marked only once this server's own work has drained, so other servers wait for the install
    // alone.
    const marked = installation
      ? Effect.scoped(Effect.andThen(marker.hold(installation), effect))
      : effect;
    const drained = instanceGates.reduceRight(
      (inner, gate) => gate.room.withPermits(ROOM_PERMITS)(inner),
      marked,
    );
    return yield* instanceGates.reduceRight(
      (inner, gate) => gate.turnstile.withPermits(1)(inner),
      drained,
    );
  });

  const setInstallationResolver = (
    resolve: (
      instanceId: ProviderInstanceId,
      options: { readonly fresh: boolean },
    ) => Effect.Effect<ResolvedInstallation>,
  ) =>
    Effect.sync(() => {
      resolveInstallation = resolve;
    });

  return ProviderInstallationGate.of({ execute, update, setInstallationResolver });
};

export const layer = Layer.sync(ProviderInstallationGate, () =>
  make(fileInstallingMarker(lockDirectory())),
);
