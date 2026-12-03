import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListResult,
} from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

type ListOverride = (
  input: PullRequestListInput,
) => Partial<PullRequestListResult> | Promise<Partial<PullRequestListResult>>;
const mocks = vi.hoisted(() => ({ failPage: false, onList: null as ListOverride | null }));

vi.mock("../../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: {
      sessionGenerationAtom: Atom.family((_environmentId: string) => Atom.make(0)),
    },
  };
});

vi.mock("../../state/pull-requests", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  const Schema = await import("effect/Schema");
  class PullRequestListTestError extends Schema.TaggedError<PullRequestListTestError>()(
    "PullRequestListTestError",
    { message: Schema.String },
  ) {}
  const page = (nextCursors: PullRequestListResult["nextCursors"]): PullRequestListResult => ({
    entries: [],
    nextCursors,
    truncated: false,
    viewers: {},
    providers: [],
    errors: [],
  });
  const list = Atom.family((key: string) => {
    const target: { environmentId: string; input: PullRequestListInput } = JSON.parse(key);
    const response = page(target.input.cursors ? {} : { "github.com org/repo": "next" });
    return Atom.make(
      Effect.suspend(() => {
        if (target.environmentId === "offline")
          return Effect.fail(
            new PullRequestListTestError({ message: "Environment is not connected." }),
          );
        if (target.input.cursors && mocks.failPage)
          return Effect.fail(new PullRequestListTestError({ message: "Page failed." }));
        const answer = mocks.onList?.(target.input);
        const merge = (patch: Partial<PullRequestListResult>) => ({ ...page({}), ...patch });
        return answer instanceof Promise
          ? Effect.promise(() => answer.then(merge))
          : Effect.succeed(answer ? merge(answer) : response);
      }),
    );
  });
  const { EMPTY_PULL_REQUEST_STATS_CACHE, pullRequestListHead } = await import("./pullRequestList");
  const pages = Atom.family((_key: string) =>
    Atom.make<ReturnType<typeof pullRequestListHead> | null>(null),
  );
  return {
    pullRequestListPagesKey: (target: unknown) => JSON.stringify(target),
    pullRequestListPagesFamily: pages,
    pullRequestListStatsFamily: Atom.family(() => Atom.make(EMPTY_PULL_REQUEST_STATS_CACHE)),
    composerPullRequests: {
      list: (target: unknown) => list(JSON.stringify(target)),
      listStats: Atom.family(() => Atom.make(AsyncResult.success({ stats: [] }))),
      invalidate: {
        run: async () => AsyncResult.success({}),
      },
    },
  };
});

import { composerPullRequests } from "../../state/pull-requests";
import { usePullRequestList } from "./usePullRequestList";

const entry = (number: number, repository = "ok/repo"): PullRequestListEntry => ({
  number,
  provider: SourceControlProviderKind.make("github"),
  host: "github.com",
  repository,
  projectId: ProjectId.make("ok"),
  projectTitle: "ok",
  title: `PR #${number}`,
  url: `https://github.com/${repository}/pull/${number}`,
  author: null,
  headBranch: "main",
  baseBranch: "main",
  state: "open",
  isDraft: false,
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: `2026-10-${String(30 - number).padStart(2, "0")}T00:00:00Z`,
  observedAt: 1,
  viewerReviewRequested: false,
  labels: [],
});
const curA = { "github.com bad/repo": "cursor-a" };
const curB = { "github.com bad/repo": "cursor-b" };
const badErr = { projectId: ProjectId.make("bad"), projectTitle: "Bad", message: "bad failed." };
const sentCursors = (onList: ReturnType<typeof vi.fn<ListOverride>>) => [
  ...new Set(onList.mock.calls.map(([input]) => JSON.stringify(input.cursors))),
];

