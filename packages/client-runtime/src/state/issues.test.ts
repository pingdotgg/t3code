import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueDetail,
  IssueOperationError,
  IssueTrackerKind,
  type IssueComment,
  type IssueCommentsPage,
  type IssueListEntry,
  type IssueListResult,
  type IssueRef,
} from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "@effect/vitest";
import * as Story from "../../testkit/story/Story.ts";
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

describe("withWholeTimeline", () => {
  it.effect("reads a long Jira history only for a timeline, and says when it cannot", () => {
    const environmentId = EnvironmentId.make("env-jira-timeline");
    const host = Story.Host.define(environmentId, {
      label: "Jira timeline",
      httpBaseUrl: "https://environment.example.test",
      capabilities: { repositoryIdentity: true, issues: true },
    });
    const encodeDetail = Schema.encodeSync(Schema.toCodecJson(IssueDetail));
    const encodeError = Schema.encodeSync(Schema.toCodecJson(IssueOperationError));
    const input: IssueRef = {
      projectId: ProjectId.make("project-1"),
      tracker: IssueTrackerKind.make("jira"),
      host: "atlassian.net",
      scope: "ENG",
      key: "ENG-7",
    };
    const event = (id: string) => ({
      id,
      kind: "labeled" as const,
      actor: null,
      createdAt: "2026-10-01T00:00:00.000Z",
      detail: id,
    });
    const answer = (events: ReadonlyArray<string>): IssueDetail => ({
      ...entry({ key: "ENG-7", tracker: input.tracker, scope: input.scope }),
      writable: true,
      capabilities: {
        create: true,
        edit: true,
        comment: true,
        labels: true,
        assignees: true,
        reactions: false,
        templates: false,
        linkedPullRequests: false,
        events: true,
        search: true,
      },
      viewerPermissions: {
        setState: true,
        comment: true,
        edit: true,
        labels: true,
        assignees: true,
      },
      states: [],
      viewer: null,
      body: "",
      comments: [],
      commentsCursor: null,
      events: events.map(event),
      linkedPullRequests: [],
    });
    const reads: Array<"brief" | "whole"> = [];
    let historyFails = true;

    return Story.make({ name: "jira-timeline", hosts: [host] })(
      Story.Host.configure(host, "serve an issue with a long history", (h) => {
        h.setRpcHandler(WS_METHODS.issuesDetail, ({ socket, request }) =>
          Effect.sync(() => {
            const brief = (request.payload as { readonly brief?: boolean }).brief === true;
            reads.push(brief ? "brief" : "whole");
            if (brief) {
              const detail = { ...answer(["new"]), eventsTruncated: true };
              socket.sendExitSuccess(request.id, encodeDetail(detail));
            } else if (historyFails) {
              const error = new IssueOperationError({ operation: "detail", detail: "Too many." });
              socket.sendExitFail(request.id, encodeError(error));
            } else {
              socket.sendExitSuccess(request.id, encodeDetail(answer(["new", "old"])));
            }
          }),
        );
      }),
      Story.Client.registerBearer(host, { bearerToken: "token" }),
      Story.Client.awaitConnected(host, { minGeneration: 1 }),
      Story.do("show a badge, then the timeline", ({ atomRegistry, runtimeLayer }) =>
        Effect.gen(function* () {
          const issues = createIssueEnvironmentAtoms(Atom.runtime(runtimeLayer()));
          const target = { environmentId, input };
          const detail = issues.detail(target);
          const timeline = issues.withWholeTimeline(target, detail);
          const settled = (atom: typeof detail) =>
            AtomRegistry.getResult(atomRegistry, atom, { suspendOnWaiting: true });
          const eventIds = () =>
            Option.getOrThrow(AsyncResult.value(atomRegistry.get(timeline))).events.map(
              ({ id }) => id,
            );

          const closeBadge = atomRegistry.mount(detail);
          yield* Effect.addFinalizer(() => Effect.sync(closeBadge));
          yield* settled(detail);
          expect(reads).toEqual(["brief"]);

          const closePage = atomRegistry.mount(timeline);
          yield* Effect.addFinalizer(() => Effect.sync(closePage));
          // What the badge read is on the page at once, marked as still loading.
          expect(eventIds()).toEqual(["new"]);
          expect(atomRegistry.get(timeline).waiting).toBe(true);
          expect(yield* Effect.flip(settled(timeline))).toMatchObject({ detail: "Too many." });
          expect(eventIds()).toEqual(["new"]);

          historyFails = false;
          atomRegistry.refresh(detail);
          yield* settled(detail);
          yield* settled(timeline);
          expect(eventIds()).toEqual(["new", "old"]);
          expect(reads).toEqual(["brief", "whole", "brief", "whole"]);
        }),
      ),
    );
  });
});
