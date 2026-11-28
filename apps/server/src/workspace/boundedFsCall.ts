import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";

export type BoundedFsResult<A> =
  | { readonly status: "done"; readonly value: A }
  | { readonly status: "failed"; readonly cause: unknown }
  /** Timed out, or skipped because every slot is held by a call that already timed out. */
  | { readonly status: "busy" };

export type BoundedFsCall = <A>(
  run: () => Promise<A>,
  timeout: Duration.Input,
) => Effect.Effect<BoundedFsResult<A>>;

const BUSY: BoundedFsResult<never> = { status: "busy" };

// An fs call holds a libuv worker (4 by default) until it settles, so a slot is taken before `run`
// and freed only when its promise settles, even after a timeout or interruption. Callers wait for
// a slot within their timeout, but are refused at once while every slot is held by a stuck call.
export function makeBoundedFsCall(maxConcurrent: number): BoundedFsCall {
  let inFlight = 0;
  let stuck = 0;
  // Insertion-ordered, so slots go to waiters first come, first served.
  const waiters = new Set<() => void>();
  const releaseSlot = () => {
    for (const wake of waiters) {
      waiters.delete(wake);
      wake(); // The slot passes straight to the waiter, which launches synchronously.
      return;
    }
    inFlight--;
  };

  return <A>(run: () => Promise<A>, timeout: Duration.Input) =>
    Effect.suspend(() => {
      if (stuck >= maxConcurrent) return Effect.succeed<BoundedFsResult<A>>(BUSY);
      // Set the moment a slot is held, so the slot is never held without a running call.
      let running: Promise<BoundedFsResult<A>> | undefined;
      let settled = false;
      let countedStuck = false;
      const launch = () => {
        running = Promise.resolve()
          .then(run)
          .then(
            (value): BoundedFsResult<A> => ({ status: "done", value }),
            (cause): BoundedFsResult<A> => ({ status: "failed", cause }),
          )
          .finally(() => {
            settled = true;
            if (countedStuck) stuck--;
            releaseSlot();
          });
      };
      const acquire =
        inFlight < maxConcurrent
          ? Effect.sync(() => {
              inFlight++;
              launch();
            })
          : Effect.callback<void>((resume) => {
              const wake = () => {
                launch();
                resume(Effect.void);
              };
              waiters.add(wake);
              return Effect.sync(() => {
                waiters.delete(wake);
              });
            });
      return acquire.pipe(
        Effect.andThen(Effect.promise(() => running ?? Promise.resolve(BUSY))),
        Effect.timeoutOption(timeout),
        Effect.map(
          Option.getOrElse((): BoundedFsResult<A> => {
            if (running !== undefined && !settled) {
              countedStuck = true;
              stuck++;
            }
            return BUSY;
          }),
        ),
      );
    });
}

const ERRNO_REASONS: Readonly<Record<string, PlatformError.SystemErrorTag>> = {
  ENOENT: "NotFound",
  EACCES: "PermissionDenied",
  EPERM: "PermissionDenied",
  EEXIST: "AlreadyExists",
  EISDIR: "BadResource",
  ENOTDIR: "BadResource",
  ELOOP: "BadResource",
  EBUSY: "Busy",
};

/** The error Effect's FileSystem would raise for a bounded call that did not finish. */
export function boundedFsCallError(
  method: string,
  pathOrDescriptor: string,
  result: Exclude<BoundedFsResult<unknown>, { readonly status: "done" }>,
): PlatformError.PlatformError {
  if (result.status === "busy") {
    return PlatformError.systemError({
      _tag: "TimedOut",
      module: "FileSystem",
      method,
      pathOrDescriptor,
      description: "Filesystem did not respond in time",
    });
  }
  const errno = result.cause as NodeJS.ErrnoException | undefined;
  return PlatformError.systemError({
    _tag: (errno?.code && ERRNO_REASONS[errno.code]) || "Unknown",
    module: "FileSystem",
    method,
    pathOrDescriptor,
    syscall: errno?.syscall,
    cause: result.cause,
  });
}
