import { Query } from "effect/ui";
import { IssueTrackerConnectionList, EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsIssueTrackersTag } from "../../domain/settings/AgentsSourceControlModel.ts";

export class GetIssueTrackers extends Query.Service<GetIssueTrackers>()(
  "settings-agents/GetIssueTrackers",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: IssueTrackerConnectionList,
    error: Schema.String,
    staleTime: "30 seconds",
    tags: [AgentsIssueTrackersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () =>
        api.issueTrackers.pipe(Effect.mapError(SettingsAgentsApi.settingsAgentsErrorText));
    }),
  );
}
