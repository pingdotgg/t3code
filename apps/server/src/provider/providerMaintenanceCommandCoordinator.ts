// oxlint-disable effecttsgo/node-builtin-import -- Update leases coordinate Node server processes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import type { ProviderDriverKind } from "@t3tools/contracts";
import { checkSync, lock } from "proper-lockfile";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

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

const lockDirectory = () => NodePath.join(NodeOS.tmpdir(), "t3code-provider-updates");

const hash = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 32);

const machineLockFile = (lockKey: string) => NodePath.join(lockDirectory(), hash(lockKey));

// Other T3 servers on this machine can run the same installation's updater; one replacing its own
// files makes the other's spawn or capability check fail. Without a usable lock directory, run anyway.
const withMachineLock = <A, E, R>(
  lockKey: string,
  run: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const directory = lockDirectory();
  const file = machineLockFile(lockKey);
  const acquire = Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(directory, { recursive: true });
        return await lock(file, {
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
  ).pipe(
    // oxlint-disable-next-line t3code/no-unbounded-retry -- lock wait: retries only while another server holds the update lock; ends when it is released or its lease goes stale
    Effect.retry({ while: (error) => error.held, schedule: Schedule.spaced("1 second") }),
    Effect.catch((error) =>
      Effect.logWarning("Could not lock provider update across servers", {
        lockKey,
        cause: String(error.cause),
      }),
    ),
  );
  return Effect.scoped(acquire.pipe(Effect.andThen(run)));
};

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

// A killed server stops refreshing its marker, so launches elsewhere wait this long at most for it.
const INSTALLING_STALE_MS = 20_000;

/**
 * Tells the other T3 servers sharing `directory` that a driver's CLI is being replaced. A marker
 * names the driver and the update's lock key, which servers already agree on to serialize update
 * commands.
 */
export const makeInstallingMarker = (directory = lockDirectory()) => {
  // This server's own installs are gated per installation, which is narrower than the driver.
  const own = new Set<string>();
  const prefix = (driver: ProviderDriverKind) => `installing-${hash(driver).slice(0, 16)}-`;

  const markerName = (driver: ProviderDriverKind, lockKey: string) =>
    `${prefix(driver)}${hash(lockKey).slice(0, 16)}`;

  /** Without a usable directory, the install runs unmarked. */
  const hold = (driver: ProviderDriverKind, lockKey: string) => {
    const name = markerName(driver, lockKey);
    return Effect.acquireRelease(
      Effect.promise(async () => {
        own.add(name);
        try {
          await NodeFSP.mkdir(directory, { recursive: true });
          return await lock(NodePath.join(directory, name), {
            realpath: false,
            stale: INSTALLING_STALE_MS,
            update: INSTALLING_STALE_MS / 4,
            onCompromised: () => {},
          });
        } catch {
          return null;
        }
      }),
      (release) =>
        Effect.promise(async () => {
          await release?.().catch(() => undefined);
          own.delete(name);
        }),
    ).pipe(Effect.asVoid);
  };

  /**
   * Whether another server is installing the driver's CLI: under `lockKey`, or under any lock key
   * when it is `null`. Synchronous so a launch with nothing to wait for proceeds as before; an
   * unreadable marker is not waited for.
   */
  const isInstalling = (driver: ProviderDriverKind, lockKey: string | null): boolean => {
    const wanted = lockKey === null ? null : markerName(driver, lockKey);
    try {
      return NodeFS.readdirSync(directory).some((entry) => {
        const name = entry.endsWith(".lock") ? entry.slice(0, -".lock".length) : null;
        return (
          name !== null &&
          (wanted === null ? name.startsWith(prefix(driver)) : name === wanted) &&
          !own.has(name) &&
          checkSync(NodePath.join(directory, name), {
            realpath: false,
            stale: INSTALLING_STALE_MS,
          })
        );
      });
    } catch {
      return false;
    }
  };

  return { hold, isInstalling };
};
