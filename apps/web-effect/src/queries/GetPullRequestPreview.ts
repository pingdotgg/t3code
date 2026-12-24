import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PullRequestPreview, PullRequestRef } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { SourceControlApi, SourceControlError } from "../services/SourceControlApi.ts";

/** What a pull request link's hover card shows, as apps/web's pullRequestEnvironment.previewCard. */
export class GetPullRequestPreview extends Query.Service<GetPullRequestPreview>()(
  "pullRequests/GetPullRequestPreview",
  {
    args: { environmentId: EnvironmentId, ...PullRequestRef.fields },
    success: PullRequestPreview,
    error: SourceControlError,
    staleTime: "60 seconds",
    idleTimeToLive: "60 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SourceControlApi, (api) => (args) => api.pullRequestPreview(args)),
  );
}
