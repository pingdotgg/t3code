import { Query } from "effect/ui";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";

/**
 * Projects and threads with the archived ones, shared by the Projects and Archived pages. The
 * key carries the sidebar's project ids, so a project added or removed elsewhere refetches it.
 */
export class GetArchiveSnapshot extends Query.Service<GetArchiveSnapshot>()(
  "settingsData/GetArchiveSnapshot",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId), projectIds: Schema.String },
    success: SettingsDataApi.DataArchiveSnapshot,
    error: Schema.String,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return () => api.archiveSnapshot.pipe(Effect.mapError(SettingsDataApi.dataErrorText));
    }),
  );
}
