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
  it.effect("finds saved PR stats when host or repository capitalization changes", () =>
    Effect.gen(function* () {
      const persistence = persistPullRequestStats();
      const ref = {
        projectId: ProjectId.make("project-1"),
        host: "github.com",
        repository: "org/repo",
        number: 7,
      };
      const requestKey = (host: string, repository: string) =>
        JSON.stringify([
          WS_METHODS.pullRequestsListStats,
          { refs: [{ ...ref, host, repository }] },
        ]);
      const mixedCaseKey = requestKey("GitHub.com", "Org/Repo");
      const lowerCaseKey = requestKey("github.com", "org/repo");

      const saved = { stats: [{ ...ref, repository: "Org/Repo", additions: 12, deletions: 3 }] };
      yield* persistence.save(env, mixedCaseKey, saved);
      expect(yield* persistence.load(env, lowerCaseKey)).toEqual(Option.some(saved));

      const refreshed = { stats: [{ ...ref, additions: 20, deletions: 3 }] };
      yield* persistence.save(env, mixedCaseKey, refreshed);
      expect(yield* persistence.load(env, lowerCaseKey)).toEqual(Option.some(refreshed));
    }).pipe(Effect.provideService(EnvironmentQueryStore, store())),
  );
  it.effect("reads PR stats an earlier release saved per spelling until a refresh", () => {
    const ref = {
      projectId: ProjectId.make("p1"),
      host: "github.com",
      repository: "Org/Repo",
      number: 7,
    };
    const stat = (repository: string, number: number, additions: number) => ({
      ...ref,
      repository,
      number,
      additions,
      deletions: 3,
    });
    const earlierRow = (row: ReturnType<typeof stat>) =>
      [
        `one:["pull-request-stat","p1","github.com","${row.repository}",${row.number}]`,
        JSON.stringify(row),
      ] as const;
    const records = new Map([
      earlierRow(stat("org/repo", 7, 12)),
      earlierRow(stat("Org/Repo", 7, 20)),
      earlierRow(stat("org/repo", 8, 5)),
    ]);
    return Effect.gen(function* () {
      const persistence = persistPullRequestStats();
      const key = JSON.stringify([
        WS_METHODS.pullRequestsListStats,
        { refs: [ref, { ...ref, number: 8 }] },
      ]);
      expect(yield* persistence.load(env, key)).toEqual(
        Option.some({ stats: [stat("Org/Repo", 7, 20), stat("org/repo", 8, 5)] }),
      );

      const refreshed = { stats: [stat("Org/Repo", 7, 30), stat("Org/Repo", 8, 6)] };
      yield* persistence.save(env, key, refreshed);
      expect(yield* persistence.load(env, key)).toEqual(Option.some(refreshed));
    }).pipe(Effect.provideService(EnvironmentQueryStore, store(records)));
  });
});
