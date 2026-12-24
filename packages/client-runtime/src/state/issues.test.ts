import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerKind,
  type IssueComment,
  type IssueCommentsPage,
  type IssueListEntry,
  type IssueListResult,
  type ThreadIssueLink,
} from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "@effect/vitest";
import {
  createIssueCommentPager,
  createIssueEnvironmentAtoms,
  createMergedIssueListAtoms,
  issueListPersistence,
  mergeIssueListPage,
  type IssueListTarget,
} from "./issues.ts";
import * as Story from "../../testkit/story/Story.ts";
import { makeAtomRuntime } from "../../testkit/story/Runner.ts";
import { selectEnvironmentQueryData } from "./runtime.ts";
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

describe("linked GitHub issues", () => {
  it.live("a badge's newer answer updates an open panel, and only an open one", () => {
    const host = Story.Host.define("env", {
      label: "Env",
      httpBaseUrl: "https://env.example.test",
      capabilities: { repositoryIdentity: true, issues: true, gitHubIssueSummaries: true },
    });
    const requests: Array<string> = [];
    let issue = entry({ key: "7" });
    let github: "up" | "down" | "missing" = "up";
    const down = {
      _tag: "IssueOperationError",
      operation: "detail",
      detail: "GitHub API rate limit exceeded.",
    };
    const detailOf = () => ({
      ...issue,
      body: "",
      states: [],
      comments: [],
      commentsCursor: null,
      events: [],
      linkedPullRequests: [],
      reactions: [],
      viewer: null,
      viewerPermissions: {
        setState: true,
        comment: true,
        edit: true,
        labels: true,
        assignees: true,
      },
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
    });
    return Story.make({ name: "linked-github-issue", hosts: [host] })(
      Story.Host.configure(host, "serve one GitHub issue", (h) => {
        h.setRpcHandler(WS_METHODS.issuesSummaries, ({ socket, request }) =>
          Effect.sync(() => {
            requests.push("summary");
            if (github === "down") socket.sendExitFail(request.id, down);
            else socket.sendExitSuccess(request.id, github === "missing" ? [] : [issue]);
          }),
        );
        h.setRpcHandler(WS_METHODS.issuesDetail, ({ socket, request }) =>
          Effect.sync(() => {
            const { refresh } = request.payload as { readonly refresh?: boolean };
            requests.push(refresh ? "fresh detail" : "detail");
            if (github === "down") socket.sendExitFail(request.id, down);
            else socket.sendExitSuccess(request.id, detailOf());
          }),
        );
      }),
      Story.Client.registerBearer(host),
      Story.Client.awaitConnected(host),
      Story.do("close the issue on GitHub under a badge, a row and a panel", (state) =>
        Effect.gen(function* () {
          const issues = createIssueEnvironmentAtoms(yield* makeAtomRuntime(state));
          const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
            Effect.sync(() => value.dispose()),
          );
          const { environmentId } = host;
          const input = {
            projectId: issue.projectId,
            tracker: issue.tracker,
            host: issue.host,
            scope: issue.scope,
            key: issue.key,
          };
          const answered = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
            AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
          const edit = (updatedAt: string, category: "open" | "closed") => {
            issue = { ...issue, updatedAt, state: { category, name: category } };
          };
          const badge = issues.summary({ environmentId, input }, "sidebar");
          const panel = issues.detail({ environmentId, input });
          registry.mount(badge);
          yield* answered(badge);

          // The row starts on the badge's answer and reads the detail alone.
          const link = { ...issue, source: "manual", linkedAt: issue.createdAt } as ThreadIssueLink;
          const row = issues.linked(environmentId, link, "summary", "sidebar-tooltip");
          const closeRow = registry.mount(row);
          expect(registry.get(row)).toMatchObject({ _tag: "Success", value: { key: "7" } });
          const closePanel = registry.mount(panel);
          yield* answered(panel);
          expect(requests).toEqual(["summary", "detail"]);
          closeRow();

          edit("2026-10-02T00:00:00.000Z", "closed");
          registry.refresh(badge);
          yield* answered(badge);
          expect(yield* answered(panel)).toMatchObject({ state: { category: "closed" } });
          expect(requests).toEqual(["summary", "detail", "summary", "fresh detail"]);

          closePanel();
          for (const day of ["03", "04"]) {
            edit(`2026-10-${day}T00:00:00.000Z`, "open");
            registry.refresh(badge);
            yield* answered(badge);
          }
          expect(requests.slice(4)).toEqual(["summary", "summary"]);
          registry.mount(panel);
          expect(yield* answered(panel)).toMatchObject({ state: { category: "open" } });
          expect(requests.slice(6)).toEqual(["fresh detail"]);

          // A panel whose first read failed recovers with the badge.
          github = "down";
          issue = entry({ key: "8" });
          const other = { environmentId, input: { ...input, key: "8" } };
          const failedPanel = issues.detail(other);
          const failedBadge = issues.summary(other, "sidebar");
          registry.mount(failedPanel);
          registry.mount(failedBadge);
          expect(yield* Effect.exit(answered(failedPanel))).toMatchObject({ _tag: "Failure" });
          expect(yield* Effect.exit(answered(failedBadge))).toMatchObject({ _tag: "Failure" });
          github = "up";
          registry.refresh(failedBadge);
          yield* answered(failedBadge);
          expect(yield* answered(failedPanel)).toMatchObject({ key: "8" });

          // Left out of a batch's answer, a badge keeps its state and stays due for a retry.
          github = "missing";
          registry.refresh(failedBadge);
          expect(yield* Effect.exit(answered(failedBadge))).toMatchObject({ _tag: "Failure" });
          expect(selectEnvironmentQueryData(registry.get(failedBadge))).toMatchObject({ key: "8" });
        }),
      ),
    );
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
