import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Router } from "effect/ui";

import { AppRoute } from "../../routes.ts";
import * as T3ServerFixtures from "../../services/T3Server.test-fixtures.ts";
import { CheckAuth } from "./appCommands.ts";
import { AppMessage } from "./appSchema.ts";

const checkAuthAt = (url: string, pairedFromUrl: boolean) => {
  const history = Router.memoryHistory(url);
  return {
    history,
    layer: CheckAuth.layer.pipe(
      Layer.provideMerge(Router.memory({ routes: AppRoute, history })),
      Layer.provide(T3ServerFixtures.makeMemory({ pairedFromUrl })),
    ),
  };
};

it.effect("a pairing token in the URL leaves it through the Router, and /pair opens home", () =>
  Effect.gen(function* () {
    const { history, layer } = checkAuthAt("/pair?token=secret", true);
    const message = yield* CheckAuth.make({}).effect.pipe(Effect.provide(layer));
    assert.deepStrictEqual(message, AppMessage.CheckedAuth({ authenticated: true, reason: "" }));
    assert.strictEqual(history.current().url, "/");
  }),
);

it.effect("pairing from a page's URL keeps the page and its own search", () =>
  Effect.gen(function* () {
    const { history, layer } = checkAuthAt("/new?project=p1&token=secret", true);
    yield* CheckAuth.make({}).effect.pipe(Effect.provide(layer));
    assert.strictEqual(history.current().url, "/new?project=p1");
  }),
);

it.effect("an existing session leaves the URL alone", () =>
  Effect.gen(function* () {
    const { history, layer } = checkAuthAt("/pair?token=secret", false);
    yield* CheckAuth.make({}).effect.pipe(Effect.provide(layer));
    assert.strictEqual(history.current().url, "/pair?token=secret");
  }),
);
