import { assert, it } from "@effect/vitest";
import { parseIrohUrl } from "@t3tools/shared/irohUrl";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopIrohForwards from "../../iroh/DesktopIrohForwards.ts";
import { resolveIroh } from "./iroh.ts";

const address = `iroh://${"ab".repeat(32)}/`;

it.effect("carries a failure to the renderer as data, which cannot read an Error from main", () =>
  Effect.gen(function* () {
    const resolved = { httpBaseUrl: "http://127.0.0.1:41000/", wsBaseUrl: "ws://127.0.0.1:41000/" };
    const layer = Layer.succeed(
      DesktopIrohForwards.DesktopIrohForwards,
      DesktopIrohForwards.DesktopIrohForwards.of({
        resolve: (irohUrl) =>
          parseIrohUrl(irohUrl) === null
            ? Effect.fail(new DesktopIrohForwards.DesktopIrohResolveError({ reason: "invalid" }))
            : Effect.succeed(resolved),
        closeAll: Effect.void,
      }),
    );
    const run = (irohUrl: string) => resolveIroh.handler(irohUrl).pipe(Effect.provide(layer));

    assert.deepEqual(yield* run(address), resolved);
    assert.deepEqual(yield* run("https://example.com/"), {
      reason: "invalid",
      detail: "Not an iroh address.",
    });
  }),
);
