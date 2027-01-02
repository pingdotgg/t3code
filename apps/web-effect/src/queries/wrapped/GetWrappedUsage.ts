import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { queryPersistenceKey } from "@t3tools/client-runtime/state/runtime";
import {
  USAGE_SUMMARY_QUERY_LABEL,
  usageSummaryPersistence,
} from "@t3tools/client-runtime/state/server";
import { wrappedUsageInput } from "@t3tools/client-runtime/state/wrapped";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { UsageSummary } from "@t3tools/contracts/usage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { makeQueryStore } from "../../services/connection/cacheStore.ts";
import { UsageError, UsageRequestError } from "../../services/UsageApi.ts";
import { WorkflowsApi } from "../../services/WorkflowsApi.ts";
import { environmentRouter } from "../environment.ts";

/**
 * What every tool on one machine spent since `since`, as apps/web's Wrapped reads
 * `serverEnvironment.usageSummary`, saved under its key: an offline machine answers with what was
 * saved. `answered` counts usage access answers, so an answer reads again.
 */
export class GetWrappedUsage extends Query.StreamService<GetWrappedUsage>()(
  "wrapped/GetWrappedUsage",
  {
    args: {
      environmentId: EnvironmentId,
      connected: Schema.Boolean,
      since: Schema.Number,
      answered: Schema.Number,
    },
    success: UsageSummary,
    error: UsageError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<WorkflowsApi>();
      // apps/web's per-query cache; a host that provides none (tests) gets this app's database.
      const store = (yield* EnvironmentQueryStore) ?? (yield* makeQueryStore);
      const persisted = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.provideService(effect, EnvironmentQueryStore, store);
      return ({ environmentId, connected, since }) => {
        const input = wrappedUsageInput(since);
        const key = queryPersistenceKey(USAGE_SUMMARY_QUERY_LABEL, input);
        const saved = Stream.fromEffect(
          persisted(usageSummaryPersistence.load(environmentId, key)),
        ).pipe(
          Stream.flatMap((summary) =>
            Option.isSome(summary) ? Stream.make(summary.value) : Stream.empty,
          ),
        );
        if (!connected) {
          return Stream.concat(
            saved,
            // As apps/web's query fails for a machine that is not connected.
            Stream.fail(new UsageRequestError({ operation: "summary", cause: "offline" })),
          ).pipe(Stream.take(1));
        }
        return Stream.concat(
          saved,
          route
            .stream(
              environmentId,
              Stream.unwrap(Effect.map(WorkflowsApi, (api) => api.usage.summary(input, false))),
            )
            .pipe(
              Stream.tap((summary) =>
                persisted(usageSummaryPersistence.save(environmentId, key, summary)),
              ),
            ),
        );
      };
    }),
  );
}
