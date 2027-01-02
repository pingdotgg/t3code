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

  it.effect("keeps pull request stats when host or repository capitalization differs", () => {
    const records = new Map<string, string>();
    const stats = persistPullRequestStats();
    const projectId = ProjectId.make("project");
    const key = (host: string, repository: string) =>
      JSON.stringify(["listStats", { refs: [{ projectId, host, repository, number: 7 }] }]);
    const stat = { projectId, host: "github.com", repository: "Org/Repo", number: 7, deletions: 3 };
    return Effect.gen(function* () {
      // A row saved before keys ignored capitals stays readable under its own spelling.
      records.set(
        `${env}:${JSON.stringify(["pull-request-stat", projectId, "github.com", "Org/Repo", 7])}`,
        JSON.stringify({ ...stat, additions: 5 }),
      );
      expect(yield* stats.load(env, key("github.com", "Org/Repo"))).toEqual(
        Option.some({ stats: [{ ...stat, additions: 5 }] }),
      );
      // The server answers in its project's spelling, whatever the request used.
      yield* stats.save(env, key("GitHub.com", "org/repo"), {
        stats: [{ ...stat, additions: 12 }],
      });
      expect(yield* stats.load(env, key("github.com", "Org/Repo"))).toEqual(
        Option.some({ stats: [{ ...stat, additions: 12 }] }),
      );
      yield* stats.save(env, key("github.com", "ORG/REPO"), {
        stats: [{ ...stat, additions: 20 }],
      });
      expect(yield* stats.load(env, key("GitHub.com", "org/repo"))).toEqual(
        Option.some({ stats: [{ ...stat, additions: 20 }] }),
      );
      expect(records.size).toBe(2);
    }).pipe(Effect.provideService(EnvironmentQueryStore, store(records)));
  });
});
