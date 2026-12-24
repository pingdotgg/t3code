import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

export interface RestartGateShape {
  /** Nests: a pause cannot start while an outer one runs. */
  readonly admit: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** `admit` for a caller that nobody would call again: a pause runs `whilePaused` instead. */
  readonly admitOr: <A, E, R, E2, R2>(
    effect: Effect.Effect<A, E, R>,
    whilePaused: Effect.Effect<A, E2, R2>,
  ) => Effect.Effect<A, E | E2, R | R2>;
  /** Lets what was admitted finish, then holds back the rest until the scope closes. */
  readonly pause: Effect.Effect<void, never, Scope.Scope>;
}

export const make = (): RestartGateShape => {
  const slots = Semaphore.makeUnsafe(Number.MAX_SAFE_INTEGER);
  const admitOr: RestartGateShape["admitOr"] = (effect, whilePaused) =>
    slots
      .withPermitsIfAvailable(1)(effect)
      .pipe(Effect.flatMap(Option.match({ onNone: () => whilePaused, onSome: Effect.succeed })));
  return {
    // The wait ends with the server also for a caller that cannot be interrupted, or that caller
    // would keep the server from stopping.
    admit: (effect) =>
      admitOr(
        effect,
        Effect.interruptibleMask((restore) => slots.withPermits(1)(restore(effect))),
      ),
    admitOr,
    pause: slots.takeScoped(Number.MAX_SAFE_INTEGER),
  };
};

/**
 * Whatever can start a turn passes through `admit` before it stores anything. An update holds
 * `pause` from its last check for work until this server stops, so the restart cuts nothing off
 * and nothing waiting is lost: a client still has its message, a caller sees the connection drop,
 * and a scheduled run or a stored webhook is still due when the server is back.
 */
export const RestartGate = Context.Reference<RestartGateShape>("t3/restartGate", {
  defaultValue: make,
});
