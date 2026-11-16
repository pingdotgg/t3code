import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestDetail, PullRequestListEntry, PullRequestListInput, PullRequestListResult, PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { SourceControlProviderKind } from "@t2code/contracts";
import { it as effectIt } from "@effect/vitest";
import type { EnvironmentProject } from "@t2code/client-runtime/state/shell";
import type { PullRequestAnswerHandlers } from "@t2code/client-runtime/state/pull-requests";
import { EnvironmentId, ProjectId, type PullRequestDetail, type PullRequestListEntry, type PullRequestListInput, type PullRequestListResult, type PullRequestSummary } from "@t2code/contracts";
import * as Cause from "effect/Cause";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";

const listAnswers = vi.hoisted(() => new Map<string, unknown>());
const observations = vi.hoisted(() => ({
  handlers: undefined as PullRequestAnswerHandlers | undefined,
}));
const registry = await vi.hoisted(async () =>
  (await import("effect/reactivity")).AtomRegistry.make(),
);

vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock("@effect/atom-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@effect/atom-react")>()),
  useAtomValue: <A, B>(atom: Atom.Atom<A>, select?: (value: A) => B) => {
    const value = registry.get(atom);
    return select === undefined ? value : select(value);
  },
}));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: registry }));
vi.mock("@t2code/client-runtime/state/pull-requests", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@t2code/client-runtime/state/pull-requests")>();
  return {
    ...actual,
    createPullRequestEnvironmentAtoms: (
      ...args: Parameters<typeof actual.createPullRequestEnvironmentAtoms>
    ) => {
      observations.handlers = args[1];
      return {
        ...actual.createPullRequestEnvironmentAtoms(...args),
        list: ({ environmentId }: { readonly environmentId: string }) =>
          listAnswers.get(environmentId),
      };
    },
  };
});
import { environmentProjects } from "./projects";
import { deriveSavedPullRequestSummaries, withObservedMergeability, newestPullRequestObservation, observedPullRequestSummary, observePullRequestChecks, observePullRequestMetadata, newestPullRequestSummary, newestDisplayedPullRequestSummary, rememberPullRequestListAnswer, restorePullRequestList, usePullRequestList, useSharedPullRequestSummary } from "./pullRequests";

function summary(overrides: Partial<PullRequestSummary> = {}): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: ProjectId.make("pull-request-cache-test"),
    repository: "acme/widget",
    number: 7,
    title: "Improve widget",
    url: "https://github.com/acme/widget/pull/7",
    state: "open",
    isDraft: false,
    headBranch: "improve-widget",
    baseBranch: "main",
    updatedAt: "2026-09-10T00:00:00Z",
    author: { login: "oliver", name: null, avatarUrl: null },
    mergeability: "mergeable",
    checksState: "passing",
    ...overrides,
  };
}

const observed = (value: PullRequestSummary, observedAt: number) => ({
  summary: value,
  observedAt,
});

