import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

type WorkKind = "active_run" | "remote_client" | "terminal_process";

export class QuietRestartDrainingError extends Schema.TaggedError<QuietRestartDrainingError>()(
  "QuietRestartDrainingError",
  {},
) {
  override get message(): string {
    return "The server is restarting for an update. Try again shortly.";
  }
}

export const make = Effect.fn("QuietRestartAdmission.make")(function* () {
  const mutex = yield* Semaphore.make(1);
  const lease = yield* Ref.make<string | null>(null);
  const inFlight = yield* Ref.make({ active_run: 0, remote_client: 0, terminal_process: 0 });
  const isDraining = Ref.get(lease).pipe(Effect.map((requestId) => requestId !== null));

  const admit = <A, E, R>(kind: WorkKind, work: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      mutex.withPermits(1)(
        Effect.gen(function* () {
          if (yield* isDraining) return yield* new QuietRestartDrainingError();
          yield* Ref.update(inFlight, (counts) => ({ ...counts, [kind]: counts[kind] + 1 }));
        }),
      ),
      () => work,
      () => Ref.update(inFlight, (counts) => ({ ...counts, [kind]: counts[kind] - 1 })),
    );

  // Work refused while draining has no other retry, so a release lets its owners start it again.
  const releaseListeners = yield* Ref.make<ReadonlyArray<Effect.Effect<void>>>([]);
  const onLeaseReleased = (listener: Effect.Effect<void>) =>
    Ref.update(releaseListeners, (listeners) => [...listeners, listener]);
  const releaseLease = (requestId: string) =>
    mutex
      .withPermits(1)(
        Ref.modify(lease, (current) => (current === requestId ? [true, null] : [false, current])),
      )
      .pipe(
        Effect.flatMap((released) =>
          released
            ? Ref.get(releaseListeners).pipe(
                Effect.flatMap((listeners) =>
                  Effect.forEach(
                    listeners,
                    (listener) =>
                      listener.pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning("Quiet restart lease release listener failed", {
                            cause,
                          }),
                        ),
                      ),
                    { discard: true },
                  ),
                ),
              )
            : Effect.void,
        ),
      );

  return { mutex, lease, inFlight, isDraining, admit, onLeaseReleased, releaseLease };
});

export class QuietRestartAdmission extends Context.Service<
  QuietRestartAdmission,
  Effect.Success<ReturnType<typeof make>>
>()("t3/desktopUpdate/QuietRestartAdmission") {}

export const layer = Layer.effect(QuietRestartAdmission, make());

export const optional = Effect.serviceOption(QuietRestartAdmission).pipe(
  Effect.map(Option.getOrUndefined),
);
