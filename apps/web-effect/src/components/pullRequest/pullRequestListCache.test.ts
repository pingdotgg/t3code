import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { rememberPullRequestListAnswer } from "../../services/pullRequestListCache.ts";
import * as SourceControlApi from "../../services/SourceControlApi.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { type ListArgs, restoredList } from "./pullRequestListQueries.ts";

const args: ListArgs = {
  state: "open",
  involvement: "all",
  draft: "all",
  review: "all",
  checks: "all",
  author: "",
  labels: [],
  projectId: null,
  host: "",
  query: "",
  server: null,
  serverProjects: [],
  connected: [],
};

const machines = (...ids: ReadonlyArray<string>) => ids.map((id) => EnvironmentId.make(id));

const withStorage = (entries: ReadonlyArray<readonly [string, string]>) => {
  const values = new Map(entries);
  vi.stubGlobal("window", {
    localStorage: {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    },
  });
  return values;
};

describe("apps/web's pull request list snapshots", () => {
  it.effect("a list apps/web kept shows at once, merged across machines, partitions too", () =>
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const listed = yield* api.listPullRequests({ state: "open", involvement: "all" });
      const entries = listed.entries.map(({ environmentId: _environmentId, ...entry }) => entry);
      const answer = (rows: typeof entries) => ({
        entries: rows,
        viewers: { "github.com": "julius" },
        providers: listed.providers,
        errors: [],
        nextCursors: {},
        truncated: false,
      });
      const scopeOf = (involvement: string) =>
        `t3.pullRequests.listScope:${JSON.stringify({ state: "open", involvement, limit: 99 })}`;
      // As apps/web's rememberPullRequestListAnswer keeps them, one answer per machine.
      withStorage([
        [
          scopeOf("all"),
          JSON.stringify({ laptop: answer(entries.slice(0, 1)), box: answer(entries) }),
        ],
        [scopeOf("authored"), JSON.stringify({ laptop: answer(entries.slice(0, 1)) })],
        [scopeOf("reviewing"), JSON.stringify({ laptop: answer([]) })],
      ]);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const restored = restoredList(args, machines("laptop", "box"));
      assert.strictEqual(restored?.page?.entries.length, entries.length);
      assert.deepStrictEqual(
        restored?.page?.entries.map((entry) => entry.environmentId),
        ["laptop", ...entries.slice(1).map(() => "box")],
      );
      assert.lengthOf(restored?.partitions?.authored ?? [], 1);
      assert.lengthOf(restored?.partitions?.reviewing ?? [], 0);
      // A search is never kept.
      assert.isNull(restoredList({ ...args, query: "fix" }, machines("laptop", "box")));
    }).pipe(Effect.scoped, Effect.provide(SourceControlApiFixtures.layerMemory)),
  );

  it.effect("a cold load shows only the machines the list reads now, merged as apps/web's", () =>
    Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const listed = yield* api.listPullRequests({ state: "open", involvement: "all" });
      const entries = listed.entries.map(({ environmentId: _environmentId, ...entry }) => entry);
      const provider = (projectCount: number) => ({
        host: "github.com",
        kind: "github",
        searchesOnHost: true,
        projectCount,
        configured: true,
        detail: null,
      });
      const answer = (rows: typeof entries, projectCount = 1) => ({
        entries: rows,
        viewers: {},
        providers: [provider(projectCount)],
        errors: [],
        nextCursors: {},
        truncated: false,
      });
      const scopeOf = (involvement: string) =>
        `t3.pullRequests.listScope:${JSON.stringify({ state: "open", involvement, limit: 99 })}`;
      // "gone" is saved in the scope but no longer read (disconnected, or another one picked).
      withStorage([
        [
          scopeOf("all"),
          JSON.stringify({
            gone: answer(entries),
            box: answer(entries.slice(0, 1)),
            laptop: answer(entries.slice(1, 2), 2),
          }),
        ],
        [scopeOf("authored"), JSON.stringify({ gone: answer(entries.slice(0, 1)) })],
        [scopeOf("reviewing"), JSON.stringify({ gone: answer([]) })],
      ]);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
      const restored = restoredList(args, machines("laptop", "box"));
      // apps/web's mergePullRequestLists: newest first, whichever machine answered first.
      assert.deepStrictEqual(
        restored?.page?.entries.map((entry) => [entry.environmentId, entry.number]),
        [
          ["box", entries[0]?.number],
          ["laptop", entries[1]?.number],
        ],
      );
      // A host's providers add up across the machines that read it.
      assert.deepStrictEqual(
        restored?.page?.providers.map((entry) => [entry.host, entry.projectCount]),
        [["github.com", 3]],
      );
      // Only the machine no longer read kept partitions, so none show.
      assert.isNull(restored?.partitions);
      assert.isNull(restoredList(args, machines("other")));
    }).pipe(Effect.scoped, Effect.provide(SourceControlApiFixtures.layerMemory)),
  );

  it("saves an answer in apps/web's scope key, its field order, dropping legacy snapshots", () => {
    const values = withStorage([["t3.pullRequests.list:old", "{}"]]);
    try {
      rememberPullRequestListAnswer(
        EnvironmentId.make("laptop"),
        {
          state: "open",
          involvement: "all",
          limit: 99,
          projectId: ProjectId.make("p"),
          host: "github.com",
          filters: { draft: "hide" },
        },
        { entries: [], viewers: {}, providers: [], errors: [], nextCursors: {}, truncated: false },
      );
      const key = `t3.pullRequests.listScope:${JSON.stringify({
        state: "open",
        involvement: "all",
        limit: 99,
        projectId: "p",
        host: "github.com",
        filters: { draft: "hide" },
      })}`;
      assert.isTrue(values.has(key));
      assert.strictEqual(values.get("t3.pullRequests.listScopes"), JSON.stringify([key]));
      assert.isFalse(values.has("t3.pullRequests.list:old"));
      // This app asks with the same fields in the same order, so it reads that scope back.
      assert.isNotNull(
        restoredList(
          {
            ...args,
            projectId: ProjectId.make("p"),
            host: "github.com",
            draft: "hide",
          },
          machines("laptop"),
        ),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
