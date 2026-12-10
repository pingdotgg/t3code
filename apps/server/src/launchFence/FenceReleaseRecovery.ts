import * as Effect from "effect/Effect";

import { forkParked } from "../serverActivation.ts";
import { LaunchFence } from "./LaunchFence.ts";

export const start = Effect.fn("FenceReleaseRecovery.start")(function* (input: {
  readonly initiallyHeld: boolean;
  readonly recover: Effect.Effect<void>;
}) {
  const fence = yield* LaunchFence;
  yield* forkParked(
    Effect.gen(function* () {
      let wasHeld = input.initiallyHeld;
      while (true) {
        const held = (yield* fence.read) !== null;
        if (wasHeld && !held) yield* input.recover;
        wasHeld = held;
        yield* Effect.sleep("5 seconds");
      }
    }),
  );
});
