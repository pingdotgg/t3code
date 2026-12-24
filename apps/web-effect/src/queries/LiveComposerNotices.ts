import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ComposerEnvironmentNotices } from "../domain/composer/composerSchemas.ts";
import { ComposerApi } from "../services/ComposerApi.ts";
import { environmentRouter } from "./environment.ts";

/** The notices the composer shows for one environment: its connection and a server update. */
export class LiveComposerNotices extends Query.StreamService<LiveComposerNotices>()(
  "composer/LiveComposerNotices",
  {
    args: { environmentId: EnvironmentId },
    success: ComposerEnvironmentNotices,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ComposerApi>();
      return ({ environmentId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ComposerApi, (api) => api.notices(environmentId))),
        );
    }),
  );
}
