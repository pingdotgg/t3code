import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
  environmentId: string,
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
        const answer = mocks.onList?.(target.input, target.environmentId);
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
    refreshHead: (index = 0) => registry.refresh(composerPullRequests.list(targets[index]!)),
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

const row = (number: number, repository = "org/repo"): PullRequestListEntry => ({
  number,
  provider: SourceControlProviderKind.make("github"),
  host: "github.com",
  repository,
  projectId: "project" as PullRequestListEntry["projectId"],
  projectTitle: "Project",
  title: `Change ${number}`,
  url: `https://github.com/${repository}/pull/${number}`,
  author: null,
  headBranch: `branch-${number}`,
  baseBranch: "main",
  state: "open",
  isDraft: false,
  mergeability: "unknown",
  additions: 1,
  deletions: 1,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: `2026-10-0${number}T00:00:00Z`,
  viewerReviewRequested: false,
  labels: [],
});

it("reloads the later pages of every environment whose head refreshed, however they arrive", async () => {
  // #2 of environment "b" merges on the host after both lists loaded two pages.
  let merged = false;
  let answerReload = () => {};
  const reloadOfA = new Promise<void>((resolve) => {
    answerReload = resolve;
  });
  using probe = setup(["a", "b"], (input, environmentId) => {
    if (input.cursors) return { entries: [row(2), row(1)] };
    if (input.limit === undefined)
      return { entries: [row(4), row(3)], nextCursors: { repo: "next" }, truncated: true };
    const entries = [row(4), row(3), ...(merged && environmentId === "b" ? [] : [row(2)]), row(1)];
    return environmentId === "a" ? reloadOfA.then(() => ({ entries })) : { entries };
  });
  await act(async () => probe.latest.onRefresh());
  await act(async () => probe.latest.loadMore());
  expect(probe.latest.entries).toHaveLength(8);

  merged = true;
  await act(async () => probe.refreshHead(0));
  // "b" answers its new head while the re-read of "a" is still on its way.
  await act(async () => probe.refreshHead(1));
  expect(probe.latest.entries).toHaveLength(8);
  await act(async () => answerReload());
  expect(
    probe.latest.entries.map((entry) => `${entry.environmentId}#${entry.number}`).toSorted(),
  ).toEqual(["a#1", "a#2", "a#3", "a#4", "b#1", "b#3", "b#4"]);
});

it("continues only the repository a re-read left short, and keeps the other's cursor", async () => {
  const keys = { a: "github.com org/a", b: "github.com org/b" };
  let merged = false;
  const continued: Array<PullRequestListInput["cursors"]> = [];
  using probe = setup(["env"], (input) => {
    if (input.limit === undefined && !input.cursors)
      return {
        entries: [row(4, "org/a"), row(3, "org/b")],
        nextCursors: { [keys.a]: "a1", [keys.b]: "b1" },
        truncated: true,
      };
    if (!merged) return { entries: [row(2, "org/a"), row(1, "org/b")] };
    if (!input.cursors)
      return {
        entries: [row(4, "org/a"), row(3, "org/b"), row(1, "org/b")],
        nextCursors: { [keys.a]: "a2", [keys.b]: "b2" },
        truncated: true,
      };
    continued.push(input.cursors);
    // Answered later, as a host does: a read that answers at once is read again on refresh.
    return Promise.resolve({ entries: [] });
  });
  await act(async () => probe.latest.onRefresh());
  await act(async () => probe.latest.loadMore());
  expect(probe.latest.entries).toHaveLength(4);

  // #2 merged on the host; one search reads both repositories and says both go on.
  merged = true;
  await act(async () => probe.refreshHead());
  expect(continued).toEqual([{ [keys.a]: "a2" }]);
  expect(probe.latest.entries.map((entry) => entry.number).toSorted()).toEqual([1, 3, 4]);
  expect(probe.latest.hasMore).toBe(true);
});
