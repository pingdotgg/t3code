import { EnvironmentId, PullRequestRef, PullRequestSummary } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Query } from "effect/ui";

import { SidebarApi, SidebarError } from "../services/SidebarApi.ts";
import { environmentRouter } from "./environment.ts";

/**
 * A linked pull request's live summary from its host, as apps/web's linkedPullRequestDetailAtom:
 * fresh for a minute and polled every minute while a row on screen shows it, dropped soon after.
 */
export class LivePullRequestSummary extends Query.Service<LivePullRequestSummary>()(
  "sidebar/LivePullRequestSummary",
  {
    args: { environmentId: EnvironmentId, ...PullRequestRef.fields },
    success: PullRequestSummary,
    error: SidebarError,
    staleTime: "60 seconds",
    refetchInterval: "60 seconds",
    idleTimeToLive: "5 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<SidebarApi>();
      return ({ environmentId, ...ref }) =>
        route.effect(
          environmentId,
          Effect.flatMap(SidebarApi, (api) => api.pullRequestSummary(ref)),
        );
    }),
  );
}