function setup(ids: readonly string[], onList: ListOverride | null = null) {
  mocks.failPage = false;
  mocks.onList = onList;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const targets = ids.map((id) => ({
    environmentId: EnvironmentId.make(id),
    input: { state: "open" as const },
  }));
  let latest: ReturnType<typeof usePullRequestList>;
  function Probe() {
    const result = usePullRequestList(targets);
    useLayoutEffect(() => {
      latest = result;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => {
    root.render(
      <RegistryContext.Provider value={registry}>
        <Probe />
      </RegistryContext.Provider>,
    );
  });
  return {
    refreshHead: () => registry.refresh(composerPullRequests.list(targets[0]!)),
    get latest() {
      return latest;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

it("keeps a refresh failure in the source errors and allows healthy pagination", async () => {
  using probe = setup(["healthy", "offline"]);
  await act(async () => probe.latest.onRefresh());
  expect(probe.latest.data.errors.map((error) => error.message)).toEqual([
    "Environment is not connected.",
  ]);
  expect(probe.latest.refreshing).toBe(false);
  expect(probe.latest.loadMoreError).toBeNull();

  await act(async () => probe.latest.loadMore());
  expect(probe.latest.continued).toBe(true);
  expect(probe.latest.hasMore).toBe(false);
  expect(probe.latest.loadMoreError).toBeNull();
});

it("keeps load-more failures retryable", async () => {
  using probe = setup(["healthy"]);
  await act(async () => probe.latest.onRefresh());
  mocks.failPage = true;
  await act(async () => probe.latest.loadMore());
  expect(probe.latest.loadMoreError).toBe("Page failed.");
  expect(probe.latest.hasMore).toBe(true);
  expect(probe.latest.continued).toBe(false);

  mocks.failPage = false;
  await act(async () => probe.latest.loadMore(true));
  expect(probe.latest.loadMoreError).toBeNull();
  expect(probe.latest.hasMore).toBe(false);
  expect(probe.latest.continued).toBe(true);
});

it("keeps healthy rows and advances cursors when another repository fails during load more", async () => {
  let retry = false;
  const onList = vi.fn<ListOverride>((input) =>
    !input.cursors
      ? { entries: [entry(1)], nextCursors: { "github.com ok/repo": "cursor-a", ...curB } }
      : retry
        ? { entries: [entry(3, "bad/repo")] }
        : { entries: [entry(2)], nextCursors: curB, errors: [badErr] },
  );
  using probe = setup(["healthy"], onList);
  await act(async () => probe.latest.onRefresh());
  await act(async () => probe.latest.loadMore());
  expect(probe.latest.entries.map((row) => row.number)).toEqual([1, 2]);
  expect(probe.latest.loadMoreError).toBe(badErr.message);
  onList.mockClear();
  retry = true;
  await act(async () => probe.latest.loadMore(true));
  expect(sentCursors(onList)).toEqual([JSON.stringify(curB)]);
  expect(probe.latest.entries.map((row) => row.number)).toEqual([1, 2, 3]);
  expect(probe.latest.loadMoreError).toBeNull();
});

it("ignores a zero-progress repository error even after an in-flight head refresh", async () => {
  let head: Partial<PullRequestListResult> = { entries: [entry(1)], nextCursors: curA };
  const pending = Promise.withResolvers<Partial<PullRequestListResult>>();
  const onList = vi.fn<ListOverride>((input) =>
    !input.cursors
      ? head
      : input.cursors["github.com bad/repo"] === "cursor-a"
        ? pending.promise
        : { entries: [entry(10, "bad/repo")] },
  );
  using probe = setup(["healthy"], onList);
  await act(async () => probe.latest.onRefresh());
  act(() => probe.latest.loadMore());
  head = { entries: [entry(9)], nextCursors: curB };
  await act(async () => probe.refreshHead());
  await act(async () => pending.resolve({ nextCursors: curA, errors: [badErr] }));
  expect(probe.latest.loadMoreError).toBe(badErr.message);
  expect(probe.latest.continued).toBe(false);
  expect(probe.latest.entries.map((row) => row.number)).toEqual([9]);
  onList.mockClear();
  await act(async () => probe.latest.loadMore(true));
  expect(sentCursors(onList)).toEqual([JSON.stringify(curB)]);
  expect(probe.latest.entries.map((row) => row.number)).toEqual([9, 10]);
});

it("asks for the same page again after a list without cursors fails to grow", async () => {
  let fail = true;
  const onList = vi.fn<ListOverride>((input) =>
    input.limit === undefined
      ? { entries: [entry(1)], truncated: true }
      : fail
        ? { truncated: false, errors: [badErr] }
        : { entries: [entry(1), entry(2)] },
  );
  using probe = setup(["healthy"], onList);
  await act(async () => probe.latest.onRefresh());
  await act(async () => probe.latest.loadMore());
  expect(probe.latest.loadMoreError).toBe(badErr.message);
  expect(probe.latest.hasMore).toBe(true);

  fail = false;
  await act(async () => probe.latest.loadMore(true));
  expect(new Set(onList.mock.calls.map(([input]) => input.limit))).toEqual(
    new Set([undefined, 60]),
  );
  expect(probe.latest.entries.map((row) => row.number)).toEqual([1, 2]);
  expect(probe.latest.loadMoreError).toBeNull();
  expect(probe.latest.hasMore).toBe(false);
});
