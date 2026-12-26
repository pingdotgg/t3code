import { AVAILABLE_CONNECTION_STATE } from "@t3tools/client-runtime/connection";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { PullRequestUnavailableError } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestHost from "effect/ui/testing/TestHost";

import * as Environments from "./Environments.ts";
import * as SourceControlAcrossEnvironments from "./SourceControlAcrossEnvironments.ts";
import * as SourceControlApi from "./SourceControlApi.ts";
import { listArgsOf } from "../components/pullRequest/pullRequestList.ts";
import { listFilters } from "../components/pullRequest/pullRequestListQueries.ts";
import { pullRequestListQueryKey } from "./pullRequestListQueryCache.ts";
import { issueListErrors, mergedListAnswer } from "./SourceControlAcrossEnvironments.ts";
import { makePlayApp } from "../../testkit/PlayApp.ts";
import { project } from "../../testkit/fixtures/ServerData.ts";
import {
  initialMemoryIssues,
  initialMemoryPullRequests,
} from "../../testkit/fixtures/SourceControl.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../testkit/fixtures/ViewModels.ts";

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
const projectsOf = (projects: ReadonlyArray<{ readonly id: string; readonly key: string }>) =>
  projects.map(({ id, key }) =>
    project({
      id,
      title: id,
      workspaceRoot: `/workspace/${id}`,
      repositoryIdentity: {
        canonicalKey: key,
        locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${key}.git` },
        displayName: id,
        provider: "github",
      },
    }),
  );

const box = EnvironmentId.make("build-box");
type BoxPhase = "connected" | "offline" | "connecting";

/**
 * This machine and the build box, each hosting the pull requests of `fixtures/SourceControl.ts`.
 * The page's Environments reports the build box at `phase`, and apps/web's per-query cache is
 * `queryStore`, in memory. `primary` stands in for this machine's own pull request reads.
 */
const twoMachines = (
  boxProjects: ReadonlyArray<{ readonly id: string; readonly key: string }>,
  phase: BoxPhase = "connected",
  queryStore: Map<string, string> = new Map(),
  primary?: Layer.Layer<
    SourceControlApi.SourceControlApi,
    never,
    SourceControlApi.SourceControlApi
  >,
) => {
  const hosted = {
    pullRequests: { hosted: initialMemoryPullRequests() },
    issues: { hosted: initialMemoryIssues() },
  };
  const environments = Layer.effect(
    Environments.Environments,
    Effect.map(Effect.service(Environments.Environments), (base) =>
      Environments.Environments.of({
        ...base,
        entries: base.entries.pipe(
          Stream.map((entries) =>
            entries.map((entry) =>
              entry.environmentId === box ? { ...entry, phase, connectionPhase: phase } : entry,
            ),
          ),
        ),
        connectionState: (environmentId) =>
          environmentId === box
            ? Stream.make({ ...AVAILABLE_CONNECTION_STATE, desired: true, phase })
            : base.connectionState(environmentId),
      }),
    ),
  );
  const store = Layer.succeed(EnvironmentQueryStore, {
    load: (environmentId, key) =>
      Effect.sync(() => Option.fromNullishOr(queryStore.get(`${environmentId}:v1:${key}`))),
    save: (environmentId, key, payload) =>
      Effect.sync(() => void queryStore.set(`${environmentId}:v1:${key}`, payload)),
  });
  // Fresh: the app already built the list across machines over its own Environments. The
  // machines' shells have arrived before a test reads.
  return Layer.effectDiscard(TestHost.settle).pipe(
    Layer.provideMerge(Layer.fresh(SourceControlAcrossEnvironments.layer)),
    Layer.provide(
      primary === undefined
        ? Layer.fresh(SourceControlApi.layer)
        : primary.pipe(Layer.provide(Layer.fresh(SourceControlApi.layer))),
    ),
    Layer.provide(Layer.merge(environments, store)),
    Layer.provideMerge(
      makePlayApp({
        primary: {
          ...hosted,
          shell: { projects: projectsOf([{ id: "t3code", key: "github.com/pingdotgg/t3code" }]) },
        },
        saved: [
          {
            environmentId: box,
            label: "Build box",
            ...hosted,
            shell: { projects: projectsOf(boxProjects), threads: [] },
          },
        ],
      }),
    ),
  );
};

it.effect("a repository on two machines is read on one, as apps/web assigns projects", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    // The build box only has a clone of what this machine reads, so it is not asked.
    assert.deepStrictEqual(yield* api.listEnvironmentIds({ state: "open", involvement: "all" }), [
      LOCAL_ENVIRONMENT_ID,
    ]);
  }).pipe(Effect.provide(twoMachines([{ id: "t3code-box", key: "github.com/pingdotgg/t3code" }]))),
);

it.effect("a machine with a repository of its own is read for that one only", () =>
  Effect.gen(function* () {
    const api = yield* SourceControlApi.SourceControlApi;
    assert.deepStrictEqual(yield* api.listEnvironmentIds({ state: "open", involvement: "all" }), [
      LOCAL_ENVIRONMENT_ID,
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
        environmentId: LOCAL_ENVIRONMENT_ID,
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
        [LOCAL_ENVIRONMENT_ID, older.number],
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
    const input = { state: "open", involvement: "all" } as const;
    // The clone it shares with this machine is read here; its own repository stays with it.
    assert.deepStrictEqual(yield* api.listEnvironmentIds(input), [LOCAL_ENVIRONMENT_ID, box]);
    const listed = yield* api.listPullRequests(input);
    assert.deepStrictEqual(listed.failed, { environmentId: box, message: null, phase: "offline" });
    assert.isTrue(listed.entries.length > 0);
    assert.isTrue(listed.entries.every((entry) => entry.environmentId === LOCAL_ENVIRONMENT_ID));
  }).pipe(
    Effect.provide(
      twoMachines(
        [
          { id: "t3code-box", key: "github.com/pingdotgg/t3code" },
          { id: "infra", key: "github.com/pingdotgg/infra" },
        ],
        "offline",
      ),
    ),
  ),
);

const OWN_PROJECTS = [
  { id: "t3code-box", key: "github.com/pingdotgg/t3code" },
  { id: "infra", key: "github.com/pingdotgg/infra" },
];
const openList = { state: "open", involvement: "all" } as const;

/** This machine's reads, counted and failing while `failing` holds. */
const countedPrimary = (
  calls: Ref.Ref<number>,
  failing: Ref.Ref<boolean>,
  cause: unknown = new Error("Bad credentials"),
) =>
  Layer.effect(
    SourceControlApi.SourceControlApi,
    Effect.gen(function* () {
      const own = yield* SourceControlApi.SourceControlApi;
      return SourceControlApi.SourceControlApi.of({
        ...own,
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
                : own.listPullRequests(input),
            ),
          ),
      });
    }),
  );

it.effect("this machine's failed read leaves the other machines' rows, with its failure", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make(0);
    const failing = yield* Ref.make(true);
    yield* Effect.gen(function* () {
      const api = yield* SourceControlApi.SourceControlApi;
      const listed = yield* api.listPullRequests(openList);
      assert.deepStrictEqual(listed.failed, {
        environmentId: LOCAL_ENVIRONMENT_ID,
        message: "Pull requests failed: Bad credentials",
        phase: null,
      });
      assert.isTrue(listed.entries.length > 0);
      assert.isTrue(listed.entries.every((entry) => entry.environmentId === box));
    }).pipe(
      Effect.provide(
        twoMachines(OWN_PROJECTS, "connected", new Map(), countedPrimary(calls, failing)),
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
      assert.strictEqual(listed.failed?.environmentId, LOCAL_ENVIRONMENT_ID);
      assert.isTrue(listed.failed?.opensSettings);
    }).pipe(
      Effect.provide(
        twoMachines(
          OWN_PROJECTS,
          "connected",
          new Map(),
          countedPrimary(calls, failing, unauthenticated),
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
        twoMachines(OWN_PROJECTS, "offline", new Map(), countedPrimary(calls, failing)),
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
    assert.isTrue(listed.entries.every((entry) => entry.environmentId === LOCAL_ENVIRONMENT_ID));
  }).pipe(Effect.provide(twoMachines(OWN_PROJECTS, "connecting"))),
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
      [...keptReads.keys()].some((key) => key.startsWith(`${LOCAL_ENVIRONMENT_ID}:v1:`)),
    );
  }).pipe(Effect.provide(twoMachines(OWN_PROJECTS, "offline", keptReads))),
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
    assert.isTrue(kept.has(`${LOCAL_ENVIRONMENT_ID}:v1:${appsWebKey}`));
  }).pipe(Effect.provide(twoMachines(OWN_PROJECTS, "connected", kept)));
});
