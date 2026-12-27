import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { SettingsDataApi } from "../services/SettingsDataApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A checkout's t3.json, as apps/web's readT3ProjectFile reads it: null when it has none or it
 * can't be read. Kept 30 seconds, as apps/web's project file queries are.
 */
export class GetT3ProjectFile extends Query.Service<GetT3ProjectFile>()(
  "projects/GetT3ProjectFile",
  {
    args: { environmentId: EnvironmentId, cwd: Schema.String },
    success: Schema.NullOr(T3ProjectFile),
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SettingsDataApi>();
      return ({ environmentId, cwd }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SettingsDataApi, (data) => data.projectFile(cwd)),
        );
    }),
  );
}
