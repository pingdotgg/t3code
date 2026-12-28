import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  type IssueComment,
  type IssueCommentsPage,
  type IssueListEntry,
  type IssueListResult,
} from "@t3tools/contracts/issue";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "@effect/vitest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  createIssueEnvironmentAtoms,
  createIssueCommentPager,
  createMergedIssueListAtoms,
  issueListPersistence,
  mergeIssueListPage,
  type IssueListTarget,
} from "./issues.ts";
import { PullRequestRefreshes } from "./pullRequestRefreshes.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";

function entry(overrides: Partial<IssueListEntry> & { key: string }): IssueListEntry {
  return {
    tracker: "github" as IssueTrackerKind,
    host: "github.com",
    scope: "acme/app",
    displayKey: `#${overrides.key}`,
    title: `Issue ${overrides.key}`,
    url: `https://github.com/acme/app/issues/${overrides.key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: "project-1" as ProjectId,
    projectTitle: "App",
    ...overrides,
  };
}

describe("mergeIssueListPage", () => {
  it("keeps rows from scopes the page did not continue and orders by update", () => {
    const held = [
      entry({ key: "1", updatedAt: "2026-10-03T00:00:00.000Z" }),
      entry({ key: "9", scope: "acme/other", updatedAt: "2026-10-02T00:00:00.000Z" }),
    ];
    const page = [entry({ key: "2", updatedAt: "2026-10-04T00:00:00.000Z" })];
    expect(mergeIssueListPage(held, page).map((row) => row.key)).toEqual(["2", "1", "9"]);
  });

  it("replaces a repeated row with the page's newer words", () => {
    const held = [entry({ key: "1", title: "Old title" })];
    const page = [
      entry({ key: "1", title: "New title", state: { category: "closed", name: "closed" } }),
    ];
    const merged = mergeIssueListPage(held, page);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.title).toBe("New title");
    expect(merged[0]?.state.category).toBe("closed");
  });
});

const comment = (id: string): IssueComment => ({
  id,
  author: null,
  body: id,
  createdAt: "2026-10-01T00:00:00.000Z",
  url: null,
});

describe("createIssueCommentPager", () => {
  it("drops older pages once a refresh lands, including one still loading, and pauses paging until it ends", async () => {
    // The refreshed detail hands back the same cursor, so only the refresh itself can tell pages apart.
    const detail = Atom.make(
      AsyncResult.success({ comments: [comment("newest")], commentsCursor: "first-page" }),
    );
    const pager = createIssueCommentPager(detail);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(pager.view);
    const ids = () => registry.get(pager.view).comments.map(({ id }) => id);
    const cursors: string[] = [];
    const page = AsyncResult.success<IssueCommentsPage>({
      comments: [comment("older"), comment("newest")],
      nextCursor: "second-page",
    });
    const read = async (cursor: string) => {
      cursors.push(cursor);
      return page;
    };
    try {
      await pager.loadOlder(registry, read);
      expect(ids()).toEqual(["older", "newest"]);

      const pending = Promise.withResolvers<typeof page>();
      const inFlight = pager.loadOlder(registry, () => pending.promise);
      const refreshed = Promise.withResolvers<void>();
      const refresh = pager.refresh(registry, async () => {
        await refreshed.promise;
        registry.set(
          detail,
          AsyncResult.success({ comments: [comment("newest")], commentsCursor: "first-page" }),
        );
      });
      pending.resolve(page);
      await inFlight;

      await pager.loadOlder(registry, read);
      expect(registry.get(pager.view).canLoadOlder).toBe(false);
      refreshed.resolve();
      await refresh;
      expect(ids()).toEqual(["newest"]);
      await pager.loadOlder(registry, read);
      expect(cursors).toEqual(["first-page", "first-page"]);
      expect(ids()).toEqual(["older", "newest"]);
    } finally {
      unmount();
      registry.dispose();
    }
  });
});

describe("createMergedIssueListAtoms", () => {
  const answer: IssueListResult = {
    viewers: {},
    trackers: [],
    entries: [],
    errors: [],
    nextCursors: {},
  };

  it("refreshes the open listings of the environment written to", () => {
    const reads = new Map<string, number>();
    const lists = new Map<string, Atom.Atom<AsyncResult.AsyncResult<IssueListResult>>>();
    const list = (target: IssueListTarget) => {
      const key = `${target.environmentId}:${target.input.query}`;
      const existing = lists.get(key);
      if (existing !== undefined) return existing;
      const atom = Atom.make(() => {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        return AsyncResult.success(answer);
      });
      lists.set(key, atom);
      return atom;
    };
    const listings = createMergedIssueListAtoms({
      list,
      refreshList: (registry, target) => registry.refresh(list(target)),
    });
    const registry = AtomRegistry.make();
    const written = EnvironmentId.make("written");
    const other = EnvironmentId.make("other");
    try {
      const listing = listings.atom([
        { environmentId: written, input: { state: "open", query: "bug" } },
        { environmentId: other, input: { state: "open", query: "bug" } },
      ]);
      registry.mount(listing);

      listings.refreshEnvironment(registry, written);
      registry.get(listing);
      expect(Object.fromEntries(reads)).toEqual({ "written:bug": 2, "other:bug": 1 });
    } finally {
      registry.dispose();
    }
  });

  it("does not count a retry after a failure as a first load, unless another list is on its first", () => {
    const initial = (): AsyncResult.AsyncResult<IssueListResult, string> =>
      AsyncResult.initial(true);
    const results = { retried: Atom.make(initial()), other: Atom.make(initial()) };
    const listings = createMergedIssueListAtoms({
      list: (target) => (target.environmentId === "retried" ? results.retried : results.other),
      refreshList: () => {},
    });
    const registry = AtomRegistry.make();
    try {
      const listing = listings.atom(
        ["retried", "other"].map((id) => ({
          environmentId: EnvironmentId.make(id),
          input: { state: "open" },
        })),
      );
      registry.mount(listing);
      const retrying = AsyncResult.failure<IssueListResult, string>(Cause.fail("offline"), {
        waiting: true,
      });
      registry.set(results.retried, retrying);
      expect(registry.get(listing)).toMatchObject({ isPending: true, awaitingFirstAnswer: true });

      registry.set(results.other, retrying);
      expect(registry.get(listing)).toMatchObject({ isPending: true, awaitingFirstAnswer: false });
    } finally {
      registry.dispose();
    }
  });
});

describe("issueListPersistence", () => {
  it.effect("keeps the rows, marked as saved, but no cursor to continue from", () => {
    const records = new Map<string, string>();
    const environmentId = EnvironmentId.make("one");
    const list: IssueListResult = {
      viewers: {},
      trackers: [],
      entries: [entry({ key: "1" })],
      errors: [{ projectId: ProjectId.make("p"), projectTitle: "App", message: "Rate limited" }],
      nextCursors: { "github.com acme/app": "cursor" },
    };
    return Effect.gen(function* () {
      yield* issueListPersistence.save(environmentId, "list", list);
      expect(yield* issueListPersistence.load(environmentId, "list")).toEqual(
        Option.some({ ...list, errors: [], nextCursors: {}, saved: true }),
      );
    }).pipe(
      Effect.provideService(EnvironmentQueryStore, {
        load: (_, key) => Effect.sync(() => Option.fromUndefinedOr(records.get(key))),
        save: (_, key, payload) => Effect.sync(() => void records.set(key, payload)),
      }),
    );
  });
});

describe("createIssueEnvironmentAtoms", () => {
  it.effect("reads CabriCode issues again, and only those, when their cloud signals a change", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-1");
      const revisions = yield* Queue.unbounded<number>();
      const subscribed = yield* Deferred.make<void>();
      const reads = yield* Queue.unbounded<string>();
      const read = (method: string, input: { tracker?: string; refresh?: boolean }) =>
        Queue.offer(
          reads,
          [method, input.tracker, input.refresh && "refresh"].filter(Boolean).join(" "),
        );
      const client = {
        [WS_METHODS.issuesSubscribeRefreshes]: () =>
          Stream.fromEffect(Queue.take(revisions)).pipe(
            Stream.concat(
              Stream.unwrap(
                Effect.as(Deferred.succeed(subscribed, undefined), Stream.fromQueue(revisions)),
              ),
            ),
          ),
        [WS_METHODS.issuesDetail]: (input: { tracker: string; refresh?: boolean }) =>
          Effect.as(read("detail", input), entry({ key: "1" })),
        [WS_METHODS.issuesList]: (input: { projectId: string; refresh?: boolean }) =>
          Effect.as(read(`list ${input.projectId}`, { ...input, tracker: "" }), {
            trackers: [{ tracker: input.projectId }],
          }),
        [WS_METHODS.issuesTemplates]: (input: { tracker: string }) =>
          Effect.as(read("templates", input), { templates: [], blankIssuesEnabled: true }),
        [WS_METHODS.issuesCandidates]: (input: { tracker: string }) =>
          Effect.as(read("candidates", input), { labels: [], assignees: [], truncated: false }),
      };
      const supervisor = EnvironmentSupervisor.of({
        target: { environmentId },
        state: yield* SubscriptionRef.make({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
        session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
      } as unknown as EnvironmentSupervisor["Service"]);
      const connections = EnvironmentRegistry.of({
        run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
          Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown>) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
        stateChanges: () => SubscriptionRef.changes(supervisor.state),
      } as unknown as EnvironmentRegistry["Service"]);
      const issues = createIssueEnvironmentAtoms(
        Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry, connections),
            Layer.succeed(PullRequestRefreshes, {} as PullRequestRefreshes["Service"]),
          ),
        ),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      for (const name of ["cabricode", "github"]) {
        const projectId = ProjectId.make(name);
        const tracker = IssueTrackerKind.make(name);
        registry.mount(
          issues.detail({ environmentId, input: { projectId, tracker, scope: "WEB", key: "1" } }),
        );
        registry.mount(issues.list({ environmentId, input: { projectId, state: "open" } }));
        const scope = { projectId, tracker, scope: "WEB" };
        registry.mount(issues.templates({ environmentId, input: scope }));
        registry.mount(issues.candidates({ environmentId, input: scope }));
      }
      const next = (count: number) =>
        Effect.map(Queue.takeN(reads, count), (taken) => taken.toSorted());
      expect(yield* next(8)).toEqual([
        "candidates cabricode",
        "candidates github",
        "detail cabricode",
        "detail github",
        "list cabricode",
        "list github",
        "templates cabricode",
        "templates github",
      ]);
      const reread = [
        "candidates cabricode",
        "detail cabricode refresh",
        "list cabricode",
        "templates cabricode",
      ];

      // The revision found on subscribing is what was just read.
      yield* Queue.offer(revisions, 5);
      yield* Deferred.await(subscribed);
      expect(yield* Queue.size(reads)).toBe(0);
      yield* Queue.offer(revisions, 6);
      expect(yield* next(4)).toEqual(reread);
      yield* Queue.offer(revisions, 7);
      expect(yield* next(4)).toEqual(reread);
      expect(yield* Queue.size(reads)).toBe(0);
    }),
  );
});
