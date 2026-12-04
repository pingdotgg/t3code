import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";

/**
 * Work the AI line starts and does not wait for: a model answer, a launch, a report to the host.
 * The host calls into this line while it handles a group's command, so waiting there could wait
 * on that same command. Tests `drain` it.
 */
export class LanGroupAiBackground extends Context.Service<
  LanGroupAiBackground,
  {
    readonly run: <E>(name: string, effect: Effect.Effect<void, E>) => Effect.Effect<void>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/lanGroup/ai/background/LanGroupAiBackground") {}

export const layer = Layer.effect(
  LanGroupAiBackground,
  Effect.gen(function* () {
    const fibers = yield* FiberSet.make<void, never>();
    const run = Effect.fn("LanGroupAiBackground.run")(function* <E>(
      name: string,
      effect: Effect.Effect<void, E>,
    ) {
      yield* FiberSet.run(
        fibers,
        effect.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning(`LAN group AI: ${name} failed`, { cause }),
          ),
        ),
      );
    });
    return LanGroupAiBackground.of({ run, drain: FiberSet.awaitEmpty(fibers) });
  }),
);
