import {
  AuthFilesystemReadScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationSearchThreadsResult,
} from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { nextShownOrder, type ShownOrder } from "@t3tools/client-runtime/state/thread-search";
import type { VcsRefTarget } from "@t3tools/client-runtime/state/vcs";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  sessionAtom: {},
  searchEntriesAtom: {},
  pendingSearchAtom: {},
  pullRequestListAtom: {},
  searchEntries: vi.fn((): unknown => mocks.searchEntriesAtom),
  pullRequestList: vi.fn((): unknown => mocks.pullRequestListAtom),
  listRefs: vi.fn(),
  threadSearch: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("./session", () => ({
  environmentSession: { sessionStateAtom: () => mocks.sessionAtom },
}));
vi.mock("./presentation", () => ({
  useEnvironmentPresentation: () => ({
    isReady: true,
    presentation: { connection: { phase: "connected", error: null } },
  }),
}));
vi.mock("./pull-requests", () => ({
  composerPullRequests: { list: mocks.pullRequestList },
}));
vi.mock("./projects", () => ({
  projectEnvironment: { searchEntries: mocks.searchEntries },
}));
vi.mock("./atom-registry", () => ({ appAtomRegistry: { refresh: mocks.refresh } }));
vi.mock("./orchestration", () => ({
  orchestrationEnvironment: { threadSearch: mocks.threadSearch },
}));
vi.mock("./vcs", () => ({ vcsEnvironment: { listRefs: mocks.listRefs } }));
vi.mock("./threads", () => ({
  olderSettledThreads: { olderSettledAtom: () => Atom.make(null) },
  threadFamilies: { mountRows: () => () => {} },
}));
vi.mock("./query", () => ({
  useEnvironmentQuery: (atom: unknown) => ({
    data:
      atom === mocks.sessionAtom
        ? sessionData
        : atom === mocks.searchEntriesAtom
          ? searchEntriesData
          : atom === mocks.pullRequestListAtom
            ? pullRequestListData
            : null,
    error: null,
    isPending: atom === mocks.pendingSearchAtom,
    refresh: () => {},
  }),
}));

const sessionData = { authenticated: true, scopes: [AuthFilesystemReadScope] };
const searchEntriesData = { entries: [{ path: "src/only-in-original.ts", kind: "file" }] };
const pullRequestListData = {
  entries: [
    {
      projectId: ProjectId.make("project-1"),
      host: "github.com",
      repository: "owner/repo",
      number: 7,
      url: "https://github.com/owner/repo/pull/7",
      title: "Fix caf\u00e9",
      headBranch: "fix/cafe",
      baseBranch: "main",
      state: "open",
      isDraft: false,
      updatedAt: "2026-07-02T00:00:00Z",
    },
    {
      projectId: ProjectId.make("project-1"),
      host: "github.com",
      repository: "owner/repo",
      number: 8,
      url: "https://github.com/owner/repo/pull/8",
      title: "Έλεγχος σύνδεσης",
      headBranch: "fix/connection",
      baseBranch: "main",
      state: "open",
      isDraft: false,
      updatedAt: "2026-07-02T00:00:00Z",
    },
  ],
  errors: [],
};

import {
  useComposerPathSearch,
  useComposerPullRequestSearch,
  usePaginatedBranches,
  useThreadSearch,
  type ComposerPathSearchTarget,
} from "./queries";

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  mocks.searchEntries.mockReset();
  mocks.searchEntries.mockImplementation((): unknown => mocks.searchEntriesAtom);
  const root = createRoot(document.createElement("div"));
  let latest: ReturnType<typeof useComposerPathSearch> | null = null;
  function Probe({ target }: { readonly target: ComposerPathSearchTarget }) {
    latest = useComposerPathSearch(target);
    return null;
  }

  return {
    get result() {
      return latest;
    },
    render(target: ComposerPathSearchTarget) {
      act(() => root.render(<Probe target={{ ...target }} />));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.useRealTimers();
    },
  };
}

const target = {
  environmentId: EnvironmentId.make("test-environment"),
  cwd: "/repo",
  query: "src",
};

