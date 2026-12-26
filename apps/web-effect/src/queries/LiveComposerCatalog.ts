import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ComposerCatalog } from "../domain/composer/composerSchemas.ts";
import { ComposerApi } from "../services/ComposerApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * One environment's provider catalog for the composer: models with their option descriptors,
 * skills, slash commands, keybindings and runtime modes. The latest, then each change.
 */
export class LiveComposerCatalog extends Query.StreamService<LiveComposerCatalog>()(
  "composer/LiveComposerCatalog",
  {
    args: { environmentId: EnvironmentId },
    success: ComposerCatalog,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ComposerApi>();
      return ({ environmentId }) =>
        route.stream(environmentId, Stream.unwrap(Effect.map(ComposerApi, (api) => api.catalog)));
    }),
  );
}
