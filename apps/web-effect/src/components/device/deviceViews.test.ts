import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { DeviceViews, type DeviceViewHandle } from "./deviceStream.ts";

const handle = (): DeviceViewHandle => ({
  client: {} as DeviceViewHandle["client"],
  screen: () => null,
  resetPose: () => {},
  cancelInput: () => {},
});

layer(DeviceViews.layer)("DeviceViews", (it) => {
  it.effect("finds a mounted view's handle until its mount scope closes", () =>
    Effect.gen(function* () {
      const views = yield* DeviceViews;
      const mounted = handle();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* views.register("panel:device", mounted);
          assert.strictEqual(Option.getOrNull(views.get("panel:device")), mounted);
          assert.isTrue(Option.isNone(views.get("panel:other")));
        }),
      );
      assert.isTrue(Option.isNone(views.get("panel:device")));
    }),
  );

  it.effect("a remount's handle outlives the previous mount's release", () =>
    Effect.gen(function* () {
      const views = yield* DeviceViews;
      const previous = yield* Scope.make();
      yield* views.register("panel:device", handle()).pipe(Scope.provide(previous));
      const next = yield* Scope.make();
      const remounted = handle();
      yield* views.register("panel:device", remounted).pipe(Scope.provide(next));
      yield* Scope.close(previous, Exit.void);
      assert.strictEqual(Option.getOrNull(views.get("panel:device")), remounted);
      yield* Scope.close(next, Exit.void);
    }),
  );
});