it.each([
  { query: "src", expected: "src" },
  { query: "a".repeat(256), expected: "a".repeat(256) },
  {
    query: ["a".repeat(86), "b".repeat(86), "c".repeat(86), "unique.ts"].join("/"),
    expected: ["a".repeat(86), "b".repeat(86), "c".repeat(82)].join("/"),
  },
  { query: `${"a".repeat(255)}😀/boundary.ts`, expected: "a".repeat(255) },
  { query: `${"a".repeat(254)}😀/boundary.ts`, expected: `${"a".repeat(254)}😀` },
])("keeps the search deadline and bounds the request for query: $query", ({ query, expected }) => {
  using harness = setup();
  harness.render({ ...target, query: null });
  harness.render({ ...target, query: ` ${query} ` });
  act(() => vi.advanceTimersByTime(100));
  harness.render({ ...target, query });
  act(() => vi.advanceTimersByTime(99));
  expect(mocks.searchEntries).not.toHaveBeenCalled();

  act(() => vi.advanceTimersByTime(1));
  expect(mocks.searchEntries).toHaveBeenLastCalledWith({
    environmentId: target.environmentId,
    input: { cwd: target.cwd, query: expected, limit: 20 },
  });
});

it.each([
  { field: "environment", changed: { ...target, environmentId: EnvironmentId.make("other") } },
  { field: "project directory", changed: { ...target, cwd: "/other" } },
  { field: "query", changed: { ...target, query: "test" } },
  {
    field: "query suffix beyond the request limit",
    initial: { ...target, query: `${"src/".repeat(65)}first.ts` },
    changed: { ...target, query: `${"src/".repeat(65)}other.ts` },
  },
])("restarts the search deadline when the $field changes", ({ initial = target, changed }) => {
  using harness = setup();
  harness.render({ ...target, query: null });
  harness.render(initial);
  act(() => vi.advanceTimersByTime(100));
  harness.render(changed);

  act(() => vi.advanceTimersByTime(100));
  expect(mocks.searchEntries).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(99));
  expect(mocks.searchEntries).not.toHaveBeenCalled();

  act(() => vi.advanceTimersByTime(1));
  expect(mocks.searchEntries).toHaveBeenLastCalledWith({
    environmentId: changed.environmentId,
    input: { cwd: changed.cwd, query: changed.query.slice(0, 256), limit: 20 },
  });
});

it.each([
  { field: "environment", changed: { ...target, environmentId: EnvironmentId.make("other") } },
  { field: "project directory", changed: { ...target, cwd: "/other" } },
])("reports settled results as pending when the $field changes", ({ changed }) => {
  using harness = setup();
  harness.render(target);
  act(() => vi.advanceTimersByTime(200));
  expect(harness.result?.isPending).toBe(false);
  expect(harness.result?.entries).toHaveLength(1);

  harness.render(changed);
  expect(harness.result?.isPending).toBe(true);
  expect(harness.result?.entries).toEqual([]);
});

it("keeps the shown entries while a longer query is pending", () => {
  using harness = setup();
  harness.render(target);
  act(() => vi.advanceTimersByTime(200));
  expect(harness.result?.entries).toHaveLength(1);

  mocks.searchEntries.mockImplementation((): unknown => mocks.pendingSearchAtom);
  harness.render({ ...target, query: "srcx" });
  act(() => vi.advanceTimersByTime(200));
  expect(mocks.searchEntries).toHaveBeenLastCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ query: "srcx" }) }),
  );
  expect(harness.result?.isPending).toBe(true);
  expect(harness.result?.entries.map((entry) => entry.path)).toEqual(["src/only-in-original.ts"]);
});

