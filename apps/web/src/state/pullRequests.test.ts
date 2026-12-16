import { SourceControlProviderKind } from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { PullRequestAnswerHandlers } from "@t3tools/client-runtime/state/pull-requests";
import {
  EnvironmentId,
  ProjectId,
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListResult,
  type PullRequestRef,
  type PullRequestSummary,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const listAnswers = vi.hoisted(() => new Map<string, unknown>());
const observations = vi.hoisted(() => ({
  handlers: undefined as PullRequestAnswerHandlers | undefined,
}));
const detailAnswers = vi.hoisted(() => new Map<string, unknown>());
const projectIdentities = vi.hoisted(() => new Map<string, RepositoryIdentity | null>());
const capturedHandlers = vi.hoisted(
  () =>
    ({
      pullRequests: undefined as PullRequestAnswerHandlers | undefined,
      linkedSummary: undefined as
        | ((
            target: { readonly environmentId: EnvironmentId; readonly input: PullRequestRef },
            summary: PullRequestSummary,
            atomRegistry: unknown,
          ) => Effect.Effect<void>)
        | undefined,
    }) as {
      pullRequests: PullRequestAnswerHandlers | undefined;
      linkedSummary:
        | ((
            target: { readonly environmentId: EnvironmentId; readonly input: PullRequestRef },
            summary: PullRequestSummary,
            atomRegistry: unknown,
          ) => Effect.Effect<void>)
        | undefined;
    },
);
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
vi.mock("@t3tools/client-runtime/state/pull-requests", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@t3tools/client-runtime/state/pull-requests")>();
  return {
    ...actual,
    createLinkedPullRequestSummaryAtomFamily: (
      ...args: Parameters<typeof actual.createLinkedPullRequestSummaryAtomFamily>
    ) => {
      capturedHandlers.linkedSummary = args[2] as typeof capturedHandlers.linkedSummary;
      return actual.createLinkedPullRequestSummaryAtomFamily(...args);
    },
    createPullRequestEnvironmentAtoms: (
      ...args: Parameters<typeof actual.createPullRequestEnvironmentAtoms>
    ) => {
      observations.handlers = args[1];
      capturedHandlers.pullRequests = args[1];
      return {
        ...actual.createPullRequestEnvironmentAtoms(...args),
        list: ({ environmentId }: { readonly environmentId: string }) =>
          listAnswers.get(environmentId),
        detail: ({ input }: { readonly input: PullRequestRef }) =>
          detailAnswers.get(`${input.host ?? ""}|${input.repository}|${input.number}`),
      };
    },
  };
});
import { environmentProjects } from "./projects";
import {
  deriveSavedPullRequestSummaries,
  withObservedMergeability,
  newestPullRequestObservation,
  observedPullRequestSummary,
  observedPullRequestTitle,
  observePullRequestChecks,
  observePullRequestMetadata,
  newestPullRequestSummary,
  newestDisplayedPullRequestSummary,
  rememberPullRequestListAnswer,
  restorePullRequestList,
  usePullRequestDetails,
  usePullRequestList,
  useSharedPullRequestSummary,
} from "./pullRequests";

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
      projectTitle: "t3code",
      repository: "pingdotgg/t3code",
      number,
      title: `Pull request ${number}`,
      url: `https://github.com/pingdotgg/t3code/pull/${number}`,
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
      errors: [{ projectId: ProjectId.make("project-1"), projectTitle: "t3code", message: "boom" }],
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

  it("surfaces non-not-found detail errors while ignoring repository-local not-found failures", () => {
    const projectId = ProjectId.make("project-1");
    const notFound = new PullRequestOperationError({
      operation: "detail",
      detail: "Pull request not found.",
      reason: "not-found",
    });
    const unauthenticated = new PullRequestUnavailableError({
      reason: "cli-unauthenticated",
    });
    const foundDetail = {
      ...summary({ projectId, repository: "acme/api", number: 25 }),
      capabilities: {
        diff: true,
        comment: true,
        actions: [],
        mergeMethods: [],
        search: true,
        review: { inlineComment: true, reply: true, resolve: true, verdicts: [] },
        reviewers: { request: false, listCandidates: false },
      },
      projectTitle: "Workspace",
      workspaceRoot: "/workspace/acme/api",
      body: "",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      createdAt: "2026-09-09T00:00:00Z",
      mergedAt: null,
      closedAt: null,
      reviewers: [],
      labels: [],
      checks: [],
      mergeCapabilities: { merge: false, squash: false, rebase: false },
      viewerPermissions: {
        actions: [],
        comment: false,
        resolve: false,
        verdicts: [],
        requestReviewers: false,
      },
    } as PullRequestDetail;

    detailAnswers.clear();
    detailAnswers.set(
      "github.com|acme/api|25",
      Atom.make(AsyncResult.failure(Cause.fail(notFound))),
    );
    detailAnswers.set(
      "gitlab.com|acme/api|25",
      Atom.make(AsyncResult.failure(Cause.fail(unauthenticated))),
    );
    const failedView = usePullRequestDetails([
      {
        environmentId: local,
        input: { projectId, host: "github.com", repository: "acme/api", number: 25 },
      },
      {
        environmentId: local,
        input: { projectId, host: "gitlab.com", repository: "acme/api", number: 25 },
      },
    ]);
    expect(failedView.details).toEqual([]);
    expect(failedView.error).toMatchObject({ environmentId: local });

    detailAnswers.set(
      "github.com|acme/api|26",
      Atom.make(AsyncResult.failure(Cause.fail(notFound))),
    );
    detailAnswers.set(
      "gitlab.com|acme/api|26",
      Atom.make(AsyncResult.failure(Cause.fail(notFound))),
    );
    const notFoundView = usePullRequestDetails([
      {
        environmentId: local,
        input: { projectId, host: "github.com", repository: "acme/api", number: 26 },
      },
      {
        environmentId: local,
        input: { projectId, host: "gitlab.com", repository: "acme/api", number: 26 },
      },
    ]);
    expect(notFoundView.details).toEqual([]);
    expect(notFoundView.error).toBeNull();

    detailAnswers.set(
      "github.com|acme/api|27",
      Atom.make(AsyncResult.failure(Cause.fail(notFound))),
    );
    detailAnswers.set(
      "gitlab.com|acme/api|27",
      Atom.make(AsyncResult.success({ ...foundDetail, number: 27 })),
    );
    const foundView = usePullRequestDetails([
      {
        environmentId: local,
        input: { projectId, host: "github.com", repository: "acme/api", number: 27 },
      },
      {
        environmentId: local,
        input: { projectId, host: "gitlab.com", repository: "acme/api", number: 27 },
      },
    ]);
    expect(foundView.details).toEqual([{ ...foundDetail, number: 27 }]);
    expect(foundView.error).toBeNull();
  });
});