describe("pull request summary cache", () => {
  it("orders same-dated snapshots by the server's read time, not by arrival", () => {
    const stale = observed(summary({ observedAt: 200 }), 500);
    const held = observed(
      summary({ mergeability: "conflicting", checksState: "failing", observedAt: 300 }),
      100,
    );
    expect(newestPullRequestObservation(stale, held)?.summary).toMatchObject({
      mergeability: "conflicting",
      checksState: "failing",
      observedAt: 300,
    });
    expect(newestPullRequestObservation(held, stale)).toBe(held);
    expect(newestPullRequestObservation(held, { ...held, observedAt: 900 })).toBe(held);
  });

  it("keeps known status when a newer snapshot omits it, and clears it when told to", () => {
    const list = observed(summary({ reviewDecision: "approved", observedAt: 100 }), 100);
    const sparse = observed(
      summary({ checksState: undefined, reviewDecision: undefined, observedAt: 200 }),
      200,
    );
    expect(newestPullRequestObservation(list, sparse)?.summary).toMatchObject({
      checksState: "passing",
      reviewDecision: "approved",
    });
    const cleared = observed(summary({ checksState: null, observedAt: 300 }), 300);
    expect(newestPullRequestObservation(list, cleared)?.summary.checksState).toBeNull();
  });

  it("treats merged as final and otherwise prefers the later host update", () => {
    const merged = summary({ state: "merged", updatedAt: "2026-09-01T00:00:00Z" });
    const reopened = summary({ updatedAt: "2026-09-12T00:00:00Z", observedAt: 900 });
    expect(newestPullRequestSummary(merged, reopened)).toBe(merged);
    expect(newestPullRequestSummary(reopened, merged)).toBe(merged);
    const older = summary({ updatedAt: "2026-09-11T00:00:00Z", observedAt: 999 });
    expect(newestPullRequestSummary(older, reopened)).toBe(reopened);
    expect(newestPullRequestSummary(reopened, older)).toBe(reopened);
    const edited = summary({ title: "Accepted title" });
    expect(newestPullRequestSummary(summary(), edited)).toBe(edited);
    const loaded = summary();
    expect(newestDisplayedPullRequestSummary(loaded, false, edited, loaded, [])).toBe(loaded);
    expect(newestDisplayedPullRequestSummary(summary(), true, edited, loaded, [])).toBe(edited);
    const titleEdit = { reference: loaded, title: "Pending title" };
    expect(newestDisplayedPullRequestSummary(loaded, true, null, loaded, [titleEdit])?.title).toBe(
      "Pending title",
    );
  });
});

describe("pull request observations", () => {
  const fromSummary = (value: PullRequestSummary, observedAt: number) =>
    observePullRequestMetadata({ metadata: null, checks: null }, observed(value, observedAt));
  const checksRead = (
    checksState: "passing" | "failing" | "pending" | null,
    readAt: number | undefined,
    observedAt: number,
  ) => ({ checksState, readAt, observedAt });

  it("keeps a newer list's mergeability when a checks read lands after it", () => {
    const detail = summary({
      mergeability: "conflicting",
      checksState: "pending",
      observedAt: 100,
    });
    let state = fromSummary(detail, 1);
    state = observePullRequestMetadata(
      state,
      observed(summary({ mergeability: "mergeable", checksState: "pending", observedAt: 200 }), 2),
    );
    state = observePullRequestChecks(state, checksRead("passing", 300, 3));
    expect(observedPullRequestSummary(state)).toMatchObject({
      mergeability: "mergeable",
      checksState: "passing",
    });
  });
});

