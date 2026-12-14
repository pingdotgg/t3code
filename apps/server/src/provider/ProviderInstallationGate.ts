// oxlint-disable effecttsgo/node-builtin-import -- The installing marker coordinates Node server processes.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { check, lock } from "proper-lockfile";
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

/** One package at one location; a `null` location matches the package wherever it installs. */
export interface Installation {
  readonly packageKey: string;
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
    ) => Effect.Effect<A, E, R>;
    /**
     * Runs an installation update after the instances' in-flight work, excluding new work. Naming
     * the `installation` also holds back new work on other T3 servers on this machine.
     */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
      installation?: LocatedInstallation | null,
    ) => Effect.Effect<A, E, R>;
    /** Names the installation an instance runs, so `execute` can wait for another server's update. */
    readonly setInstallationResolver: (
      resolve: (instanceId: ProviderInstanceId) => Effect.Effect<Installation | null>,
    ) => Effect.Effect<void>;
  }
>()("t3/provider/ProviderInstallationGate") {}

const INSTALLING_STALE_MS = 20_000;

type MaintenanceIdentity = Pick<
  ProviderMaintenanceCapabilities,
  "provider" | "packageName" | "update" | "commandPath"
>;

const packageKey = (capabilities: MaintenanceIdentity) =>
  capabilities.packageName ?? capabilities.provider;

/**
 * The installation a command update replaces. Most lock keys name only the package manager (one
 * `bun-global` lock covers every BUN_INSTALL), so the launched command names the location.
 */
export const installingIdentity = (capabilities: MaintenanceIdentity): LocatedInstallation | null =>
  capabilities.update
    ? {
        packageKey: packageKey(capabilities),
        location: capabilities.commandPath ?? capabilities.update.lockKey,
      }
    : null;

/**
 * The installation an instance launches. A CLI not found now may be one an update is replacing, so
 * it waits on that package at any location: its launch would fail anyway.
 */
export const launchedInstallation = (
  capabilities: MaintenanceIdentity &
    Pick<ProviderMaintenanceCapabilities, "managedUpdate" | "installPath">,
): Installation | null => {
  const found =
    capabilities.commandPath !== undefined ||
    capabilities.update !== null ||
    capabilities.managedUpdate !== undefined ||
    capabilities.installPath !== undefined;
  if (!found) return { packageKey: packageKey(capabilities), location: null };
  return capabilities.commandPath !== undefined
    ? { packageKey: packageKey(capabilities), location: capabilities.commandPath }
    : installingIdentity(capabilities);
};

const hash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

export const fileInstallingMarker = (directory: string): InstallingMarker => {
  const prefix = (installation: Installation) => `installing-${hash(installation.packageKey)}-`;
  const file = (installation: LocatedInstallation) =>
    NodePath.join(directory, `${prefix(installation)}${hash(installation.location)}`);
  // A marker that cannot be read is not waited for: an unusable directory must not stop sessions.
  const isHeld = (lockedFile: string) =>
    Effect.promise(() =>
      check(lockedFile, { realpath: false, stale: INSTALLING_STALE_MS }).catch(() => false),
    );
  return {
    isInstalling: (installation) => {
      const { location } = installation;
      if (location !== null) return isHeld(file({ ...installation, location }));
      return Effect.promise(() => NodeFSP.readdir(directory).catch(() => [])).pipe(
        Effect.flatMap((names) =>
          Effect.forEach(
            names.filter((name) => name.startsWith(prefix(installation)) && name.endsWith(".lock")),
            (name) => isHeld(NodePath.join(directory, name.slice(0, -".lock".length))),
            { concurrency: 4 },
          ),
        ),
        Effect.map((held) => held.includes(true)),
      );
    },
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
  let resolveInstallation = (_instanceId: ProviderInstanceId): Effect.Effect<Installation | null> =>
    Effect.succeed(null);

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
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
    return yield* gate.room.withPermits(1)(effect);
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
    installation?: LocatedInstallation | null,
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
    resolve: (instanceId: ProviderInstanceId) => Effect.Effect<Installation | null>,
  ) =>
    Effect.sync(() => {
      resolveInstallation = resolve;
    });

  return ProviderInstallationGate.of({ execute, update, setInstallationResolver });
};

export const layer = Layer.sync(ProviderInstallationGate, () =>
  make(fileInstallingMarker(lockDirectory())),
);
