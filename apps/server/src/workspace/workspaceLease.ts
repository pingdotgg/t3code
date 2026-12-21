import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

const EXCLUSIVE = Number.MAX_SAFE_INTEGER;

const makeKeyedLease = () => {
  const leases = new Map<string, { semaphore: Semaphore.Semaphore; users: number }>();
  return <A, E, R>(
    cwd: string,
    permits: number,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const lease = leases.get(cwd) ?? { semaphore: Semaphore.makeUnsafe(EXCLUSIVE), users: 0 };
      leases.set(cwd, lease);
      lease.users++;
      return lease.semaphore
        .withPermits(permits)(effect)
        .pipe(
          Effect.ensuring(
            Effect.sync(() => {
              lease.users--;
              if (lease.users === 0) leases.delete(cwd);
            }),
          ),
        );
    });
};

const workspaceLease = makeKeyedLease();
const checkoutLease = makeKeyedLease();
const terminalLease = makeKeyedLease();
const turnStartLease = makeKeyedLease();

/** Exclusive over the folder: for work that removes, recreates or rewrites it. */
export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => workspaceLease(cwd, EXCLUSIVE, effect);

/** Waits out exclusive holders of the folder; shared holders never wait on each other. */
const withSharedWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => workspaceLease(cwd, 1, effect);

// Turn startup can recreate the checkout. Keep it apart from terminal startup
// and local Git changes, but let it overlap publishing an already prepared branch.
export const withTurnStartLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => withSharedWorkspaceLease(cwd, turnStartLease(cwd, EXCLUSIVE, effect));

export type WithLocalChanges = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

// Keep the branch stable and the directory alive through push and PR creation.
export const withGitActionLease = <A, E, R>(
  cwd: string,
  run: (local: WithLocalChanges) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withSharedWorkspaceLease(
    cwd,
    checkoutLease(
      cwd,
      EXCLUSIVE,
      run((effect) => turnStartLease(cwd, 1, effect)),
    ),
  );

// A branch switch may already have passed its idle check. Reserve it before
// waiting for a push, so a later turn cannot start on the outgoing branch.
export const withGitCheckoutLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  withSharedWorkspaceLease(cwd, turnStartLease(cwd, 1, checkoutLease(cwd, EXCLUSIVE, effect)));

// Terminal startup can recreate a removed worktree, so opens on one path exclude
// each other; they hold the folder shared so they do not wait for Git work.
export const withTerminalLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  terminalLease(cwd, EXCLUSIVE, withSharedWorkspaceLease(cwd, turnStartLease(cwd, 1, effect)));

// A restore rewrites files under its directory, so it must exclude provider
// startup in any overlapping workspace: symlink aliases, parents, and children.
// Kept apart from withWorkspaceLease because that lease is non-reentrant and
// restores call Git work that leases the project root.
interface Reservation {
  readonly cwd: string;
  readonly kind: "restore" | "turn-start";
}

const reservations = new Set<Reservation>();
let reservationReleased = Deferred.makeUnsafe<void>();

// path.relative folds win32 drive-letter case and treats a POSIX backslash as
// part of a name, unlike a raw prefix check.
type WorkspacePaths = Pick<Path.Path, "relative" | "isAbsolute" | "sep">;
const contains = (path: WorkspacePaths, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

const conflicts = (path: Path.Path, a: Reservation, b: Reservation) =>
  (a.kind === "restore" || b.kind === "restore") &&
  (contains(path, a.cwd, b.cwd) || contains(path, b.cwd, a.cwd));

const reserve = (
  path: Path.Path,
  reservation: Reservation,
  tracker: Quiescence.QuiescenceTracker,
): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const held of reservations) {
      if (conflicts(path, held, reservation)) {
        return tracker
          .waiting(Deferred.await(reservationReleased))
          .pipe(Effect.andThen(reserve(path, reservation, tracker)));
      }
    }
    reservations.add(reservation);
    return Effect.void;
  });

const release = (reservation: Reservation) =>
  Effect.sync(() => {
    if (!reservations.delete(reservation)) return;
    const released = reservationReleased;
    reservationReleased = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(released, Effect.void);
  });

