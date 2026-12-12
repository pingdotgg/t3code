import * as Effect from "effect/Effect";

import { forkParked } from "../serverActivation.ts";
import { LaunchFence, launchRefusalCount } from "./LaunchFence.ts";

export const start = Effect.fn("FenceReleaseRecovery.start")(function* (input: {
  readonly initiallyHeld: boolean;
  readonly recover: Effect.Effect<void>;
}) {
  const fence = yield* LaunchFence;
  yield* forkParked(
    Effect.gen(function* () {
      let wasHeld = input.initiallyHeld;
      let recoveredRefusals = 0;
      while (true) {
        const refusals = yield* launchRefusalCount;
        const held = (yield* fence.read) !== null;
        if (!held && (wasHeld || refusals > recoveredRefusals)) {
          yield* input.recover;
          recoveredRefusals = refusals;
        }
        wasHeld = held;
        yield* Effect.sleep("5 seconds");
      }
    }),
  );
});
