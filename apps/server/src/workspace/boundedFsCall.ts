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
export function makeBoundedFsCall(maxConcurrent: number) {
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

  const enqueue = <A>(run: () => Promise<A>) => {
    if (stuck >= maxConcurrent) return undefined;

    let state: "queued" | "running" | "stuck" | "settled" = "queued";
    const { promise, resolve } = Promise.withResolvers<BoundedFsResult<A>>();
    const settle = (result: BoundedFsResult<A>) => {
      if (state === "stuck") stuck--;
      state = "settled";
      releaseSlot();
      resolve(result);
    };
    const launch = () => {
      state = "running";
      void (async () => run())().then(
        (value) => settle({ status: "done", value }),
        (cause: unknown) => settle({ status: "failed", cause }),
      );
    };
    if (inFlight < maxConcurrent) {
      inFlight++;
      launch();
    } else {
      waiters.add(launch);
    }

    return {
      promise,
      wait: (timeout: Duration.Input) =>
        Effect.promise(() => promise).pipe(
          Effect.timeoutOption(timeout),
          Effect.map(
            Option.getOrElse((): BoundedFsResult<A> => {
              if (state === "running") {
                state = "stuck";
                stuck++;
              }
              return BUSY;
            }),
          ),
        ),
      cancelPending() {
        if (!waiters.delete(launch)) return false;
        state = "settled";
        resolve(BUSY);
        return true;
      },
    };
  };

  const call: BoundedFsCall = (run, timeout) =>
    Effect.acquireUseRelease(
      Effect.sync(() => enqueue(run)),
      (request) => request?.wait(timeout) ?? Effect.succeed(BUSY),
      (request) => Effect.sync(() => void request?.cancelPending()),
    );

  return Object.assign(call, { enqueue });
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
