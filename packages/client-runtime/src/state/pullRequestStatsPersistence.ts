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
const lowerCaseRef = (ref: PullRequestRef): PullRequestRef => ({
  ...ref,
  host: ref.host?.toLowerCase(),
  repository: ref.repository.toLowerCase(),
});
const keyIn = (namespace: string, ref: PullRequestRef) =>
  JSON.stringify([namespace, ref.projectId, ref.host ?? "", ref.repository, ref.number]);
const statKey = (ref: PullRequestRef) => keyIn("pull-request-stat-v2", lowerCaseRef(ref));
// Earlier releases kept a row per spelling, so a lowercase one may be older than the exact one.
const earlierStatKeys = (ref: PullRequestRef) =>
  new Set([ref, lowerCaseRef(ref)].map((spelling) => keyIn("pull-request-stat", spelling)));

export function persistPullRequestStats(): QueryPersistence<PullRequestListStatsResult> {
  const row = persistQuery(PullRequestDiffStat);
  return {
    loadDuringRequest: true,
    load: Effect.fn("pullRequestStatsPersistence.load")(
      function* (environmentId, key) {
        const [, input] = yield* Schema.decodeEffect(requestKey)(key);
        const rows = yield* Effect.forEach(
          input.refs,
          Effect.fnUntraced(function* (ref) {
            for (const key of [statKey(ref), ...earlierStatKeys(ref)]) {
              const saved = yield* row.load(environmentId, key);
              if (Option.isSome(saved)) return saved;
            }
            return Option.none();
          }),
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
          const ref = input.refs.find(
            (ref) =>
              ref.projectId === stat.projectId &&
              (stat.host === undefined ||
                ref.host === undefined ||
                ref.host.toLowerCase() === stat.host) &&
              ref.repository.toLowerCase() === stat.repository.toLowerCase() &&
              ref.number === stat.number,
          );
          return ref ? row.save(environmentId, statKey(ref), stat) : Effect.void;
        });
      },
      (effect, _environmentId, _key, _result) => effect.pipe(Effect.ignore),
    ),
  };
}
