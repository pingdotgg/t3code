import {
  EnvironmentId,
  IssueDetail,
  IssueOperationError,
  IssueSummariesInput,
  IssueSummary,
  IssueTrackerKind,
  ProjectId,
  WS_METHODS,
  type IssueComment,
  type IssueCommentsPage,
  type IssueListEntry,
  type IssueListResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Story from "../../testkit/story/Story.ts";
import { awaitAtomSettled, awaitAtomSuccess } from "../../testkit/story/Runner.ts";
import {
  createIssueCommentPager,
  createIssueEnvironmentAtoms,
  createMergedIssueListAtoms,
  issueListPersistence,
  mergeIssueListPage,
  type IssueListTarget,
} from "./issues.ts";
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

describe("linked Linear issues", () => {
  it.effect("reads badges and rows in batches, and keeps an open panel current", () => {
    const linear = IssueTrackerKind.make("linear");
    const capabilities = {
      repositoryIdentity: true,
      issues: true,
      linearIssueSummaries: true,
      gitLabIssueSummaries: true,
    };
    const host = Story.Host.define("linear", {
      label: "Linear",
      httpBaseUrl: "https://linear.example.test",
      capabilities,
    });
    const decodeSummaries = Schema.decodeUnknownSync(IssueSummariesInput);
    const decodeKey = Schema.decodeUnknownSync(Schema.Struct({ key: Schema.String }));
    const encodeSummaries = Schema.encodeSync(Schema.Array(IssueSummary));
    const encodeError = Schema.encodeSync(IssueOperationError);
    const reads: Array<string | number> = [];
    const details: unknown[] = [];
    let newestComment = "comment-50";
    let updatedAt = "2026-10-01T00:00:00.000Z";
    let refusing = "gitlab";
    const row = (key: string, commentCount = 50) =>
      entry({ key, tracker: linear, host: "linear.app", scope: "ENG", commentCount, updatedAt });
    // These moved to another team: only a read of the saved identifier alone finds them.
    const moved = ["ENG-5", "ENG-6", "ENG-7", "ENG-8"];
    const permissions = { edit: true, comment: true, labels: true, assignees: true };
    let now = 0;
    return Story.make({ name: "linked-linear-issues", hosts: [host] })(
      Story.Server.replyRpc(host, WS_METHODS.issuesDetail, IssueDetail, ({ input }) => {
        const { key } = decodeKey(input);
        details.push(input);
        return {
          ...row(key),
          writable: true,
          body: "",
          states: [],
          viewer: null,
          comments: [
            { id: newestComment, author: null, body: "", createdAt: row(key).createdAt, url: "" },
          ],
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
      Story.do("stub issues.summaries", (state) =>
        Effect.sync(() =>
          state.host(host).setRpcHandler(WS_METHODS.issuesSummaries, ({ socket, request }) =>
            Effect.sync(() => {
              const { tracker, keys, comments } = decodeSummaries(request.payload);
              const name = keys.length === 1 ? keys[0]! : keys.length;
              reads.push(tracker === linear ? (comments ? `${name} counted` : name) : tracker);
              if (tracker === refusing || keys[0] === refusing) {
                socket.sendExitFail(
                  request.id,
                  encodeError(
                    new IssueOperationError({
                      operation: "summaries",
                      detail: "The rate limit was reached.",
                      reason: "rate-limited",
                    }),
                  ),
                );
                return;
              }
              socket.sendExitSuccess(
                request.id,
                encodeSummaries(
                  keys
                    .filter((key) => keys.length === 1 || !moved.includes(key))
                    .map((key) => row(key, comments ? 50 : 0)),
                ),
              );
            }),
          ),
        ),
      ),
      Story.Client.registerBearer(host),
      Story.Client.awaitConnected(host),
      Story.do("mount badges, a row and a panel", (story) =>
        Effect.gen(function* () {
          using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
          const issues = createIssueEnvironmentAtoms(Atom.runtime(story.runtimeLayer()));
          const registry = story.atomRegistry;
          const read = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
            AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
          const link = (key: string) => ({
            projectId: ProjectId.make("p"),
            tracker: linear,
            host: "linear.app",
            scope: "ENG",
            key,
          });
          const badge = (input: ReturnType<typeof link>) =>
            issues.summary({ environmentId: host.environmentId, input }, "sidebar");
          const badges = Array.from({ length: 70 }, (_, index) => badge(link(`ENG-${index + 1}`)));
          const gitlab = badge({
            ...link("7"),
            tracker: IssueTrackerKind.make("gitlab"),
            host: "gitlab.com",
          });
          for (const atom of [gitlab, ...badges]) yield* AtomRegistry.mount(registry, atom);
          // Badges ask for no comments. Moved links are then looked up alone, one at a time,
          // whatever another tracker refused in the same collection.
          for (const atom of badges) expect((yield* read(atom))?.state.category).toBe("open");
          expect(reads.slice(0, 3).toSorted()).toEqual([6, 64, "gitlab"]);
          expect(reads.slice(3)).toEqual(["ENG-5", "ENG-6", "ENG-7", "ENG-8"]);
          expect(details).toEqual([]);

          // Linear's refusal ends its own lookups, and the links keep what they showed.
          reads.length = 0;
          refusing = "ENG-6";
          for (const atom of badges.slice(3, 8)) registry.refresh(atom);
          expect((yield* read(badges[3]!))?.state.category).toBe("open");
          for (const atom of badges.slice(5, 8)) {
            const refused = yield* awaitAtomSettled(registry, atom);
            expect(AsyncResult.isFailure(refused)).toBe(true);
            expect(Option.getOrNull(AsyncResult.value(refused))?.state.category).toBe("open");
          }
          expect(reads).toEqual([5, "ENG-5", "ENG-6"]);

          // A row counts comments, which the badge of the same issue then shares.
          reads.length = 0;
          const linkedRow = issues.linked(
            host.environmentId,
            link("ENG-1"),
            capabilities,
            "thread-details",
          );
          yield* AtomRegistry.mount(registry, linkedRow);
          yield* awaitAtomSuccess(registry, linkedRow, (issue) => issue?.commentCount === 50);
          expect((yield* read(badges[0]!))?.commentCount).toBe(50);
          expect(reads).toEqual(["ENG-1 counted"]);

          // A new comment changes nothing a summary carries, and the panel still gets it.
          const panel = issues.detail({
            environmentId: host.environmentId,
            input: link("ENG-1"),
          });
          yield* AtomRegistry.mount(registry, panel);
          expect((yield* read(panel))?.comments[0]?.id).toBe("comment-50");
          newestComment = "comment-51";
          registry.refresh(linkedRow);
          yield* read(linkedRow);
          expect((yield* read(panel))?.comments[0]?.id).toBe("comment-50");
          now = 30_000;
          registry.refresh(linkedRow);
          yield* read(linkedRow);
          expect((yield* read(panel))?.comments[0]?.id).toBe("comment-51");

          // A row that reads a change tells a panel that is not stale yet.
          updatedAt = "2026-10-02T00:00:00.000Z";
          newestComment = "comment-52";
          registry.refresh(linkedRow);
          yield* read(linkedRow);
          expect((yield* read(panel))?.comments[0]?.id).toBe("comment-52");
          expect(details).toEqual([
            link("ENG-1"),
            link("ENG-1"),
            { ...link("ENG-1"), refresh: true },
          ]);
        }),
      ),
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
