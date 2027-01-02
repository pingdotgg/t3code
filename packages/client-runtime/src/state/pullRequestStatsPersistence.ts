import {
  PullRequestDiffStat,
  PullRequestListStatsInput,
  type PullRequestListStatsResult,
  type PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";

const requestKey = Schema.fromJsonString(Schema.Tuple([Schema.String, PullRequestListStatsInput]));
// Hosts and repository names are case-insensitive, and a server answers in its project's
// spelling, not the request's: one row per pull request, whichever spelling asks for it.
const statKey = (ref: PullRequestRef) =>
  JSON.stringify([
    "pull-request-stat",
    ref.projectId,
    ref.host?.toLowerCase() ?? "",
    ref.repository.toLowerCase(),
    ref.number,
  ]);

export function persistPullRequestStats(): QueryPersistence<PullRequestListStatsResult> {
  const row = persistQuery(PullRequestDiffStat);
  return {
    load: Effect.fn("pullRequestStatsPersistence.load")(
      function* (environmentId, key) {
        const [, input] = yield* Schema.decodeEffect(requestKey)(key);
        const rows = yield* Effect.forEach(
          input.refs,
          (ref) => row.load(environmentId, statKey(ref)),
          { concurrency: "unbounded" },
        );
        const stats = rows.flatMap((value) => (Option.isSome(value) ? [value.value] : []));
        return stats.length ? Option.some({ stats }) : Option.none();
      },
      Effect.orElseSucceed(() => Option.none()),
    ),
    save: Effect.fn("pullRequestStatsPersistence.save")(
      function* (environmentId, key, result) {
        const [, input] = yield* Schema.decodeEffect(requestKey)(key);
        yield* Effect.forEach(result.stats, (stat) => {
          const repository = stat.repository.toLowerCase();
          const ref = input.refs.find(
            (ref) =>
              ref.projectId === stat.projectId &&
              (stat.host === undefined ||
                ref.host === undefined ||
                ref.host.toLowerCase() === stat.host) &&
              ref.repository.toLowerCase() === repository &&
              ref.number === stat.number,
          );
          return ref ? row.save(environmentId, statKey(ref), stat) : Effect.void;
        });
      },
      (effect, _environmentId, _key, _result) => effect.pipe(Effect.ignore),
    ),
  };
}
