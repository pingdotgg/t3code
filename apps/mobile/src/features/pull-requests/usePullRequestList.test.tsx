import { RegistryContext } from "@effect/atom-react";
import { filterPullRequestList } from "@t3tools/client-runtime/pull-request-list";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestListEntry,
  PullRequestListInput,
  PullRequestListResult,
} from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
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

import {
  composerPullRequests,
  pullRequestListPagesFamily,
  pullRequestListPagesKey,
} from "../../state/pull-requests";
import { DEFAULT_PR_LIST_CONTROLS, pullRequestListHead } from "./pullRequestList";
import { usePullRequestList } from "./usePullRequestList";

function setup(ids: readonly string[], onList: ListOverride | null = null, query?: string) {
  mocks.failPage = false;
  mocks.onList = onList;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const registry = AtomRegistry.make();
  const targets = ids.map((id) => ({
    environmentId: EnvironmentId.make(id),
    input: { state: "open" as const, ...(query === undefined ? {} : { query }) },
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
    registry,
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

it("keeps a loaded pull request that a partial word matches when the host answers without it", async () => {
  const entry = (number: number, title: string): PullRequestListEntry => ({
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: ProjectId.make("project"),
    projectTitle: "code",
    repository: "t3/code",
    number,
    title,
    url: `https://github.com/t3/code/pull/${number}`,
    author: null,
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
  });
  using probe = setup(["healthy"], () => ({ entries: [] }), "compos");
  const loaded = {
    viewers: {},
    providers: [],
    errors: [],
    truncated: false,
    nextCursors: {},
    entries: [entry(1, "Composer keeps its draft"), entry(2, "Sidebar scrolls")],
  };
  await act(async () =>
    probe.registry.set(
      pullRequestListPagesFamily(
        pullRequestListPagesKey({
          environmentId: EnvironmentId.make("healthy"),
          input: { state: "open" },
        }),
      ),
      pullRequestListHead(null, loaded),
    ),
  );
  const listed = () =>
    filterPullRequestList(
      probe.latest.entries,
      DEFAULT_PR_LIST_CONTROLS,
      probe.latest.data.viewers,
      "compos",
      probe.latest.data.localSearchHosts,
    ).map((row) => row.number);
  expect(listed()).toEqual([1]);

  await act(async () => probe.latest.updateEntry(probe.latest.entries[0]!, { state: "closed" }));
  expect(listed()).toEqual([]);
});