it("keeps compiled branch results stable and resets pagination for a new target or refresh", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const pages = Atom.family((key: string) => {
    const [, cwd, cursor] = JSON.parse(key) as [string, string, number | null];
    return Atom.make(
      AsyncResult.success({
        refs: [
          { name: `${cwd}-${cursor ?? 0}`, current: false, isDefault: false, worktreePath: null },
        ],
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: cursor === null ? 100 : null,
        totalCount: 2,
      }),
    );
  });
  mocks.listRefs.mockImplementation(
    ({
      environmentId,
      input,
    }: {
      environmentId: EnvironmentId;
      input: { cwd: string; cursor?: number };
    }) => pages(JSON.stringify([environmentId, input.cwd, input.cursor ?? null])),
  );
  mocks.refresh.mockClear();
  const root = createRoot(document.createElement("div"));
  using _cleanup = {
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
  let current: ReturnType<typeof usePaginatedBranches>;
  function Probe({ target }: { target: VcsRefTarget }) {
    const result = usePaginatedBranches(target);
    useLayoutEffect(() => {
      current = result;
    });
    return null;
  }
  const render = (cwd: string | null, options: Partial<VcsRefTarget> = {}) =>
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe target={{ environmentId: target.environmentId, cwd, ...options }} />
        </RegistryContext.Provider>,
      ),
    );
  render("/repo");
  const first = current!;
  render("/repo");
  expect(current!.data).toBe(first.data);
  expect(current!.refs).toBe(first.refs);
  expect(current!.refresh).toBe(first.refresh);
  expect(current!.loadNext).toBe(first.loadNext);
  act(() =>
    registry.set(
      pages(JSON.stringify([target.environmentId, "/repo", null])),
      AsyncResult.success({
        ...first.data!,
        refs: [{ name: "/repo-0", current: true, isDefault: false, worktreePath: null }],
      }),
    ),
  );
  expect(current!.refs[0]?.current).toBe(true);
  act(() => current!.loadNext());
  expect(current!.refs.map((ref) => ref.name)).toEqual(["/repo-0", "/repo-100"]);
  act(() => current!.refresh());
  expect(current!.refs.map((ref) => ref.name)).toEqual(["/repo-0"]);
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(
    pages(JSON.stringify([target.environmentId, "/repo", null])),
  );
  act(() => current!.loadNext());
  render("/other");
  expect(current!.refs.map((ref) => ref.name)).toEqual(["/other-0"]);
  act(() => current!.loadNext());
  render("/other", { query: "feature" });
  expect(current!.refs).toHaveLength(1);
  act(() => current!.loadNext());
  render("/other", { environmentId: EnvironmentId.make("other-environment"), query: "feature" });
  expect(current!.refs).toHaveLength(1);
  render(null);
  expect(current!.data).toBeNull();
  expect(current!.refs).toEqual([]);
});

it("keeps the shown branches while a new search is pending, but not for another checkout", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const pages = Atom.family((key: string) => {
    const [, cwd, query] = JSON.parse(key) as [string, string, string | null];
    return Atom.make(
      query === null
        ? AsyncResult.success({
            refs: [{ name: `${cwd}-all`, current: false, isDefault: false, worktreePath: null }],
            isRepo: true,
            hasPrimaryRemote: true,
            nextCursor: null,
            totalCount: 1,
          })
        : AsyncResult.initial(true),
    ).pipe(Atom.keepAlive);
  });
  mocks.listRefs.mockImplementation(
    ({
      environmentId,
      input,
    }: {
      environmentId: EnvironmentId;
      input: { cwd: string; query?: string };
    }) => pages(JSON.stringify([environmentId, input.cwd, input.query ?? null])),
  );
  const root = createRoot(document.createElement("div"));
  using _cleanup = {
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
  let current: ReturnType<typeof usePaginatedBranches>;
  function Probe({ target }: { target: VcsRefTarget }) {
    const result = usePaginatedBranches(target);
    useLayoutEffect(() => {
      current = result;
    });
    return null;
  }
  const render = (cwd: string, query?: string) =>
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe target={{ environmentId: target.environmentId, cwd, query }} />
        </RegistryContext.Provider>,
      ),
    );
  render("/repo");
  expect(current!.refs.map((ref) => ref.name)).toEqual(["/repo-all"]);
  render("/repo", "fe");
  expect(current!.isPending).toBe(true);
  expect(current!.refs.map((ref) => ref.name)).toEqual(["/repo-all"]);
  render("/other", "fe");
  expect(current!.data).toBeNull();
});

