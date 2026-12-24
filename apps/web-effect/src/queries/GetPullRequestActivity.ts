import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PullRequestActivity, PullRequestRef } from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

import { SourceControlApi, SourceControlError } from "../services/SourceControlApi.ts";

/**
 * A pull request's comments, conversations and commits, which a link to one of them shows in its
 * hover card, as apps/web's pullRequestEnvironment.activity.
 */
export class GetPullRequestActivity extends Query.Service<GetPullRequestActivity>()(
  "pullRequests/GetPullRequestActivity",
  {
    args: { environmentId: EnvironmentId, ...PullRequestRef.fields },
    success: PullRequestActivity,
    error: SourceControlError,
    staleTime: "60 seconds",
    idleTimeToLive: "60 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SourceControlApi, (api) => (args) => api.pullRequestActivity(args)),
  );
}
