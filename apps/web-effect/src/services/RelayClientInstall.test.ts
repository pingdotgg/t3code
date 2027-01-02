import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as RelayClientInstall from "./RelayClientInstall.ts";

layer(RelayClientInstall.layer.pipe(Layer.provideMerge(AtomRegistry.layer)), {
  buildPerTest: true,
})("RelayClientInstall", (it) => {
  const view = Effect.map(AtomRegistry.AtomRegistry, (registry) =>
    registry.get(RelayClientInstall.InstallState.atom),
  );

  it.effect("asks through the shared state, then shows the install the user agreed to", () =>
    Effect.gen(function* () {
      const install = yield* RelayClientInstall.RelayClientInstall;
      const asked = yield* install.confirm("1.2.0").pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(yield* view, { status: "confirming", version: "1.2.0" });

      yield* install.respond(true);
      assert.isTrue(yield* Fiber.join(asked));
      yield* install.progress({ type: "progress", stage: "downloading" });
      assert.deepStrictEqual(yield* view, {
        status: "installing",
        version: "1.2.0",
        stage: "downloading",
      });

      yield* install.finish;
      assert.deepStrictEqual(yield* view, { status: "idle" });
    }),
  );

  it.effect("a second ask while one is open fails, and a cancel answers false", () =>
    Effect.gen(function* () {
      const install = yield* RelayClientInstall.RelayClientInstall;
      const asked = yield* install.confirm("1.2.0").pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      const busy = yield* install.confirm("1.3.0").pipe(Effect.flip);
      assert.strictEqual(busy.activeVersion, "1.2.0");

      yield* install.respond(false);
      assert.isFalse(yield* Fiber.join(asked));
      assert.deepStrictEqual(yield* view, { status: "idle" });
    }),
  );
});
