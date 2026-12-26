import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ToolActivityNativeAppReference } from "@t3tools/contracts/providerRuntime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { ThreadApi } from "../services/ThreadApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A short-lived URL for the icon of the app a tool drove, as apps/web's NativeAppToolActivityIcon
 * mints it. `null` when the host cannot serve it, and the row keeps its glyph.
 */
export class GetNativeAppIconUrl extends Query.Service<GetNativeAppIconUrl>()(
  "thread/GetNativeAppIconUrl",
  {
    args: { environmentId: EnvironmentId, app: ToolActivityNativeAppReference },
    success: Schema.NullOr(Schema.String),
    // Minted URLs are short-lived; a row scrolled back into view mints again after this.
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ThreadApi>();
      return ({ environmentId, app }) =>
        route
          .effect(
            environmentId,
            Effect.flatMap(ThreadApi, (api) => api.assetUrl({ _tag: "native-app-icon", app })),
          )
          .pipe(
            Effect.map((url): string | null => url),
            Effect.orElseSucceed(() => null),
          );
    }),
  );
}
