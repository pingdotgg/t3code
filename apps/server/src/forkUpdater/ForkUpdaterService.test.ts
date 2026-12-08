import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ForkUpdaterService from "./ForkUpdaterService.ts";

function setPreviewEnv(value: string | undefined): string | undefined {
  const previous = process.env.T3_FORK_UPDATE_PREVIEW;
  if (value === undefined) {
    delete process.env.T3_FORK_UPDATE_PREVIEW;
  } else {
    process.env.T3_FORK_UPDATE_PREVIEW = value;
  }
  return previous;
}

describe("ForkUpdaterService", () => {
  it.effect("transitions from ready to rebuilding on restart when preview override is set", () =>
    Effect.gen(function* () {
      const previous = setPreviewEnv("ready");
      const layer = ForkUpdaterService.layer.pipe(
        Layer.provide(
          Layer.mock(Scheduler.Scheduler)({
            register: () => Effect.void,
          }),
        ),
      );
      try {
        yield* Effect.gen(function* () {
          const service = yield* ForkUpdaterService.ForkUpdaterService;
          const checked = yield* service.check();
          assert.equal(checked.enabled, true);
          assert.equal(checked.phase, "ready");
          assert.equal(checked.aheadCount, 2);

          const restarting = yield* service.restart();
          assert.equal(restarting.phase, "rebuilding");
        }).pipe(Effect.provide(layer));
      } finally {
        setPreviewEnv(previous);
      }
    }),
  );
});
