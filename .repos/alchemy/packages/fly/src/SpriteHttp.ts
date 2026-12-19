import { SpritesCredentials, SpritesCredentialsFromEnv } from "@distilled.cloud/fly-io";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import { bindSpritesToken } from "./Credentials.ts";
import type { Sprite } from "./Sprite.ts";

/**
 * Shared scaffolding for HTTP-backed Fly Sprite bindings.
 *
 * Captures ambient Sprites credentials during stack-eval (so Actions work
 * in-process) and `yield*`s the Sprites token plus sprite `name` so
 * RuntimeContext.set runs. Runtime calls inside a deployed host read
 * `SPRITES_TOKEN` via {@link SpritesCredentialsFromEnv} after Platform copies
 * `runtimeContext.env` onto the host. The Sprites API rejects a Fly token,
 * so the org token is never bound here.
 *
 * NOT exported from `index.ts`.
 */
export const makeHttpSpriteBinding = <Client>(options: {
  makeClient: (auth: SpriteAuth, spriteName: Effect.Effect<string>) => Client;
}) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<SpritesCredentials | HttpClient.HttpClient>();

    return Effect.fn(function* (sprite: Sprite) {
      yield* bindSpritesToken().pipe(Effect.provideContext(context));
      const name = yield* sprite.name;
      return options.makeClient(makeSpriteAuth(context), name);
    });
  });

export interface SpriteAuth {
  authorize: <A, E>(
    eff: Effect.Effect<A, E, SpritesCredentials | HttpClient.HttpClient>,
  ) => Effect.Effect<A, E, RuntimeContext>;
}

export const makeSpriteAuth = (
  ambient: Context.Context<SpritesCredentials | HttpClient.HttpClient>,
): SpriteAuth => ({
  authorize: (eff) => {
    if (globalThis.__ALCHEMY_RUNTIME__) {
      // Without `SPRITES_TOKEN` the env layer fails when it is built; `authorize`
      // adds no error, so that dies.
      return eff.pipe(
        Effect.provide(
          Layer.mergeAll(Layer.orDie(SpritesCredentialsFromEnv), FetchHttpClient.layer),
        ),
      );
    }
    return eff.pipe(Effect.provideContext(ambient));
  },
});
