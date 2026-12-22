import { describe, expect, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { PullRequestAnswerHandlers } from "@t3tools/client-runtime/state/pull-requests";
import {
  EnvironmentId,
  ProjectId,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestListInput,
  PullRequestUnavailableError,
  PullRequestOperationError,
  type PullRequestFilesViewedResult,
  type PullRequestListResult,
  type PullRequestSummary,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { vi } from "vite-plus/test";

const listAnswers = vi.hoisted(() => new Map<string, unknown>());
const answerHandlers = vi.hoisted(
  (): {
    filesViewed: PullRequestAnswerHandlers["filesViewed"];
    handlers: PullRequestAnswerHandlers | undefined;
  } => ({
    filesViewed: undefined,
    handlers: undefined,
  }),
);
const registry = await vi.hoisted(async () =>
  (await import("effect/reactivity")).AtomRegistry.make(),
);
const savedThreads = await vi.hoisted(async () =>
  (await import("effect/reactivity")).Atom.make<
    ReadonlyArray<{
      environmentId: EnvironmentId;
      projectId: ProjectId;
      pullRequests: ReadonlyArray<ThreadPullRequestLink>;
    }>
  >([]),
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
vi.mock("./threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./threads")>();
  return {
    ...actual,
    environmentThreadShells: { ...actual.environmentThreadShells, threadShellsAtom: savedThreads },
  };
});
vi.mock("@t3tools/client-runtime/state/pull-requests", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@t3tools/client-runtime/state/pull-requests")>();
  return {
    ...actual,
    createPullRequestEnvironmentAtoms: (
      ...args: Parameters<typeof actual.createPullRequestEnvironmentAtoms>
    ) => {
      answerHandlers.filesViewed = args[1]?.filesViewed;
      answerHandlers.handlers = args[1];
      return {
        ...actual.createPullRequestEnvironmentAtoms(...args),
        list: ({ environmentId }: { readonly environmentId: string }) =>
          listAnswers.get(environmentId),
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
  observePullRequestChecks,
  observePullRequestMetadata,
  newestPullRequestSummary,
  newestDisplayedPullRequestSummary,
  rememberPullRequestListAnswer,
  restorePullRequestList,
  observeFailedPullRequestList,
  mergeMeituanListSignIns,
  subscribePullRequestFilesViewedAnswers,
  usePullRequestList,
  useSharedPullRequestSummary,
} from "./pullRequests";
import {
  readPullRequestDetailSnapshot,
  writePullRequestDetailSnapshot,
} from "../components/pullRequest/pullRequestDetail.logic";

it("keeps saved pull request snapshots on their explicit web origins", () => {
  const environmentId = EnvironmentId.make("saved-origins");
  const projectId = ProjectId.make("same-host");
  const reference = { projectId, host: "gitlab.test", repository: "acme/widget", number: 7 };
  const saved = (origin: string, state: "open" | "merged"): ThreadPullRequestLink => ({
    ...reference,
    url: `${origin}/acme/widget/-/merge_requests/7`,
    source: "manual",
    linkedAt: "2026-09-08T00:00:00.000Z",
    stack: null,
    snapshot: {
      state,
      isDraft: false,
      title: state,
      headBranch: "feature",
      baseBranch: "main",
      updatedAt: "2026-09-08T00:00:00.000Z",
      syncedAt: "2026-09-08T00:00:00.000Z",
    },
  });
  registry.set(savedThreads, [
    {
      environmentId,
      projectId,
      pullRequests: [saved("http://gitlab.test", "open"), saved("https://gitlab.test", "merged")],
    },
  ]);
  try {
    const provider = SourceControlProviderKind.make("gitlab");
    expect(useSharedPullRequestSummary(environmentId, reference)).toBeNull();
    expect(
      useSharedPullRequestSummary(environmentId, {
        ...reference,
        target: { provider, origin: "http://gitlab.test" },
      })?.state,
    ).toBe("open");
    expect(
      useSharedPullRequestSummary(environmentId, {
        ...reference,
        target: { provider, origin: "https://gitlab.test" },
      })?.state,
    ).toBe("merged");
  } finally {
    registry.set(savedThreads, []);
  }
});

it.effect("delivers viewed-file reads only to the matching web origin", ({ onTestFinished }) =>
  Effect.gen(function* () {
    const query = (origin: string) => ({
      environmentId: EnvironmentId.make("files-viewed"),
      input: {
        projectId: ProjectId.make("project"),
        host: "forge.test",
        repository: "acme/widget",
        number: 7,
        target: { provider: SourceControlProviderKind.make("gitlab"), origin },
      },
    });
    const http = query("http://forge.test");
    const https = query("https://forge.test");
    const onHttpAnswer = vi.fn();
    const onHttpsAnswer = vi.fn();
    onTestFinished(subscribePullRequestFilesViewedAnswers(http, onHttpAnswer));
    onTestFinished(subscribePullRequestFilesViewedAnswers(https, onHttpsAnswer));
    const receive = answerHandlers.filesViewed;
    if (receive === undefined) throw new Error("Missing viewed-file read handler");
    const unviewed: PullRequestFilesViewedResult = { files: [], truncated: false };
    const viewed: PullRequestFilesViewedResult = {
      files: [{ path: "a.ts", state: "viewed" }],
      truncated: false,
    };

    yield* receive(https, unviewed, registry);
    expect(onHttpsAnswer).toHaveBeenCalledExactlyOnceWith(unviewed);
    expect(onHttpAnswer).not.toHaveBeenCalled();

    yield* receive(http, viewed, registry);
    expect(onHttpAnswer).toHaveBeenCalledExactlyOnceWith(viewed);
    expect(onHttpsAnswer).toHaveBeenCalledTimes(1);
  }),
);

it("observes both typed list failures without changing their status or replaying cached timestamps", () => {
  const listResult: PullRequestListResult = {
    viewers: {},
    providers: [],
    entries: [],
    errors: [],
    truncated: false,
    nextCursors: {},
  };
  using clock = vi.spyOn(Date, "now").mockReturnValue(100);
  for (const error of [
    new PullRequestUnavailableError({ reason: "cli-unauthenticated", listResult }),
    new PullRequestOperationError({ operation: "list", detail: "HTTP 403", listResult }),
  ]) {
    clock.mockReturnValue(100);
    const failure = AsyncResult.failure<PullRequestListResult, unknown>(Cause.fail(error));
    expect(observeFailedPullRequestList(failure)).toEqual({ value: listResult, observedAt: 100 });
    clock.mockReturnValue(200);
    expect(observeFailedPullRequestList(failure)?.observedAt).toBe(100);
    expect(failure._tag).toBe("Failure");
    expect(observeFailedPullRequestList({ ...failure, waiting: true })).toBeUndefined();
  }
  expect(
    observeFailedPullRequestList(
      AsyncResult.failure(Cause.fail(new PullRequestUnavailableError({ reason: "cli-missing" }))),
    ),
  ).toBeUndefined();
});

it("keeps Meituan sign-in failures visible across successful continuation pages", () => {
  const environmentId = EnvironmentId.make("mixed");
  const issue = new Map([[environmentId, "expired"]] as const);
  const baseline = new Map();
  const active = {
    meituanSignIns: new Map(),
    observations: [
      [
        environmentId,
        {
          viewers: {},
          providers: [],
          entries: [],
          errors: [],
          truncated: false,
          nextCursors: {},
        },
        1,
      ],
    ],
  } satisfies Parameters<typeof mergeMeituanListSignIns>[1];
  const cursors = { [environmentId]: { "github https://github.com team/repo": "next" } };
  expect(mergeMeituanListSignIns(issue, active, cursors)).toEqual(issue);
  expect(mergeMeituanListSignIns(baseline, active, cursors, issue)).toEqual(issue);
  expect(mergeMeituanListSignIns(issue, active, null, issue).size).toBe(0);
});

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

  it.each([true, false])(
    "reconciles checkout and hosted snapshots on reload (checkout merged: %s)",
    (checkoutMerged) => {
      const environmentId = EnvironmentId.make(`gitlab-reloaded-${checkoutMerged}`);
      const storage = makeStorage();
      writePullRequestDetailSnapshot(
        storage,
        environmentId,
        hosted,
        checkoutMerged ? openMergeRequest : mergedMergeRequest,
      );
      writePullRequestDetailSnapshot(
        storage,
        environmentId,
        checkout,
        checkoutMerged ? mergedMergeRequest : openMergeRequest,
      );
      const projectLookup = vi
        .spyOn(environmentProjects, "projectAtom")
        .mockReturnValue(Atom.make(project));
      vi.stubGlobal("window", { localStorage: storage });
      try {
        expect(readPullRequestDetailSnapshot(storage, environmentId, hosted)?.state).toBe(
          checkoutMerged ? "open" : "merged",
        );
        expect(
          useSharedPullRequestSummary(environmentId, checkout, { restoreDetail: true })?.state,
        ).toBe("merged");
        expect(
          useSharedPullRequestSummary(environmentId, hosted, { restoreDetail: true })?.state,
        ).toBe("merged");
      } finally {
        vi.unstubAllGlobals();
        projectLookup.mockRestore();
      }
    },
  );

  it("ignores a hostless cached detail left by the checkout's previous remote", () => {
    const environmentId = EnvironmentId.make("gitlab-remote-changed");
    const storage = makeStorage();
    writePullRequestDetailSnapshot(storage, environmentId, checkout, {
      ...mergedMergeRequest,
      url: "https://gitlab.com/someone-else/fork/-/merge_requests/7",
    });
    const projectLookup = vi
      .spyOn(environmentProjects, "projectAtom")
      .mockReturnValue(Atom.make(project));
    vi.stubGlobal("window", { localStorage: storage });
    try {
      expect(
        useSharedPullRequestSummary(environmentId, checkout, { restoreDetail: true }),
      ).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      projectLookup.mockRestore();
    }
  });

  it.effect("held rows follow newer conflict verdicts for the same PR and branches", () =>
    Effect.gen(function* () {
      const row = { ...listEntry(42), mergeability: "unknown" as const, observedAt: 10 };
      const read = (entry: PullRequestListEntry) =>
        withObservedMergeability((atom) => registry.get(atom), local, entry);
      const detail = answerHandlers.handlers!.detail!;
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

  it.effect("uses arrival order for an Azure checkout row without server timestamps", () =>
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
      const originalGet = sourceControlClients.get;
      const clientLookup = vi.spyOn(sourceControlClients, "get").mockImplementation((kind) => ({
        ...originalGet(kind),
        ...(kind === provider ? { repositorySelector: () => "checkout" } : {}),
      }));
      try {
        const handlers = answerHandlers.handlers!;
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
        clientLookup.mockRestore();
        projectLookup.mockRestore();
      }
    }),
  );

  it.effect("shares live observations between GitLab checkout and hosted references", () =>
    Effect.gen(function* () {
      const projectLookup = vi
        .spyOn(environmentProjects, "projectAtom")
        .mockReturnValue(Atom.make(project));
      try {
        const detail = answerHandlers.handlers!.detail!;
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

  it.effect("keeps observed status on distinct hosts separate", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("multi-host-status");
      const github = { ...listEntry(7), state: "merged" } satisfies PullRequestListEntry;
      const gitlab = {
        ...github,
        provider: SourceControlProviderKind.make("gitlab"),
        host: "gitlab.com",
        url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/7",
        state: "open",
      } satisfies PullRequestListEntry;
      yield* answerHandlers.handlers!.list!(
        { environmentId, input: { state: "all", involvement: "all" } },
        {
          viewers: {},
          providers: [],
          entries: [github, gitlab],
          errors: [],
          truncated: false,
          nextCursors: {},
        },
        registry,
      );
      expect(
        useSharedPullRequestSummary(environmentId, {
          ...github,
          target: { provider: github.provider, origin: "https://github.com" },
        })?.state,
      ).toBe("merged");
      expect(
        useSharedPullRequestSummary(environmentId, {
          ...gitlab,
          target: { provider: gitlab.provider, origin: "https://gitlab.com" },
        })?.state,
      ).toBe("open");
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
});