// A worktree removed by storage cleanup is recreated inside the reserved
// section, so resolve its nearest existing ancestor: a symlink alias above it
// must still canonicalize the same on both sides. Walks at most the path depth.
const canonicalize = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalize(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

const withReservation =
  (kind: Reservation["kind"]) =>
  <A, E, R>(
    fileSystem: FileSystem.FileSystem,
    path: Path.Path,
    cwd: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    canonicalize(fileSystem, path, cwd).pipe(
      Effect.flatMap((canonical) => {
        const reservation: Reservation = { cwd: canonical, kind };
        return Quiescence.Quiescence.pipe(
          Effect.flatMap((tracker) => reserve(path, reservation, tracker)),
          Effect.andThen(effect),
          Effect.ensuring(release(reservation)),
        );
      }),
    );

/** Exclusive over every overlapping workspace while checkpoint files are restored. */
export const withCheckpointRestoreReservation = withReservation("restore");

/** Waits out overlapping restores; turn startups never wait on each other. */
export const withTurnStartReservation = withReservation("turn-start");

export interface WorkspaceWriter {
  readonly cwd: string;
  readonly blocked: boolean;
  readonly transfer: () => () => void;
}

interface ActiveWriter {
  readonly cwd: string;
  readonly threadId: string | null;
  readonly done: Deferred.Deferred<void>;
}

const writers = new Set<ActiveWriter>();

function reserveWriter(path: WorkspacePaths, cwd: string, threadId: string | null) {
  for (const held of writers) {
    if (threadId !== null && threadId === held.threadId) continue;
    if (contains(path, held.cwd, cwd) || contains(path, cwd, held.cwd)) {
      return { acquired: false as const, done: held.done };
    }
  }
  const entry = { cwd, threadId, done: Deferred.makeUnsafe<void>() };
  writers.add(entry);
  return {
    acquired: true as const,
    release: () => {
      if (writers.delete(entry)) Deferred.doneUnsafe(entry.done, Effect.void);
    },
  };
}

// A post-deploy refresh is optional. Never wait for an agent that may itself be awaiting deploy.
export function tryReserveWorkspaceUpdate(path: WorkspacePaths, canonicalDir: string) {
  const lock = reserveWriter(path, canonicalDir, null);
  return lock.acquired ? lock.release : undefined;
}

/**
 * Non-git Studio workspaces host a coordinator chat and parallel child threads in one shared
 * folder where git worktrees do not exist, so they should not hold an exclusive checkout lock.
 */
export function allowsConcurrentStudioWorkspace(
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  input: {
    readonly cwd: string;
    readonly worktreePath: string | null;
    readonly studioMainThreadId?: string | null | undefined;
  },
): Effect.Effect<boolean> {
  if (input.worktreePath !== null || input.studioMainThreadId == null) {
    return Effect.succeed(false);
  }
  return Effect.gen(function* () {
    let dir = path.resolve(input.cwd);
    for (;;) {
      const hasGit = yield* fileSystem
        .exists(path.join(dir, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      if (hasGit) return false;
      const parent = path.dirname(dir);
      if (parent === dir) return true;
      dir = parent;
    }
  });
}

/** A provider can write through its own shell. Reserve the entire working folder before startup. */
export function makeWorkspaceWriters(fileSystem: FileSystem.FileSystem, path: Path.Path) {
  return <A, E, R>(
    cwd: string,
    threadId: string,
    child: boolean,
    use: (writer: WorkspaceWriter) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const resolved = yield* canonicalize(fileSystem, path, path.resolve(cwd));
      let release: (() => void) | undefined;
      const acquire = Effect.gen(function* () {
        for (;;) {
          const lock = reserveWriter(path, resolved, threadId);
          if (lock.acquired) {
            release = lock.release;
            return false;
          }
          // The parent can be waiting for this child.
          if (child) return true;
          yield* Deferred.await(lock.done);
        }
      });
      return yield* acquire.pipe(
        Effect.flatMap((blocked) =>
          use({
            cwd: resolved,
            blocked,
            transfer: () => {
              if (!release) throw new Error("Cannot transfer an unowned workspace");
              const finish = release;
              release = undefined;
              return finish;
            },
          }),
        ),
        Effect.ensuring(Effect.sync(() => release?.())),
      );
    });
}
