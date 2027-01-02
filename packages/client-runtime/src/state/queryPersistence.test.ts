import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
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

  it.effect("saves pull request stats the server answers in another capitalization", () => {
    const stats = persistPullRequestStats();
    const projectId = ProjectId.make("project");
    const key = JSON.stringify([
      "listStats",
      { refs: [{ projectId, host: "GitHub.com", repository: "org/repo", number: 7 }] },
    ]);
    const answer = {
      stats: [
        {
          projectId,
          host: "github.com",
          repository: "Org/Repo",
          number: 7,
          additions: 12,
          deletions: 3,
        },
      ],
    };
    return Effect.gen(function* () {
      yield* stats.save(env, key, answer);
      expect(yield* stats.load(env, key)).toEqual(Option.some(answer));
    }).pipe(Effect.provideService(EnvironmentQueryStore, store()));
  });
});
