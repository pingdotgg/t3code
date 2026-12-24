import * as Query from "effect/ui/Query";
import { IssueTrackerConnectionList } from "@t3tools/contracts/issue";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsIssueTrackersTag } from "../../domain/settings/AgentsSourceControlModel.ts";

export class GetIssueTrackers extends Query.Service<GetIssueTrackers>()(
  "settings-agents/GetIssueTrackers",
  {
    args: { environmentId: Schema.NullOr(EnvironmentId) },
    success: IssueTrackerConnectionList,
    error: SettingsAgentsApi.SettingsAgentsError,
    staleTime: "30 seconds",
    tags: [AgentsIssueTrackersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return () => api.issueTrackers;
    }),
  );
}
