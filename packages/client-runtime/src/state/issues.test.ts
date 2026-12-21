import {
  EnvironmentId,
  IssueDetail as IssueDetailSchema,
  IssueTrackerKind,
  ProjectId,
  type IssueComment,
  type IssueCommentsPage,
  type IssueDetail,
  type IssueListEntry,
  type IssueListResult,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { makeAtomRuntime } from "../../testkit/story/Runner.ts";
import * as Story from "../../testkit/story/Story.ts";
import {
  createIssueCommentPager,
  createIssueEnvironmentAtoms,
  createMergedIssueListAtoms,
  issueDetailPersistence,
  issueListPersistence,
  mergeIssueListPage,
  type IssueListTarget,
} from "./issues.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { awaitAtomResult, queryPersistenceKey } from "./runtime.ts";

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

const encodeIssueDetail = Schema.encodeSync(IssueDetailSchema);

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
});

describe("saved issues", () => {
  const issue: IssueDetail = {
    ...entry({ key: "1" }),
    writable: true,
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: true,
      templates: true,
      linkedPullRequests: true,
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
    body: "Body",
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  };

  it.effect("cannot be continued or edited, because the tracker may have newer ones", () => {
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
      yield* issueDetailPersistence.save(environmentId, "issue", issue);
      expect(yield* issueListPersistence.load(environmentId, "list")).toEqual(
        Option.some({ ...list, errors: [], nextCursors: {}, savedCopy: true }),
      );
      expect(yield* issueDetailPersistence.load(environmentId, "issue")).toEqual(
        Option.some({ ...issue, savedCopy: true }),
      );
      // Their comments can be internal notes, and a read in the background saves as well.
      for (const tracker of ["jira", "gitlab"].map((kind) => IssueTrackerKind.make(kind))) {
        yield* issueDetailPersistence.save(environmentId, tracker, { ...issue, tracker });
        expect(yield* issueDetailPersistence.load(environmentId, tracker)).toEqual(Option.none());
      }
    }).pipe(
      Effect.provideService(EnvironmentQueryStore, {
        load: (_, key) => Effect.sync(() => Option.fromUndefinedOr(records.get(key))),
        save: (_, key, payload) => Effect.sync(() => void records.set(key, payload)),
      }),
    );
  });

  it.effect("are not written to until the tracker answers", () => {
    const { projectId, tracker, host: trackerHost, scope, key } = issue;
    const input = { projectId, tracker, host: trackerHost, scope, key };
    const host = Story.Host.define("saved-issue", {
      label: "Host",
      httpBaseUrl: "https://host.example.test",
      capabilities: { repositoryIdentity: true, issues: true },
    });
    const { environmentId } = host;
    const answered = Latch.makeUnsafe();
    let reactions = 0;
    return Story.make({ name: "saved-issue-writes", hosts: [host] })(
      Story.Host.configure(host, "hold the issue and count its reactions", (server) => {
        server.setRpcHandler(WS_METHODS.issuesDetail, ({ socket, request }) =>
          Effect.andThen(
            answered.await,
            Effect.sync(() => socket.sendExitSuccess(request.id, encodeIssueDetail(issue))),
          ),
        );
        server.setRpcHandler(WS_METHODS.issuesReact, ({ socket, request }) =>
          Effect.sync(() => {
            reactions += 1;
            socket.sendExitSuccess(request.id, null);
          }),
        );
      }),
      Story.Client.registerBearer(host),
      Story.Client.awaitConnected(host),
      Story.do("react to the saved copy and to the answer", (state) =>
        Effect.gen(function* () {
          const registry = state.atomRegistry;
          const issues = createIssueEnvironmentAtoms(yield* makeAtomRuntime(state));
          yield* issueDetailPersistence
            .save(
              environmentId,
              queryPersistenceKey("environment-data:issues:detail", input),
              issue,
            )
            .pipe(Effect.provide(state.runtimeContext()));
          const detail = issues.detail({ environmentId, input });
          const react = issues.react
            .run(registry, { environmentId, input: { ...input, content: "heart", reacted: true } })
            .pipe(Effect.isSuccess);

          yield* AtomRegistry.mount(registry, detail);
          yield* AtomRegistry.toStream(registry, detail).pipe(
            Stream.filter((result) => Option.isSome(AsyncResult.value(result))),
            Stream.runHead,
          );
          expect(yield* react).toBe(false);
          expect(reactions).toBe(0);

          answered.openUnsafe();
          yield* awaitAtomResult(registry, detail);
          expect(yield* react).toBe(true);
          expect(reactions).toBe(1);
        }),
      ),
    );
  });
});
