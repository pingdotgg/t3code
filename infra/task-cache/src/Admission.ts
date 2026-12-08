import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class AdmissionRejected extends Schema.TaggedError<AdmissionRejected>()(
  "AdmissionRejected",
  {},
) {}

export class Admission extends Context.Service<
  Admission,
  {
    readonly withPermit: <A, E, R>(
      store: boolean,
      task: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | AdmissionRejected, R>;
  }
>()("@t3tools/task-cache/Admission") {}

export interface AdmissionOptions {
  readonly reads: number;
  readonly stores: number;
  readonly readWaitMs: number;
  readonly storeWaitMs: number;
  readonly pollMs: number;
}

// Vite+ sends one fetch per task and uploads as tasks finish, so slots free within milliseconds
// (reads) or seconds (uploads) of a burst. The waits match the vendored upstream admission.
export const defaults: AdmissionOptions = {
  reads: 4,
  stores: 2,
  readWaitMs: 10_000,
  storeWaitMs: 30_000,
  pollMs: 50,
};

export const make = Effect.fn("TaskCache.Admission.make")(function* (
  options: AdmissionOptions = defaults,
) {
  const stores = yield* Semaphore.make(options.stores);
  const reads = yield* Semaphore.make(options.reads);
  return Admission.of({
    // The caller owns the request span; admission adds no second span per request.
    withPermit: Effect.fnUntraced(function* (store, task) {
      // Never wait on a permit another request releases: Workers cannot resume one request's
      // fiber from another's async context. Each waiter re-polls on its own timer instead.
      const started = yield* Clock.currentTimeMillis;
      const until = started + (store ? options.storeWaitMs : options.readWaitMs);
      let polls = 0;
      const annotate = (now: number) =>
        Effect.annotateCurrentSpan({
          "cache.admission_wait_ms": now - started,
          "cache.admission_polls": polls,
        });
      while (true) {
        const result = yield* (store ? stores : reads).withPermitsIfAvailable(1)(
          Clock.currentTimeMillis.pipe(Effect.flatMap(annotate), Effect.andThen(task)),
        );
        if (Option.isSome(result)) return result.value;
        const now = yield* Clock.currentTimeMillis;
        if (now >= until) {
          yield* annotate(now);
          return yield* new AdmissionRejected();
        }
        polls++;
        yield* Effect.sleep(Math.min(options.pollMs, until - now));
      }
    }),
  });
});

export const layer = Layer.effect(Admission, make());
