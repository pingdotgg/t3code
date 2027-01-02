import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { persistPullRequestStats } from "./pullRequestStatsPersistence.ts";
import { EnvironmentQueryStore, persistQuery } from "./queryPersistence.ts";

const env = EnvironmentId.make("one");
const persisted = persistQuery(Schema.Struct({ title: Schema.String }));

function store(records = new Map<string, string>()) {
  return {
    load: (environmentId: EnvironmentId, key: string) =>
      Effect.sync(() => Option.fromUndefinedOr(records.get(`${environmentId}:${key}`))),
    save: (environmentId: EnvironmentId, key: string, payload: string) =>
      Effect.sync(() => {
        records.set(`${environmentId}:${key}`, payload);
      }),
  };
}

describe("query persistence", () => {
  it.effect("ignores corrupt or incompatible records", () =>
    Effect.gen(function* () {
      expect(yield* persisted.load(env, "broken")).toEqual(Option.none());
      expect(yield* persisted.load(env, "incompatible")).toEqual(Option.none());
    }).pipe(
      Effect.provideService(
        EnvironmentQueryStore,
        store(
          new Map([
            ["one:broken", "not json"],
            ["one:incompatible", '{"title":42}'],
          ]),
        ),
      ),
    ),
  );
  it.effect("matches cached PR diff stats regardless of host and repository casing", () =>
    Effect.gen(function* () {
      const persistence = persistPullRequestStats();
      const projectId = ProjectId.make("project-1");
      const stat = {
        projectId,
        host: "github.com",
        repository: "Org/Repo",
        number: 7,
        additions: 12,
        deletions: 3,
      };
      const saveKey = JSON.stringify([
        WS_METHODS.pullRequestsListStats,
        { refs: [{ projectId, host: "GitHub.com", repository: "Org/Repo", number: 7 }] },
      ]);
      const loadKey = JSON.stringify([
        WS_METHODS.pullRequestsListStats,
        { refs: [{ projectId, host: "github.com", repository: "org/repo", number: 7 }] },
      ]);
      const hostlessLoadKey = JSON.stringify([
        WS_METHODS.pullRequestsListStats,
        { refs: [{ projectId, repository: "org/repo", number: 7 }] },
      ]);

      yield* persistence.save(env, saveKey, { stats: [stat] });

      expect(yield* persistence.load(env, loadKey)).toEqual(Option.some({ stats: [stat] }));
      expect(yield* persistence.load(env, hostlessLoadKey)).toEqual(Option.none());

      const refreshedStat = { ...stat, repository: "org/repo", additions: 20 };
      yield* persistence.save(env, saveKey, { stats: [refreshedStat] });
      expect(yield* persistence.load(env, loadKey)).toEqual(
        Option.some({ stats: [refreshedStat] }),
      );
    }).pipe(Effect.provideService(EnvironmentQueryStore, store())),
  );
});