it.each([
  ["cafe\u0301", 7],
  ["έλεγχοσ", 8],
])("matches project pull requests in the composer for query %s", (query, number) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  using _cleanup = {
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.useRealTimers();
    },
  };
  let latest: ReturnType<typeof useComposerPullRequestSearch> | null = null;
  function Probe({ query }: { readonly query: string }) {
    latest = useComposerPullRequestSearch({
      environmentId: target.environmentId,
      projectId: ProjectId.make("project-1"),
      repository: "owner/repo",
      query,
    });
    return null;
  }
  act(() => root.render(<Probe query={query} />));
  act(() => vi.advanceTimersByTime(180));
  expect(latest!.entries.map((entry) => entry.number)).toEqual([number]);
});

it("keeps ordering unlocked through the final environment response and resets after clearing", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const registry = AtomRegistry.make();
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const projectA = ProjectId.make("proj-a");
  const projectB = ProjectId.make("proj-b");
  const atomA = Atom.make(
    AsyncResult.success({
      matches: [
        {
          threadId: ThreadId.make("a-weak"),
          projectId: projectA,
          source: "assistant" as const,
          snippet: "redis",
          messageCreatedAt: "2026-10-01T00:00:00.000Z",
        },
      ],
    }),
  ).pipe(Atom.keepAlive);
  const atomB = Atom.make<AsyncResult.AsyncResult<OrchestrationSearchThreadsResult, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive);
  mocks.threadSearch.mockImplementation(({ environmentId }: { environmentId: EnvironmentId }) =>
    environmentId === envA ? atomA : atomB,
  );
  const root = createRoot(document.createElement("div"));
  using _cleanup = {
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      vi.useRealTimers();
    },
  };
  let latestSearch: ReturnType<typeof useThreadSearch> | null = null;
  let latestOrder: ShownOrder | null = null;
  function Probe({ query }: { readonly query: string }) {
    const search = useThreadSearch([envA, envB], query);
    const [shownOrder, setShownOrder] = useState<ShownOrder | null>(null);
    // Rank envB ahead of envA to verify the final response can take slot 0 before locking.
    const ranked = [...search.matches]
      .sort((left, right) => right.environmentId.localeCompare(left.environmentId))
      .map((match) => `${match.environmentId}:${match.threadId}`);
    const order = nextShownOrder(shownOrder, search.query, ranked, 1, {
      locked: search.isSettled,
    });
    if (order !== shownOrder) setShownOrder(order);
    useLayoutEffect(() => {
      latestSearch = search;
      latestOrder = order;
    });
    return null;
  }
  const render = (query: string) =>
    act(() =>
      root.render(
        <RegistryContext.Provider value={registry}>
          <Probe query={query} />
        </RegistryContext.Provider>,
      ),
    );

  // Mount empty, then type "redis": after the 180ms multi-env debounce, Env A answers while Env B is still loading.
  render("");
  render("redis");
  act(() => vi.advanceTimersByTime(180));
  expect(latestSearch!.isSettled).toBe(false);
  expect(latestOrder!.keys.slice(0, latestOrder!.shown)).toEqual(["env-a:a-weak"]);

  // Env B answers 80ms later (inside the 250ms settle window, flipping isLoading -> false):
  // final render stays unlocked so Env B takes slot 0.
  act(() => vi.advanceTimersByTime(80));
  act(() => {
    registry.set(
      atomB,
      AsyncResult.success({
        matches: [
          {
            threadId: ThreadId.make("b-strong"),
            projectId: projectB,
            source: "user",
            snippet: "redis",
            messageCreatedAt: "2026-10-02T00:00:00.000Z",
          },
        ],
      }),
    );
  });
  expect(latestOrder!.keys.slice(0, latestOrder!.shown)).toEqual(["env-b:b-strong"]);
  // One macrotask later, order locks.
  act(() => vi.advanceTimersByTime(0));
  expect(latestSearch!.isSettled).toBe(true);

  // Clearing and retyping the exact same query starts unlocked again and locks after the 250ms settle window.
  act(() => {
    registry.set(atomB, AsyncResult.initial(true));
  });
  render("");
  render("redis");
  act(() => vi.advanceTimersByTime(180));
  expect(latestSearch!.isSettled).toBe(false);
  act(() => vi.advanceTimersByTime(250));
  expect(latestSearch!.isSettled).toBe(true);
});
