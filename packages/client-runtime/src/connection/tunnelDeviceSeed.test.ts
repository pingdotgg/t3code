import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeTunnelDeviceSeed } from "./tunnelDeviceSeed.ts";

// A second seed would sign the device out of every host that bound a session to the first.
it.effect("keeps one seed across concurrent connects, failed reads and launches", () =>
  Effect.gen(function* () {
    let stored: string | undefined;
    let locked = true;
    let made = 0;
    const launch = () =>
      makeTunnelDeviceSeed({
        read: Effect.suspend(() => (locked ? Effect.fail("locked") : Effect.succeed(stored))),
        write: (seed) =>
          Effect.andThen(
            Effect.yieldNow,
            Effect.sync(() => void (stored = seed)),
          ),
        randomBytes: (length) => new Uint8Array(length).fill(++made),
      });
    const seed = launch();
    expect(yield* Effect.flip(seed)).toBe("locked");
    locked = false;
    const [first, second] = yield* Effect.all([seed, seed], { concurrency: 2 });
    expect(second).toBe(first);
    expect(yield* launch()).toBe(first);
  }),
);
