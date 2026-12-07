import { EnvironmentId, PullRequestRef, PullRequestSummary } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Query } from "effect/ui";

import { watchedValue } from "../lib/watchedValue.ts";
import { SidebarApi, SidebarError } from "../services/SidebarApi.ts";
import { environmentRouter } from "./environment.ts";

export type LivePullRequestArgs = PullRequestRef & { readonly environmentId: EnvironmentId };

/** The key a pull request's live summary is held under. */
export const livePullRequestKey = (args: LivePullRequestArgs) =>
  [args.environmentId, args.projectId, args.host ?? "", args.repository, args.number].join(
    "\u0000",
  );

/**
 * Summaries that no longer change, by `livePullRequestKey`: apps/web's linked summary stops
 * refreshing once a pull request is merged (its `isFinal`), and its rows keep showing it.
 */
export const PullRequestFinals = Context.Reference("sidebar/PullRequestFinals", {
  defaultValue: () => watchedValue<Readonly<Record<string, PullRequestSummary>>>({}),
});

/**
 * A linked pull request's live summary from its host, as apps/web's linkedPullRequestDetailAtom:
 * fresh for a minute and polled every minute while a row on screen shows it, dropped soon after.
 * A merged answer is final: it moves to `PullRequestFinals` and is not asked again.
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
      const finals = yield* PullRequestFinals;
      return (args) => {
        const { environmentId, ...ref } = args;
        return route
          .effect(
            environmentId,
            Effect.flatMap(SidebarApi, (api) => api.pullRequestSummary(ref)),
          )
          .pipe(
            Effect.tap((summary) =>
              summary.state === "merged"
                ? Effect.sync(() =>
                    finals.set({ ...finals.get(), [livePullRequestKey(args)]: summary }),
                  )
                : Effect.void,
            ),
          );
      };
    }),
  );
}

/** The final summaries, as they arrive. */
export class FinalPullRequestSummaries extends Query.StreamService<FinalPullRequestSummaries>()(
  "sidebar/FinalPullRequestSummaries",
  { args: {}, success: Schema.Record(Schema.String, PullRequestSummary) },
) {
  static readonly layer = this.toLayer(
    Effect.map(PullRequestFinals, (finals) => () => finals.changes),
  );
}
