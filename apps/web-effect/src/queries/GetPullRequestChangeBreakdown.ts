import { EnvironmentId, PullRequestChangeBreakdown, PullRequestRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Query } from "effect/ui";

import { SourceControlApi, SourceControlError } from "../services/SourceControlApi.ts";

/**
 * A pull request's changed lines split by kind of file, which the thread details card's hover
 * shows, as apps/web's pullRequestEnvironment.changeBreakdown.
 */
export class GetPullRequestChangeBreakdown extends Query.Service<GetPullRequestChangeBreakdown>()(
  "pullRequests/GetPullRequestChangeBreakdown",
  {
    args: { environmentId: EnvironmentId, ...PullRequestRef.fields },
    success: PullRequestChangeBreakdown,
    error: SourceControlError,
    staleTime: "60 seconds",
    idleTimeToLive: "60 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SourceControlApi, (api) => (args) => api.pullRequestChangeBreakdown(args)),
  );
}
