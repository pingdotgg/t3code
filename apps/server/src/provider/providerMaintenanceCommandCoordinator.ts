// oxlint-disable effecttsgo/node-builtin-import -- Update leases coordinate Node server processes.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as KeyedLock from "@dume/shared/KeyedLock";
import { check, lock } from "proper-lockfile";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type {
  Installation,
  InstallingMarker,
  LocatedInstallation,
} from "./ProviderInstallationGate.ts";

export interface ProviderMaintenanceCommandCoordinatorShape<E> {
  readonly withCommandLock: <A, R>(input: {
    readonly targetKey: string;
    readonly lockKey: string;
    readonly onQueued?: Effect.Effect<void, E, R>;
    readonly run: Effect.Effect<A, E, R>;
  }) => Effect.Effect<A, E, R>;
}

class MachineLockError extends Schema.TaggedError<MachineLockError>()("MachineLockError", {
  held: Schema.Boolean,
  cause: Schema.Defect(),
}) {}

const lockDirectory = () => NodePath.join(NodeOS.tmpdir(), "dume-provider-updates");

const hash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

const machineLockFile = (lockKey: string) => NodePath.join(lockDirectory(), hash(lockKey));

const acquireMachineLock = (lockKey: string) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(lockDirectory(), { recursive: true });
        return await lock(machineLockFile(lockKey), {
          realpath: false,
          stale: 60_000,
          update: 10_000,
          onCompromised: () => {},
        });
      },
      catch: (cause) =>
        new MachineLockError({
          held: (cause as { code?: unknown } | null)?.code === "ELOCKED",
          cause,
        }),
    }),
    // A compromised lease rejects on release; the update has already finished by then.
    (release) => Effect.promise(() => release().catch(() => undefined)),
  );

const warnMachineLockUnusable = (lockKey: string, error: MachineLockError) =>
  Effect.logWarning("Could not lock provider update across servers", {
    lockKey,
    cause: String(error.cause),
  });

// Other Dum-E servers on this machine can run the same installation's updater; one replacing its own
// files makes the other's spawn or capability check fail. Without a usable lock directory, run anyway.
const withMachineLock = <A, E, R>(
  lockKey: string,
  run: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const acquire = acquireMachineLock(lockKey).pipe(
    // oxlint-disable-next-line dume/no-unbounded-retry -- lock wait: retries only while another server or an update check holds the update lock; ends when it is released or its lease goes stale
    Effect.retry({ while: (error) => error.held, schedule: Schedule.spaced("1 second") }),
    Effect.catch((error) => warnMachineLockUnusable(lockKey, error)),
  );
  return Effect.scoped(acquire.pipe(Effect.andThen(run)));
};

/**
 * Holds off provider updates that take `lockKey` while `run` works, and skips `run` while the lock
 * is held: an update check would otherwise wait for the whole installer. Returns whether it ran.
 */
export const runUnlessUpdating = <E, R>(
  lockKey: string,
  run: Effect.Effect<void, E, R>,
): Effect.Effect<boolean, E, R> =>
  acquireMachineLock(lockKey).pipe(
    Effect.as(true),
    Effect.catch((error) =>
      error.held
        ? Effect.succeed(false)
        : warnMachineLockUnusable(lockKey, error).pipe(Effect.as(true)),
    ),
    Effect.tap((available) => (available ? run : Effect.void)),
    Effect.scoped,
  );

const WORK_LEASE_PREFIX = "work-";
const WORK_LEASE_STALE_MS = 60_000;

/**
 * Held while this server has active work, so other Dum-E servers on this machine can see it. `lost`
 * ends if the lease is lost, as after a suspend longer than its stale window.
 */
export const workLease = Effect.fn("providerMaintenanceCommandCoordinator.workLease")(function* (
  directory = lockDirectory(),
) {
  let onLost = () => {};
  const lost = new Promise<void>((resolve) => {
    onLost = resolve;
  });
  yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(directory, { recursive: true });
        return await lock(NodePath.join(directory, WORK_LEASE_PREFIX + NodeCrypto.randomUUID()), {
          realpath: false,
          stale: WORK_LEASE_STALE_MS,
          update: 10_000,
          onCompromised: () => onLost(),
        });
      },
      catch: (cause) => new MachineLockError({ held: false, cause }),
    }),
    (release) => Effect.promise(() => release().catch(() => undefined)),
  );
  return { lost: Effect.promise(() => lost) };
});

/**
 * Whether any Dum-E server on this machine, this one included, holds a live work lease. A missing
 * directory means none has published work; a lease or directory that cannot be read counts as work.
 */
export const machineHasWork = (directory = lockDirectory()) =>
  Effect.promise(() =>
    NodeFSP.readdir(directory).catch((cause: { readonly code?: unknown } | null) =>
      cause?.code === "ENOENT" ? [] : null,
    ),
  ).pipe(
    Effect.flatMap((names) =>
      names === null
        ? Effect.succeed([true])
        : Effect.forEach(
            names.filter((name) => name.startsWith(WORK_LEASE_PREFIX)),
            (name) =>
              Effect.promise(() =>
                check(NodePath.join(directory, name.replace(/\.lock$/, "")), {
                  realpath: false,
                  stale: WORK_LEASE_STALE_MS,
                }).catch(() => true),
              ),
            { concurrency: 8 },
          ),
    ),
    Effect.map((live) => live.includes(true)),
  );

export const makeProviderMaintenanceCommandCoordinator = Effect.fn(
  "makeProviderMaintenanceCommandCoordinator",
)(function* <E>(input: { readonly makeAlreadyRunningError: (targetKey: string) => E }) {
  const runningTargetsRef = yield* Ref.make<ReadonlySet<string>>(new Set());
  const locks = yield* KeyedLock.make<string>();

  const acquireTarget = Effect.fn("acquireTarget")(function* (targetKey: string) {
    return yield* Ref.modify(runningTargetsRef, (runningTargets) => {
      if (runningTargets.has(targetKey)) {
        return [false, runningTargets] as const;
      }
      const next = new Set(runningTargets);
      next.add(targetKey);
      return [true, next] as const;
    });
  });

  const releaseTarget = (targetKey: string) =>
    Ref.update(runningTargetsRef, (runningTargets) => {
      const next = new Set(runningTargets);
      next.delete(targetKey);
      return next;
    });

  const withCommandLock: ProviderMaintenanceCommandCoordinatorShape<E>["withCommandLock"] =
    Effect.fn("providerMaintenanceCommandCoordinator.withCommandLock")(function* ({
      targetKey,
      lockKey,
      onQueued,
      run,
    }) {
      return yield* Effect.acquireUseRelease(
        acquireTarget(targetKey),
        (acquired) =>
          acquired
            ? (onQueued ?? Effect.void).pipe(
                Effect.andThen(locks.withLock(lockKey, withMachineLock(lockKey, run))),
              )
            : Effect.fail(input.makeAlreadyRunningError(targetKey)),
        (acquired) => (acquired ? releaseTarget(targetKey) : Effect.void),
      );
    });

  return {
    withCommandLock,
  } satisfies ProviderMaintenanceCommandCoordinatorShape<E>;
});

const INSTALLING_STALE_MS = 20_000;

/** Tells other Dum-E servers on this machine, through lock files, that an installation is replaced. */
export const fileInstallingMarker = (directory = lockDirectory()): InstallingMarker => {
  const prefix = (installation: Installation) => `installing-${hash(installation.provider)}-`;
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
