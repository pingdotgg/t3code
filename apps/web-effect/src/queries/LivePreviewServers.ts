import { DiscoveredLocalServer } from "@t3tools/contracts/preview";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { PreviewApi, PreviewRequestError } from "../services/PreviewApi.ts";
import { environmentRouter } from "./environment.ts";

/** The local dev servers one environment has discovered, as it finds and loses them. */
export class LivePreviewServers extends Query.StreamService<LivePreviewServers>()(
  "preview/LivePreviewServers",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Array(DiscoveredLocalServer),
    error: PreviewRequestError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<PreviewApi>();
      return ({ environmentId }) =>
        route.stream(
          environmentId,
          Stream.unwrap(Effect.map(PreviewApi, (api) => api.discoveredServers)),
        );
    }),
  );
}
