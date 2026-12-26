import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { ComposerApi } from "../services/ComposerApi.ts";
import { environmentRouter } from "./environment.ts";

/** Whether the project tracks repository folders of its own. */
export class LiveProjectTracksFolders extends Query.StreamService<LiveProjectTracksFolders>()(
  "project/LiveProjectTracksFolders",
  {
    args: { environmentId: EnvironmentId, projectId: ProjectId },
    success: Schema.Boolean,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ComposerApi>();
      return ({ environmentId, projectId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(ComposerApi, (composer) => composer.tracksFolders(projectId))),
        );
    }),
  );
}