describe("pull request observation host isolation", () => {
  beforeEach(() => {
    vi.spyOn(environmentProjects, "projectAtom").mockImplementation(
      ({ environmentId, projectId }) =>
        Atom.make(
          projectIdentities.has(`${environmentId}|${projectId}`)
            ? ({
                repositoryIdentity: projectIdentities.get(`${environmentId}|${projectId}`) ?? null,
              } as EnvironmentProject)
            : null,
        ),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const environmentId = EnvironmentId.make("env-host-isolation");
  const listInput: PullRequestListInput = { state: "all", involvement: "all", limit: 50 };

  const makeEntry = (overrides: Partial<PullRequestListEntry>): PullRequestListEntry => ({
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: ProjectId.make("project-tracked"),
    projectTitle: "Workspace",
    repository: "acme/api",
    number: 7,
    title: "Public PR",
    url: "https://github.com/acme/api/pull/7",
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: "feat/public",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-09-09T00:00:00Z",
    updatedAt: "2026-09-10T00:00:00Z",
    observedAt: 100,
    viewerReviewRequested: false,
    labels: [],
    checksState: "passing",
    ...overrides,
  });

  const makeDetail = (overrides: Partial<PullRequestDetail>): PullRequestDetail =>
    ({
      ...summary(),
      capabilities: {
        diff: true,
        comment: true,
        actions: [],
        mergeMethods: [],
        search: true,
        review: { inlineComment: true, reply: true, resolve: true, verdicts: [] },
        reviewers: { request: false, listCandidates: false },
      },
      projectTitle: "Workspace",
      workspaceRoot: "/workspace/acme/api",
      body: "",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      createdAt: "2026-09-09T00:00:00Z",
      mergedAt: null,
      closedAt: null,
      reviewers: [],
      labels: [],
      checks: [],
      mergeCapabilities: { merge: false, squash: false, rebase: false },
      viewerPermissions: {
        actions: [],
        comment: false,
        resolve: false,
        verdicts: [],
        requestReviewers: false,
      },
      ...overrides,
    }) as PullRequestDetail;

  effectIt.effect(
    "isolates observations across hosts for same-named tracked-folder repositories",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("project-tracked-multi-host");
        projectIdentities.set(`${environmentId}|${projectId}`, null);
        const handlers = capturedHandlers.pullRequests!;
        const linkedSummary = capturedHandlers.linkedSummary!;

        const publicRef: PullRequestRef = {
          projectId,
          host: "github.com",
          repository: "acme/api",
          number: 7,
        };
        const enterpriseRef: PullRequestRef = {
          projectId,
          host: "github.example.com",
          repository: "acme/api",
          number: 7,
        };

        // List writes a merged PR on github.com and an open PR on github.example.com under one project.
        yield* handlers.list!(
          { environmentId, input: listInput },
          {
            viewers: {},
            providers: [],
            entries: [
              makeEntry({
                projectId,
                host: "github.com",
                title: "Public merged PR",
                url: "https://github.com/acme/api/pull/7",
                state: "merged",
                checksState: "passing",
                observedAt: 100,
              }),
              makeEntry({
                projectId,
                host: "github.example.com",
                title: "Enterprise open PR",
                url: "https://github.example.com/acme/api/pull/7",
                state: "open",
                checksState: "pending",
                observedAt: 100,
              }),
            ],
            errors: [],
            truncated: false,
            nextCursors: {},
          },
          registry,
        );

        expect(useSharedPullRequestSummary(environmentId, enterpriseRef)).toMatchObject({
          state: "open",
          title: "Enterprise open PR",
          checksState: "pending",
        });
        expect(useSharedPullRequestSummary(environmentId, publicRef)).toMatchObject({
          state: "merged",
          title: "Public merged PR",
          checksState: "passing",
        });
        // Mixed case and surrounding whitespace share the same normalized host key.
        expect(
          observedPullRequestTitle(registry, environmentId, {
            ...enterpriseRef,
            host: " GitHub.Example.COM ",
          }),
        ).toBe("Enterprise open PR");
        expect(observedPullRequestTitle(registry, environmentId, publicRef)).toBe(
          "Public merged PR",
        );

        // Checks, detail, edits, and linked summaries for one host must not bleed into the other.
        yield* handlers.checks!(
          { environmentId, input: enterpriseRef },
          {
            observedAt: 200,
            state: "open",
            checks: [
              {
                name: "ci",
                status: "failure",
                description: null,
                url: null,
              },
            ],
          },
          registry,
        );
        expect(useSharedPullRequestSummary(environmentId, enterpriseRef)?.checksState).toBe(
          "failing",
        );
        expect(useSharedPullRequestSummary(environmentId, publicRef)?.checksState).toBe("passing");

        yield* handlers.acceptedEdit!(
          { environmentId, input: enterpriseRef },
          { reference: enterpriseRef, title: "Enterprise edited title" },
          registry,
        );
        expect(observedPullRequestTitle(registry, environmentId, enterpriseRef)).toBe(
          "Enterprise edited title",
        );
        expect(observedPullRequestTitle(registry, environmentId, publicRef)).toBe(
          "Public merged PR",
        );

        // A hostless detail/linked summary resolves its host from the answer URL.
        const hostlessRef: PullRequestRef = { projectId, repository: "acme/api", number: 7 };
        yield* handlers.detail!(
          { environmentId, input: hostlessRef },
          makeDetail({
            projectId,
            repository: "acme/api",
            number: 7,
            title: "Enterprise detail title",
            url: "https://github.example.com/acme/api/pull/7",
            state: "open",
            updatedAt: "2026-09-12T00:00:00Z",
            observedAt: 300,
            checks: [{ name: "ci", status: "success", description: null, url: null }],
          }),
          registry,
        );
        expect(useSharedPullRequestSummary(environmentId, enterpriseRef)).toMatchObject({
          state: "open",
          title: "Enterprise detail title",
          checksState: "passing",
        });
        expect(useSharedPullRequestSummary(environmentId, publicRef)?.title).toBe(
          "Public merged PR",
        );

        yield* linkedSummary(
          { environmentId, input: hostlessRef },
          summary({
            projectId,
            repository: "acme/api",
            number: 7,
            title: "Enterprise linked title",
            url: "https://github.example.com/acme/api/pull/7",
            state: "open",
            updatedAt: "2026-09-13T00:00:00Z",
            observedAt: 400,
          }),
          registry,
        );
        expect(observedPullRequestTitle(registry, environmentId, enterpriseRef)).toBe(
          "Enterprise linked title",
        );
        expect(observedPullRequestTitle(registry, environmentId, publicRef)).toBe(
          "Public merged PR",
        );
      }),
  );

  effectIt.effect(
    "resolves hostless references through project repository identity so they share with hostful reads",
    () =>
      Effect.gen(function* () {
        const githubProjectId = ProjectId.make("project-root-github");
        const gitlabProjectId = ProjectId.make("project-root-gitlab");
        projectIdentities.set(`${environmentId}|${githubProjectId}`, {
          canonicalKey: "github.com/acme/api",
          provider: SourceControlProviderKind.make("github"),
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.com/acme/api.git",
          },
        });
        projectIdentities.set(`${environmentId}|${gitlabProjectId}`, {
          canonicalKey: "gitlab.example.com/acme/api",
          provider: SourceControlProviderKind.make("gitlab"),
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "git@gitlab.example.com:acme/api.git",
          },
        });

        const handlers = capturedHandlers.pullRequests!;
        yield* handlers.list!(
          { environmentId, input: listInput },
          {
            viewers: {},
            providers: [],
            entries: [
              makeEntry({
                projectId: githubProjectId,
                host: "github.com",
                title: "GitHub root PR",
                url: "https://github.com/acme/api/pull/7",
                checksState: "pending",
                observedAt: 100,
              }),
              makeEntry({
                provider: SourceControlProviderKind.make("gitlab"),
                projectId: gitlabProjectId,
                host: "gitlab.example.com",
                title: "GitLab root MR",
                url: "https://gitlab.example.com/acme/api/-/merge_requests/7",
                checksState: "pending",
                observedAt: 100,
              }),
            ],
            errors: [],
            truncated: false,
            nextCursors: {},
          },
          registry,
        );

        const hostlessGithubRef: PullRequestRef = {
          projectId: githubProjectId,
          repository: "acme/api",
          number: 7,
        };
        const hostlessGitlabRef: PullRequestRef = {
          projectId: gitlabProjectId,
          repository: "acme/api",
          number: 7,
        };

        expect(useSharedPullRequestSummary(environmentId, hostlessGithubRef)?.title).toBe(
          "GitHub root PR",
        );
        expect(observedPullRequestTitle(registry, environmentId, hostlessGithubRef)).toBe(
          "GitHub root PR",
        );
        expect(useSharedPullRequestSummary(environmentId, hostlessGitlabRef)?.title).toBe(
          "GitLab root MR",
        );

        // Hostless checks and accepted edits land in the same host-qualified entry.
        yield* handlers.checks!(
          { environmentId, input: hostlessGitlabRef },
          {
            observedAt: 200,
            state: "open",
            checks: [{ name: "pipeline", status: "success", description: null, url: null }],
          },
          registry,
        );
        yield* handlers.acceptedEdit!(
          { environmentId, input: hostlessGithubRef },
          { reference: hostlessGithubRef, title: "GitHub edited via hostless ref" },
          registry,
        );

        expect(
          useSharedPullRequestSummary(environmentId, {
            ...hostlessGitlabRef,
            host: "gitlab.example.com",
          })?.checksState,
        ).toBe("passing");
        expect(
          useSharedPullRequestSummary(environmentId, {
            ...hostlessGithubRef,
            host: "github.com",
          })?.title,
        ).toBe("GitHub edited via hostless ref");
      }),
  );
});
