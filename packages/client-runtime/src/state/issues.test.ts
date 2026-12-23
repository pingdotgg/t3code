import {
  EnvironmentId,
  IssueTrackerKind,
  IssueDetail,
  IssueSummariesInput,
  IssueSummary,
  WS_METHODS,
  ProjectId,
  type IssueComment,
  type IssueCommentsPage,
  type IssueListEntry,
  type IssueListResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Story from "../../testkit/story/Story.ts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import {
  createIssueCommentPager,
  createIssueEnvironmentAtoms,
  createMergedIssueListAtoms,
  issueListPersistence,
  mergeIssueListPage,
  type IssueListTarget,
} from "./issues.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";

const decodeSummaries = Schema.decodeUnknownSync(IssueSummariesInput);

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

describe("linked issue summaries", () => {
  it.effect("batches Linear badges and keeps badges, rows and an open panel on one state", () => {
    const linear = IssueTrackerKind.make("linear");
    const capabilities = { repositoryIdentity: true, issues: true, linearIssueSummaries: true };
    const host = Story.Host.define("linear", {
      label: "Linear",
      httpBaseUrl: "https://linear.example.test",
      capabilities,
    });
    const legacy = Story.Host.define("legacy", {
      label: "Older server",
      httpBaseUrl: "https://legacy.example.test",
      capabilities: { repositoryIdentity: true, issues: true },
    });
    const hosts = [host, legacy];
    const reads: number[] = [];
    let state: IssueListEntry["state"] = { category: "open", name: "Todo" };
    const details: unknown[] = [];
    let commentCount = 7;
    let updatedAt = "2026-10-01T00:00:00.000Z";
    const linkedRow = (key: string) =>
      entry({ key, tracker: linear, scope: "ENG", commentCount, state, updatedAt });
    const permissions = { edit: true, comment: true, labels: true, assignees: true };
    return Story.make({ name: "linked-linear-badges", hosts })(
      Story.Server.replyRpc(host, WS_METHODS.issuesSetState, Schema.Null, () => {
        state = { category: "closed", name: "Done" };
        return null;
      }),
      ...hosts.map((server) =>
        Story.Server.replyRpc(server, WS_METHODS.issuesDetail, IssueDetail, ({ input }) => {
          details.push(input);
          return {
            ...linkedRow("ENG-1"),
            writable: true,
            body: "",
            states: [],
            viewer: null,
            comments: [],
            commentsCursor: null,
            events: [],
            linkedPullRequests: [],
            viewerPermissions: { ...permissions, setState: true },
            capabilities: {
              ...permissions,
              create: true,
              reactions: true,
              templates: true,
              linkedPullRequests: true,
              events: true,
              search: true,
            },
          };
        }),
      ),
      Story.Server.replyRpc(
        host,
        WS_METHODS.issuesSummaries,
        Schema.Array(IssueSummary),
        ({ input }) => {
          const { keys } = decodeSummaries(input);
          reads.push(keys.length);
          // ENG-5 moved to another team, so only a read of its own finds it.
          return keys
            .filter((key) => key !== "ENG-5" || keys.length === 1)
            .map((key) => linkedRow(key));
        },
      ),
      ...hosts.flatMap((server) => [
        Story.Client.registerBearer(server),
        Story.Client.awaitConnected(server),
      ]),
      Story.do("read badges, expanded rows and an older server", (story) =>
        Effect.gen(function* () {
          const issues = createIssueEnvironmentAtoms(Atom.runtime(story.runtimeLayer()));
          const registry = story.atomRegistry;
          const read = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
            AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
          const ref = (key: string) => ({
            projectId: ProjectId.make("p"),
            tracker: linear,
            scope: "ENG",
            key,
          });
          const badges = Array.from({ length: 157 }, (_, i) =>
            issues.linked(host.environmentId, ref(`ENG-${i + 1}`), capabilities, "sidebar"),
          );
          for (const badge of badges) yield* AtomRegistry.mount(registry, badge);
          for (const badge of badges) expect((yield* read(badge))?.state.category).toBe("open");
          expect(reads.sort((a, b) => a - b)).toEqual([1, 29, 64, 64]);

          const badge = badges[0]!;
          const row = issues.linked(
            host.environmentId,
            ref("ENG-1"),
            capabilities,
            "sidebar-tooltip",
          );
          yield* AtomRegistry.mount(registry, row);
          expect((yield* read(row))?.commentCount).toBe(7);
          expect(reads).toHaveLength(4);
          expect(details).toEqual([]);

          // The issue moves on in Linear, and only the row reads again.
          state = { category: "open", name: "In Review" };
          registry.refresh(row);
          for (const atom of [row, badge])
            expect((yield* read(atom))?.state.name).toBe("In Review");
          expect(reads).toHaveLength(5);

          // An open panel follows what a row or badge finds out, comments included.
          const panel = issues.detail({
            environmentId: host.environmentId,
            input: ref("ENG-1"),
          });
          yield* AtomRegistry.mount(registry, panel);
          expect((yield* read(panel))?.state.name).toBe("In Review");
          state = { category: "closed", name: "Canceled" };
          updatedAt = "2026-10-02T00:00:00.000Z";
          registry.refresh(row);
          yield* read(row);
          expect((yield* read(panel))?.state.name).toBe("Canceled");
          commentCount = 8;
          registry.refresh(row);
          yield* read(row);
          expect((yield* read(panel))?.commentCount).toBe(8);
          expect(details).toMatchObject([{}, { refresh: true }, { refresh: true }]);
          expect(reads).toHaveLength(7);

          yield* issues.setState.run(registry, {
            environmentId: host.environmentId,
            input: { ...ref("ENG-1"), state: "Done" },
          });
          for (const atom of [badge, row]) expect((yield* read(atom))?.state.name).toBe("Done");

          // A badge can outlive a reconnect to a server without Linear summaries.
          const stale = issues.linked(legacy.environmentId, ref("ENG-1"), capabilities);
          expect((yield* read(stale))?.state.name).toBe("Done");
        }),
      ),
      Story.Server.expectRpc(legacy, { [WS_METHODS.issuesDetail]: 1 }),
    );
  });
});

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
