import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { fakeDesktopBridge } from "../../../testkit/FakeDesktop.ts";
import { makePlayApp } from "../../../testkit/PlayApp.ts";
import * as PortForwards from "./PortForwards.ts";

it.effect("a refused forward keeps the desktop's text out of its message", () =>
  Effect.gen(function* () {
    const app = makePlayApp({
      desktop: {
        preview: {
          ...fakeDesktopBridge().preview,
          forwardPort: () =>
            Promise.reject(
              new Error("Error invoking remote method 'forward': SpawnError: token=abc leaked"),
            ),
        },
      },
    });
    const forwards = Context.get(
      yield* Layer.build(Layer.fresh(PortForwards.layer).pipe(Layer.provide(app))),
      PortForwards.PortForwards,
    );
    const error = yield* Effect.flip(forwards.forward(EnvironmentId.make("remote"), 3000));
    assert.deepStrictEqual([error.reason, error.detail], ["failed", "token=abc leaked"]);
    assert.notInclude(error.message, "token=abc");
  }).pipe(Effect.scoped),
);