describe("pull request list answers across a reload", () => {
  const makeStorage = () => {
    const held = new Map<string, string>();
    return {
      held,
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => void held.set(key, value),
      removeItem: (key: string) => void held.delete(key),
      key: (index: number) => [...held.keys()][index] ?? null,
      get length() {
        return held.size;
      },
    };
  };
  const listEntry = (number: number, updatedAt = "2026-07-02T00:00:00Z") =>
    ({
      provider: SourceControlProviderKind.make("github"),
      host: "github.com",
      projectId: ProjectId.make("project-1"),
      projectTitle: "t2code",
      repository: "pingdotgg/t3code",
      number,
      title: `Pull request ${number}`,
      url: `https://github.com/ashutoshpw/t2code/pull/${number}`,
      author: { login: "octocat", name: null, avatarUrl: null },
      headBranch: `feat/branch-${number}`,
      baseBranch: "main",
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      additions: 1,
      deletions: 0,
      createdAt: "2026-07-01T00:00:00Z",
      updatedAt,
      viewerReviewRequested: false,
      labels: [],
    }) as PullRequestListEntry;
  const answer = (entries: ReadonlyArray<PullRequestListEntry>, host = "github.com") =>
    ({
      entries,
      viewers: { [host]: "Bilal" },
      providers: [
        {
          host,
          kind: SourceControlProviderKind.make("github"),
          searchesOnHost: true,
          projectCount: 1,
          configured: true,
          detail: null,
        },
      ],
      errors: [{ projectId: ProjectId.make("project-1"), projectTitle: "t2code", message: "boom" }],
      truncated: true,
      nextCursors: { "pingdotgg/t3code": "cursor-1" },
    }) as PullRequestListResult;
  const local = EnvironmentId.make("env-local");
  const remote = EnvironmentId.make("env-remote");
  const input: PullRequestListInput = { state: "open", involvement: "all", limit: 99 };

  const gitlabEnvironment = EnvironmentId.make("gitlab-checkout");
  const openMergeRequest = {
    ...listEntry(7),
    provider: SourceControlProviderKind.make("gitlab"),
    host: "gitlab.com",
    url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/7",
    workspaceRoot: "/repo",
    body: "",
    changedFiles: 1,
    closedAt: null,
    mergedAt: null,
    reviewers: [],
    checks: [],
    mergeCapabilities: { merge: true, squash: true, rebase: false },
    capabilities: {
      diff: true,
      comment: false,
      search: true,
      actions: [],
      mergeMethods: [],
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    viewerPermissions: {
      actions: [],
      comment: false,
      resolve: false,
      verdicts: [],
      requestReviewers: false,
    },
  } satisfies PullRequestDetail & PullRequestListEntry;
  const checkout = {
    projectId: openMergeRequest.projectId,
    repository: openMergeRequest.repository,
    number: openMergeRequest.number,
  };
  const hosted = { ...checkout, host: openMergeRequest.host };
  const mergedAt = "2026-07-03T00:00:00Z";
  const mergedMergeRequest = {
    ...openMergeRequest,
    state: "merged",
    updatedAt: mergedAt,
    closedAt: mergedAt,
    mergedAt,
  } satisfies PullRequestDetail;
  const project: EnvironmentProject = {
    id: checkout.projectId,
    environmentId: gitlabEnvironment,
    title: "t3code",
    workspaceRoot: "/repo",
    repositoryIdentity: {
      canonicalKey: "gitlab.com/pingdotgg/t3code",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://gitlab.com/pingdotgg/t3code.git",
      },
      provider: openMergeRequest.provider,
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: openMergeRequest.createdAt,
    updatedAt: openMergeRequest.updatedAt,
  };

  effectIt.effect("held rows follow newer conflict verdicts for the same PR and branches", () =>
    Effect.gen(function* () {
      const row = { ...listEntry(42), mergeability: "unknown" as const, observedAt: 10 };
      const read = (entry: PullRequestListEntry) =>
        withObservedMergeability((atom) => registry.get(atom), local, entry);
      const detail = observations.handlers!.detail!;
      const target = { environmentId: local, input: row };
      yield* detail(
        target,
        { ...openMergeRequest, ...row, observedAt: 20, mergeability: "conflicting" },
        registry,
      );
      const conflicting = read(row);
      expect(conflicting.mergeability).toBe("conflicting");
      expect(read(row)).toBe(conflicting);
      expect(read({ ...row, host: "other.example.com" }).mergeability).toBe("unknown");
      expect(read({ ...row, baseBranch: "release" }).mergeability).toBe("unknown");
      expect(read({ ...row, observedAt: 30 }).mergeability).toBe("unknown");
      yield* detail(
        target,
        { ...openMergeRequest, ...row, observedAt: 40, mergeability: "mergeable" },
        registry,
      );
      expect(read(conflicting).mergeability).toBe("mergeable");
    }),
  );

  effectIt.effect("uses arrival order for an Azure checkout row without server timestamps", () =>
    Effect.gen(function* () {
      const provider = SourceControlProviderKind.make("azure-devops");
      const repository = "contoso/payments/_git/checkout";
      const row = { ...listEntry(43), provider, host: "dev.azure.com", repository: "checkout" };
      const projectLookup = vi.spyOn(environmentProjects, "projectAtom").mockReturnValue(
        Atom.make({
          ...project,
          environmentId: local,
          repositoryIdentity: {
            provider,
            canonicalKey: row.host + "/" + repository,
            displayName: repository,
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://dev.azure.com/" + repository,
            },
          },
        }),
      );
      try {
        const handlers = observations.handlers!;
        yield* handlers.list!({ environmentId: local, input }, answer([row], row.host), registry);
        yield* TestClock.adjust("1 millis");
        yield* handlers.detail!(
          { environmentId: local, input: { ...row, repository } },
          { ...openMergeRequest, ...row, repository, mergeability: "conflicting" },
          registry,
        );
        expect(
          withObservedMergeability((atom) => registry.get(atom), local, row).mergeability,
        ).toBe("conflicting");
      } finally {
        projectLookup.mockRestore();
      }
    }),
  );

  effectIt.effect("shares live observations between GitLab checkout and hosted references", () =>
    Effect.gen(function* () {
      const projectLookup = vi
        .spyOn(environmentProjects, "projectAtom")
        .mockReturnValue(Atom.make(project));
      try {
        const detail = observations.handlers!.detail!;
        yield* detail(
          { environmentId: gitlabEnvironment, input: checkout },
          openMergeRequest,
          registry,
        );
        expect(useSharedPullRequestSummary(gitlabEnvironment, hosted)?.state).toBe("open");
        yield* detail(
          { environmentId: gitlabEnvironment, input: hosted },
          mergedMergeRequest,
          registry,
        );
        expect(useSharedPullRequestSummary(gitlabEnvironment, checkout)?.state).toBe("merged");
        expect(
          useSharedPullRequestSummary(gitlabEnvironment, { ...hosted, host: "gitlab.example.com" }),
        ).toBeNull();
      } finally {
        projectLookup.mockRestore();
      }
    }),
  );

  it("restores every environment's first page as one merged list without stale failures or cursors", () => {
    const storage = makeStorage();
    rememberPullRequestListAnswer(
      storage,
      { environmentId: local, input },
      answer([listEntry(1, "2026-07-01T00:00:00Z")]),
    );
    rememberPullRequestListAnswer(
      storage,
      { environmentId: remote, input },
      answer([listEntry(2, "2026-07-03T00:00:00Z")], "gitlab.com"),
    );
    const restored = restorePullRequestList(storage, [
      { environmentId: local, input },
      { environmentId: remote, input },
    ]);
    expect(restored?.entries.map((row) => [row.environmentId, row.number])).toEqual([
      [remote, 2],
      [local, 1],
    ]);
    expect(restored?.viewers).toEqual({
      "env-local github.com": "Bilal",
      "env-remote gitlab.com": "Bilal",
    });
    expect(restored?.providers.map((provider) => provider.host)).toEqual([
      "github.com",
      "gitlab.com",
    ]);
    expect(restored?.errors).toEqual([]);
    expect(restored?.nextCursors).toEqual({});
  });

  it("falls back to a fresh read when the browser blocks storage", () => {
    vi.stubGlobal("window", {
      get localStorage(): Storage {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    try {
      expect(restoredPullRequestList([{ environmentId: local, input }])).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a page of rows and only first-page reads", () => {
    const storage = makeStorage();
    const rows = Array.from({ length: 120 }, (_, index) => listEntry(index + 1));
    rememberPullRequestListAnswer(storage, { environmentId: local, input }, answer(rows));
    const searched = { ...input, query: "fix" };
    rememberPullRequestListAnswer(storage, { environmentId: local, input: searched }, answer(rows));
    const continued = { ...input, cursors: { "pingdotgg/t3code": "cursor-1" } };
    rememberPullRequestListAnswer(
      storage,
      { environmentId: local, input: continued },
      answer(rows),
    );
    expect(
      restorePullRequestList(storage, [{ environmentId: local, input }])?.entries,
    ).toHaveLength(99);
    expect(restorePullRequestList(storage, [{ environmentId: local, input: searched }])).toBeNull();
    expect(
      restorePullRequestList(storage, [{ environmentId: local, input: continued }]),
    ).toBeNull();
  });

  it("restores answers kept under a project assignment for a cold start that has none yet", () => {
    const storage = makeStorage();
    rememberPullRequestListAnswer(
      storage,
      {
        environmentId: local,
        input: { ...input, projectIds: [ProjectId.make("project-1")] },
      },
      answer([listEntry(1)]),
    );
    rememberPullRequestListAnswer(
      storage,
      {
        environmentId: remote,
        input: { ...input, projectIds: [ProjectId.make("project-2")] },
      },
      answer([listEntry(2, "2026-07-03T00:00:00Z")]),
    );
    const restored = restorePullRequestList(storage, [
      { environmentId: local, input },
      { environmentId: remote, input },
    ]);
    expect(restored?.entries.map((row) => [row.environmentId, row.number])).toEqual([
      [remote, 2],
      [local, 1],
    ]);
  });

  it("shows a pull request once when answers from before a reassignment overlap", () => {
    const storage = makeStorage();
    rememberPullRequestListAnswer(
      storage,
      { environmentId: local, input },
      answer([listEntry(1, "2026-07-01T00:00:00Z")]),
    );
    rememberPullRequestListAnswer(
      storage,
      { environmentId: remote, input },
      answer([listEntry(1, "2026-07-03T00:00:00Z")]),
    );
    const restored = restorePullRequestList(storage, [
      { environmentId: local, input },
      { environmentId: remote, input },
    ]);
    expect(restored?.entries.map((row) => [row.environmentId, row.updatedAt])).toEqual([
      [local, "2026-07-01T00:00:00Z"],
    ]);
  });

  it("keeps a shared repository's rows when it moves to an environment that has not answered yet", () => {
    const storage = makeStorage();
    const own = ProjectId.make("project-own");
    const shared = { ...listEntry(2), projectId: ProjectId.make("project-shared") };
    rememberPullRequestListAnswer(
      storage,
      { environmentId: local, input },
      answer([{ ...listEntry(1), projectId: own }, shared]),
    );
    rememberPullRequestListAnswer(
      storage,
      { environmentId: remote, input },
      answer([listEntry(3, "2026-07-03T00:00:00Z")]),
    );
    // The shared repository now belongs to the remote environment, which has not answered yet.
    rememberPullRequestListAnswer(
      storage,
      { environmentId: local, input: { ...input, projectIds: [own] } },
      answer([{ ...listEntry(1), projectId: own }]),
    );
    const restored = restorePullRequestList(storage, [
      { environmentId: local, input },
      { environmentId: remote, input },
    ]);
    expect(restored?.entries.map((row) => row.number).toSorted()).toEqual([1, 2, 3]);
  });

  it("keeps one page per environment when retained rows join a partial answer", () => {
    const storage = makeStorage();
    const own = ProjectId.make("project-own");
    const shared = ProjectId.make("project-shared");
    const rows = (projectId: ProjectId, first: number) =>
      Array.from({ length: 99 }, (_, index) => ({ ...listEntry(first + index), projectId }));
    rememberPullRequestListAnswer(
      storage,
      { environmentId: local, input },
      answer(rows(shared, 1)),
    );
    rememberPullRequestListAnswer(
      storage,
      { environmentId: local, input: { ...input, projectIds: [own] } },
      answer(rows(own, 101)),
    );
    const restored = restorePullRequestList(storage, [{ environmentId: local, input }]);
    expect(restored?.entries).toHaveLength(99);
    expect(restored?.entries.every((row) => row.projectId === own)).toBe(true);
  });

  it("does not keep grown pages", () => {
    const storage = makeStorage();
    const grown = { ...input, limit: 198 };
    rememberPullRequestListAnswer(storage, { environmentId: local, input: grown }, answer([]));
    expect(restorePullRequestList(storage, [{ environmentId: local, input: grown }])).toBeNull();
  });

  it("forgets whole scopes, never one environment of a scope that is kept", () => {
    const storage = makeStorage();
    const scoped = (projectIndex: number) => ({
      ...input,
      projectId: ProjectId.make(`p-${projectIndex}`),
    });
    for (let projectIndex = 0; projectIndex < 9; projectIndex++) {
      for (const [offset, environmentId] of [local, remote].entries()) {
        rememberPullRequestListAnswer(
          storage,
          { environmentId, input: scoped(projectIndex) },
          answer([listEntry(projectIndex * 2 + offset + 1, `2026-07-0${2 - offset}T00:00:00Z`)]),
        );
      }
    }
    const restore = (projectIndex: number) =>
      restorePullRequestList(storage, [
        { environmentId: local, input: scoped(projectIndex) },
        { environmentId: remote, input: scoped(projectIndex) },
      ]);
    expect(restore(0)).toBeNull();
    for (let projectIndex = 1; projectIndex < 9; projectIndex++) {
      expect(restore(projectIndex)?.entries.map((row) => row.environmentId)).toEqual([
        local,
        remote,
      ]);
    }
  });
  it("names the environment whose list failed while the others' rows still show", () => {
    const failure = new Error(
      "Relay could not reach the environment endpoint (endpoint_request_failed).",
    );
    listAnswers.set(local, Atom.make(AsyncResult.success(answer([listEntry(1)]))));
    listAnswers.set(remote, Atom.make(AsyncResult.failure(Cause.fail(failure))));

    const view = usePullRequestList([
      { environmentId: local, input },
      { environmentId: remote, input },
    ]);

    expect(view.data?.entries.map((row) => [row.environmentId, row.number])).toEqual([[local, 1]]);
    expect(view.error).toEqual({
      environmentId: remote,
      message: failure.message,
      failure,
    });
  });

  it("reuses saved PR summary state when thread shells change without PR link changes", () => {
    const projectId = ProjectId.make("pull-request-cache-test");
    const pullRequests = [
      {
        host: "github.com",
        repository: "acme/widget",
        number: 7,
        url: "https://github.com/acme/widget/pull/7",
        source: "manual" as const,
        linkedAt: "2026-09-10T00:00:00Z",
        stack: null,
        snapshot: {
          title: "Improve widget",
          state: "open" as const,
          isDraft: false,
          headBranch: "improve-widget",
          baseBranch: "main",
          updatedAt: "2026-09-10T00:00:00Z",
          syncedAt: "2026-09-10T00:00:00Z",
          author: { login: "oliver", name: null, avatarUrl: null },
          mergeability: "mergeable" as const,
          checksState: "passing" as const,
        },
      },
    ];
    const first = deriveSavedPullRequestSummaries(
      [
        { environmentId: local, projectId, pullRequests: undefined },
        { environmentId: local, projectId, pullRequests },
      ],
      null,
    );
    expect(first.summaries.size).toBe(1);

    // Adding or updating threads without PR links, or keeping the same pullRequests reference,
    // preserves the exact state and summary Map reference.
    const unchanged = deriveSavedPullRequestSummaries(
      [
        { environmentId: local, projectId, pullRequests: [] },
        { environmentId: local, projectId, pullRequests },
        { environmentId: remote, projectId, pullRequests: undefined },
      ],
      first,
    );
    expect(unchanged).toBe(first);

    // Updating a thread's pullRequests array or clearing it rebuilds summaries.
    const updated = deriveSavedPullRequestSummaries(
      [
        {
          environmentId: local,
          projectId,
          pullRequests: [
            {
              ...pullRequests[0]!,
              snapshot: { ...pullRequests[0]!.snapshot, title: "Improve widget v2" },
            },
          ],
        },
      ],
      unchanged,
    );
    expect(updated).not.toBe(unchanged);
    expect([...updated.summaries.values()][0]?.title).toBe("Improve widget v2");

    const cleared = deriveSavedPullRequestSummaries(
      [{ environmentId: local, projectId, pullRequests: [] }],
      updated,
    );
    expect(cleared.summaries.size).toBe(0);
  });
});
