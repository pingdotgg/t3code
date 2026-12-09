import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

interface IdleCallbackGlobal {
  readonly requestIdleCallback?: (
    callback: () => void,
    options?: { readonly timeout: number },
  ) => number;
  readonly cancelIdleCallback?: (handle: number) => void;
  readonly document?: unknown;
}

// Wait for browser idle before running cache encoding so persistence stays off scroll and input frames.
const waitForHostIdle = Effect.callback<void>((resume) => {
  const host = globalThis as IdleCallbackGlobal;
  if (typeof host.requestIdleCallback !== "function" || host.document === undefined) {
    resume(Effect.void);
    return;
  }
  const handle = host.requestIdleCallback(() => resume(Effect.void), { timeout: 2_000 });
  return Effect.sync(() => {
    host.cancelIdleCallback?.(handle);
  });
});

// Do not debounce upstream: its consumer can retain an older snapshot during a save.
export const runCachePersistence = Effect.fn("runCachePersistence")(function* <A, E, R>(
  queue: Queue.Queue<A>,
  persist: (value: A) => Effect.Effect<void, E, R>,
  interval: Duration.Input = "10 seconds",
  options?: {
    readonly shouldSkip?: (value: A) => Effect.Effect<boolean>;
  },
) {
  const takeLatest = Effect.fn("takeLatest")(function* (initial: A) {
    yield* waitForHostIdle;
    return Option.getOrElse(yield* Queue.poll(queue), () => initial);
  });
  let next = yield* Queue.take(queue);
  yield* Effect.sleep("500 millis");
  next = yield* takeLatest(next);
  while (true) {
    const skip = options?.shouldSkip !== undefined ? yield* options.shouldSkip(next) : false;
    if (!skip) {
      yield* persist(next);
      yield* Effect.sleep(interval);
    }
    next = yield* Queue.take(queue);
    next = yield* takeLatest(next);
  }
});
