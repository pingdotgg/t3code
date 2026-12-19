import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentServers } from "@t3tools/client-runtime/state/server";
import { EMPTY_SHELL_STATE, EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  ProjectId,
  PullRequestUnavailableError,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as LayersFixtures from "./layers.test-fixtures.ts";
import * as ServerConfigFixtures from "./ServerConfig.test-fixtures.ts";
import * as SourceControlAcrossEnvironments from "./SourceControlAcrossEnvironments.ts";
import * as SourceControlApi from "./SourceControlApi.ts";
import * as SourceControlApiFixtures from "./SourceControlApi.test-fixtures.ts";
import { listArgsOf } from "../components/pullRequest/pullRequestList.ts";
import { listFilters } from "../components/pullRequest/pullRequestListQueries.ts";
import { pullRequestListQueryKey } from "./pullRequestListQueryCache.ts";
import { issueListErrors, mergedListAnswer } from "./SourceControlAcrossEnvironments.ts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";

it("shows a repository's issue errors once when two environments hold it", () => {
  const repository = "github.com/acme/api";
  // A fork fails its own and its upstream's scope separately.
  const failing = (projectId: string) => ({
    errors: ["api (me/api)", "api (acme/api)"].map((projectTitle) => ({
      projectId: ProjectId.make(projectId),
      projectTitle,
      repository,
      message: "Repository not found.",
    })),
  });
  const errors = issueListErrors([
    { environmentId: EnvironmentId.make("env-1"), value: failing("api") },
    { environmentId: EnvironmentId.make("env-2"), value: failing("other") },
  ]);
  assert.deepStrictEqual(
    errors.map((error) => `${error.projectTitle}: ${error.message}`),
    ["api (me/api): Repository not found.", "api (acme/api): Repository not found."],
  );
});

// One repository cloned on this machine and the build box, and one only on the build box.
const shellWith = (projects: ReadonlyArray<{ readonly id: string; readonly key: string }>) =>
  decodeShellSnapshot({
    schemaVersion: 1,
    snapshotSequence: 1,
    threads: [],
    archivedThreads: [],
    projects: projects.map(({ id, key }) => ({
      id,
      title: id,
      workspaceRoot: `/workspace/${id}`,
      repositoryIdentity: {
        canonicalKey: key,
        locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${key}.git` },
        displayName: id,
        provider: "github",
      },
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    })),
  });
const decodeShellSnapshot = Schema.decodeUnknownSync(OrchestrationV2ShellSnapshot);

/** A shell whose quiet changes are its changes. */
const shellsOf = (changes: EnvironmentShells.EnvironmentShells["Service"]["changes"]) =>
  EnvironmentShells.EnvironmentShells.of({ changes, quietChanges: changes });

const twoMachines = (
  boxProjects: ReadonlyArray<{ readonly id: string; readonly key: string }>,
  box: { readonly phase: "connected" | "offline" | "connecting" } = { phase: "connected" },
  queryStore: Map<string, string> = new Map(),
) =>
  LayersFixtures.makeTest({
    url: "/",
    environments: [
      LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
      {
        environmentId: EnvironmentId.make("build-box"),
        label: "Build box",
        primary: false,
        phase: box.phase,
        connectionPhase: box.phase,
        attempt: 0,
        enabled: true,
        error: null,
        address: "https://build-box.example",
      },
    ],
    connectionStates: new Map([
      [
        EnvironmentId.make("build-box"),
        { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: box.phase },
      ],
    ]),
  }).pipe(
    // apps/web's per-query cache, in memory.
    Layer.provideMerge(
      Layer.succeed(EnvironmentQueryStore, {
        load: (environmentId, key) =>
          Effect.sync(() => Option.fromNullishOr(queryStore.get(`${environmentId}:v1:${key}`))),
        save: (environmentId, key, payload) =>
          Effect.sync(() => void queryStore.set(`${environmentId}:v1:${key}`, payload)),
      }),
    ),
    // Its server config is kept from an earlier session, so the list still reads it.
    Layer.provideMerge(
      Layer.mock(EnvironmentServers.EnvironmentServers, {
        subscription: {},
        config: () => Stream.make(ServerConfigFixtures.serverConfig()),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(
        EnvironmentShells.EnvironmentShells,
        shellsOf((environmentId) =>
          Stream.make({
            ...EMPTY_SHELL_STATE,
            snapshot: Option.some(
              shellWith(
                environmentId === "build-box"
                  ? boxProjects
                  : [{ id: "t3code", key: "github.com/pingdotgg/t3code" }],
              ),
            ),
          }),
        ),
      ),
    ),
  );

it.effect("a repository on two machines is read on one, as apps/web assigns projects", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    // The build box only has a clone of what this machine reads, so it is not asked.
    assert.deepStrictEqual(yield* api.listEnvironmentIds({ state: "open", involvement: "all" }), [
      memoryEnvironmentId,
    ]);
  }).pipe(Effect.provide(twoMachines([{ id: "t3code-box", key: "github.com/pingdotgg/t3code" }]))),
);

it.effect("a machine with a repository of its own is read for that one only", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    assert.deepStrictEqual(yield* api.listEnvironmentIds({ state: "open", involvement: "all" }), [
      memoryEnvironmentId,
      EnvironmentId.make("build-box"),
    ]);
  }).pipe(
    Effect.provide(
      twoMachines([
        { id: "t3code-box", key: "github.com/pingdotgg/t3code" },
        { id: "infra", key: "github.com/pingdotgg/infra" },
      ]),
    ),
  ),
);

it.effect("a live list across machines is merged as apps/web's mergePullRequestLists", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const listed = yield* api.listPullRequests({ state: "open", involvement: "all" });
    const [newer, older] = listed.entries;
    if (newer === undefined || older === undefined) return assert.fail("two listed rows");
    const box = EnvironmentId.make("build-box");
    const github = (projectCount: number) => ({
      host: "github.com",
      kind: SourceControlProviderKind.make("github"),
      searchesOnHost: true,
      projectCount,
      configured: true,
      detail: null,
    });
    const merged = mergedListAnswer([
      {
        environmentId: memoryEnvironmentId,
        value: { ...listed, entries: [older], providers: [github(1)] },
      },
      {
        environmentId: box,
        value: {
          ...listed,
          entries: [{ ...newer, environmentId: box }],
          providers: [github(2)],
          nextCursors: { [box]: { "github.com/acme/app": "page-2" } },
        },
      },
    ]);
    // Newest first, whichever machine answered first; a host's providers add up.
    assert.deepStrictEqual(
      merged.entries.map((entry) => [entry.environmentId, entry.number]),
      [
        [box, newer.number],
        [memoryEnvironmentId, older.number],
      ],
    );
    assert.deepStrictEqual(
      merged.providers.map((provider) => [provider.host, provider.projectCount]),
      [["github.com", 3]],
    );
    assert.deepStrictEqual(merged.nextCursors, { [box]: { "github.com/acme/app": "page-2" } });
  }).pipe(Effect.provide(twoMachines([]))),
);

it.effect("a project only a disconnected machine holds is read there and its failure shown", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const box = EnvironmentId.make("build-box");
    const input = { state: "open", involvement: "all" } as const;
    // The clone it shares with this machine is read here; its own repository stays with it.
    assert.deepStrictEqual(yield* api.listEnvironmentIds(input), [memoryEnvironmentId, box]);
    const listed = yield* api.listPullRequests(input);
    assert.deepStrictEqual(listed.failed, { environmentId: box, message: null, phase: "offline" });
    assert.isTrue(listed.entries.length > 0);
    assert.isTrue(listed.entries.every((entry) => entry.environmentId === memoryEnvironmentId));
  }).pipe(
    Effect.provide(
      twoMachines(
        [
          { id: "t3code-box", key: "github.com/pingdotgg/t3code" },
          { id: "infra", key: "github.com/pingdotgg/infra" },
        ],
        { phase: "offline" },
      ),
    ),
  ),
);

const OWN_PROJECTS = [
  { id: "t3code-box", key: "github.com/pingdotgg/t3code" },
  { id: "infra", key: "github.com/pingdotgg/infra" },
];
const box = EnvironmentId.make("build-box");
const openList = { state: "open", involvement: "all" } as const;

/** This machine's server, counting its list reads and failing them while `failing` holds. */
const countedPrimary = (
  calls: Ref.Ref<number>,
  failing: Ref.Ref<boolean>,
  cause: unknown = new Error("Bad credentials"),
) =>
  Layer.effect(
    SourceControlApi.SourceControlApi,
    Effect.gen(function* () {
      const memory = yield* SourceControlApi.SourceControlApi;
      return SourceControlApi.SourceControlApi.of({
        ...memory,
        listPullRequests: (input) =>
          Effect.andThen(
            Ref.update(calls, (count) => count + 1),
            Effect.flatMap(Ref.get(failing), (fail) =>
              fail
                ? Effect.fail(
                    new SourceControlApi.SourceControlRequestError({
                      operation: "listPullRequests",
                      cause,
                    }),
                  )
                : memory.listPullRequests(input),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(SourceControlApiFixtures.makeMemory(memoryEnvironmentId)));

// The list across machines over that server; the machines come from the layer around it.
const acrossWith = (calls: Ref.Ref<number>, failing: Ref.Ref<boolean>, cause?: unknown) =>
  // Fresh: the layer around it already built the list over the memory server.
  Layer.fresh(SourceControlAcrossEnvironments.layer).pipe(
    Layer.provide(countedPrimary(calls, failing, cause)),
  );

it.effect("this machine's failed read leaves the other machines' rows, with its failure", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const failing = yield* Ref.make(true);
    yield* Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const listed = yield* api.listPullRequests(openList);
      assert.deepStrictEqual(listed.failed, {
        environmentId: memoryEnvironmentId,
        message: "Pull requests failed: Bad credentials",
        phase: null,
      });
      assert.isTrue(listed.entries.length > 0);
      assert.isTrue(listed.entries.every((entry) => entry.environmentId === box));
    }).pipe(
      Effect.provide(
        acrossWith(calls, failing).pipe(
          Layer.provideMerge(twoMachines(OWN_PROJECTS, { phase: "connected" })),
        ),
      ),
    );
  }),
);

it.effect("a Bitbucket read missing its credentials points to Settings, as apps/web (#55995)", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const failing = yield* Ref.make(true);
    const unauthenticated = new PullRequestUnavailableError({
      reason: "cli-unauthenticated",
      provider: SourceControlProviderKind.make("bitbucket"),
    });
    yield* Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const listed = yield* api.listPullRequests(openList);
      assert.strictEqual(listed.failed?.environmentId, memoryEnvironmentId);
      assert.isTrue(listed.failed?.opensSettings);
    }).pipe(
      Effect.provide(
        acrossWith(calls, failing, unauthenticated).pipe(
          Layer.provideMerge(twoMachines(OWN_PROJECTS, { phase: "connected" })),
        ),
      ),
    );
  }),
);

it.effect("Retry repeats only the reads that failed, as apps/web's", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const failing = yield* Ref.make(false);
    yield* Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const first = yield* api.listPullRequests(openList);
      assert.strictEqual(first.failed?.environmentId, box);
      assert.strictEqual(yield* Ref.get(calls), 1);
      // This machine answered, so Retry keeps its answer and asks only the offline one again.
      yield* api.retryPullRequestLists;
      const retried = yield* api.listPullRequests(openList);
      assert.strictEqual(retried.failed?.environmentId, box);
      assert.deepStrictEqual(retried.entries, first.entries);
      assert.strictEqual(yield* Ref.get(calls), 1);
      // A refresh reads every machine again.
      yield* api.listPullRequests(openList);
      assert.strictEqual(yield* Ref.get(calls), 2);
    }).pipe(
      Effect.provide(
        acrossWith(calls, failing).pipe(
          Layer.provideMerge(twoMachines(OWN_PROJECTS, { phase: "offline" })),
        ),
      ),
    );
  }),
);

it.effect("a machine still connecting keeps the list waiting on it, with the others' rows", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const listed = yield* api.listPullRequests(openList);
    assert.isUndefined(listed.failed);
    assert.deepStrictEqual(listed.waiting, [
      { environmentId: box, phase: "connecting", attempt: 0 },
    ]);
    assert.isTrue(listed.entries.every((entry) => entry.environmentId === memoryEnvironmentId));
  }).pipe(Effect.provide(twoMachines(OWN_PROJECTS, { phase: "connecting" }))),
);

const keptReads = new Map([
  [
    // apps/web's row key for the build box's read of its own project.
    `build-box:v1:${JSON.stringify([
      "environment-data:pull-requests:list",
      { state: "open", involvement: "all", projectIds: ["infra"] },
    ])}`,
    JSON.stringify({
      viewers: { "github.com": "theo" },
      providers: [],
      entries: [
        {
          provider: "github",
          mergeability: "unknown",
          number: 9,
          title: "Kept infra change",
          url: "https://github.com/pingdotgg/infra/pull/9",
          state: "open",
          isDraft: false,
          author: { login: "theo", name: null, avatarUrl: null },
          repository: "pingdotgg/infra",
          host: "github.com",
          projectId: "infra",
          projectTitle: "infra",
          headBranch: "kept",
          baseBranch: "main",
          updatedAt: "2026-12-01T00:00:00.000Z",
          createdAt: "2026-12-01T00:00:00.000Z",
          viewerReviewRequested: false,
          labels: [],
          additions: 0,
          deletions: 0,
        },
      ],
      errors: [],
      truncated: false,
      nextCursors: {},
    }),
  ],
]);

it.effect("an offline machine answers from apps/web's per-query cache, which reads save", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const listed = yield* api.listPullRequests(openList);
    assert.isUndefined(listed.failed);
    assert.deepStrictEqual(
      listed.entries.filter((entry) => entry.environmentId === box).map((entry) => entry.title),
      ["Kept infra change"],
    );
    // This machine's answer is kept under its own row.
    assert.isTrue(
      [...keptReads.keys()].some((key) => key.startsWith(`${memoryEnvironmentId}:v1:`)),
    );
  }).pipe(Effect.provide(twoMachines(OWN_PROJECTS, { phase: "offline" }, keptReads))),
);

it("names a list read as apps/web's per-query cache does", () => {
  assert.strictEqual(
    pullRequestListQueryKey({
      projectIds: [ProjectId.make("infra")],
      involvement: "all",
      state: "open",
    }),
    JSON.stringify([
      "environment-data:pull-requests:list",
      { state: "open", involvement: "all", projectIds: ["infra"] },
    ]),
  );
});

it.effect("a filtered list read is kept under apps/web's key for the same filters", () => {
  const kept = new Map<string, string>();
  return Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    const filters = listFilters(
      listArgsOf(
        {
          state: "open",
          involvement: "all",
          sort: "ready",
          draft: "hide",
          review: "all",
          checks: "all",
          author: "me",
          labels: ["bug"],
          q: "review:approved label:ui -label:wip checks:failing",
        },
        [],
      ),
    );
    yield* api.listPullRequests({ state: "open", involvement: "all", limit: 99, filters });
    // What apps/web's usePullRequestQueryFilters sends for that search: the menu's filters in
    // its order, then the typed qualifiers in the order the query parser gives them.
    const appsWebKey = JSON.stringify([
      "environment-data:pull-requests:list",
      {
        state: "open",
        involvement: "all",
        limit: 99,
        filters: {
          draft: "hide",
          labels: [["bug"], ["ui"]],
          excludedLabels: ["wip"],
          review: "approved",
          checks: "failing",
          author: "me",
        },
      },
    ]);
    assert.isTrue(kept.has(`${memoryEnvironmentId}:v1:${appsWebKey}`));
  }).pipe(Effect.provide(twoMachines(OWN_PROJECTS, { phase: "connected" }, kept)));
});
