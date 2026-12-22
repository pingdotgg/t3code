import {
  EnvironmentId,
  IssueTrackerKind,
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

const encodeSummaries = Schema.encodeSync(Schema.Array(IssueSummary));
const decodeIssueSummariesInput = Schema.decodeUnknownSync(IssueSummariesInput);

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
  it.effect(
    "batches 157 Linear badges in three bounded reads and checks each tracker independently",
    () => {
      const linear = IssueTrackerKind.make("linear");
      const gitlab = IssueTrackerKind.make("gitlab");
      const capabilities = { repositoryIdentity: true, issues: true, linearIssueSummaries: true };
      const host = Story.Host.define("linear", {
        label: "Linear",
        httpBaseUrl: "https://linear.example.test",
        capabilities,
      });
      const batches: string[][] = [];
      const counted: string[][] = [];
      let details = 0;
      let count = 7;
      let closed = false;
      const linkedRow = (key: string, commentCount: number) =>
        entry({
          key,
          tracker: linear,
          scope: "ENG",
          commentCount,
          ...(closed ? { state: { category: "closed" as const, name: "Done" } } : {}),
        });
      return Story.make({ name: "linked-linear-badges", hosts: [host] })(
        Story.Host.configure(host, "serve counts only for linked rows", (h) => {
          h.setRpcHandler(WS_METHODS.issuesSetState, ({ socket, request }) =>
            Effect.sync(() => {
              closed = true;
              socket.sendExitSuccess(request.id, null);
            }),
          );
          h.setRpcHandler(WS_METHODS.issuesDetail, ({ socket, request }) =>
            Effect.sync(() => {
              details += 1;
              const permissions = { edit: true, comment: true, labels: true, assignees: true };
              socket.sendExitSuccess(request.id, {
                ...linkedRow("ENG-1", count),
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
              });
            }),
          );
          h.setRpcHandler(WS_METHODS.issuesSummaries, ({ socket, request }) =>
            Effect.sync(() => {
              const input = decodeIssueSummariesInput(request.payload);
              expect(input.tracker).toBe(linear);
              if (input.includeCommentCount) {
                counted.push([...input.keys]);
                socket.sendExitSuccess(
                  request.id,
                  encodeSummaries(input.keys.map((key) => linkedRow(key, count))),
                );
              } else {
                batches.push([...input.keys]);
                socket.sendExitSuccess(
                  request.id,
                  encodeSummaries(details ? [linkedRow("ENG-1", 0)] : []),
                );
              }
            }),
          );
        }),
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host),
        Story.do("mount all badges together", (state) =>
          Effect.gen(function* () {
            const issues = createIssueEnvironmentAtoms(Atom.runtime(state.runtimeLayer()));
            const keys = Array.from({ length: 157 }, (_, i) => `ENG-${i + 1}`);
            const target = (key: string, tracker = linear) => ({
              environmentId: host.environmentId,
              input: { tracker, projectId: ProjectId.make("p"), scope: "ENG", key },
            });
            const older = { repositoryIdentity: true, gitLabIssueSummaries: true };
            expect(issues.linked(target("ENG-1"), older)).toBe(issues.detail(target("ENG-1")));
            const atoms = keys.map((key) => issues.linked(target(key), capabilities, "sidebar"));
            // A mounted GitLab badge can survive reconnecting to a Linear-only host.
            atoms.push(issues.linked(target("1", gitlab), older, "sidebar"));
            const unmounts = atoms.map((atom) => state.atomRegistry.mount(atom));
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => unmounts.forEach((unmount) => unmount())),
            );
            for (const atom of atoms) {
              expect(
                yield* AtomRegistry.getResult(state.atomRegistry, atom, { suspendOnWaiting: true }),
              ).toBeNull();
            }
            expect(details).toBe(0);
            expect(batches).toHaveLength(3);
            expect(batches.flat().sort()).toEqual(keys.sort());
            expect(counted).toEqual([]);
            const scopes = ["sidebar-tooltip", "thread-details", "linked-items"];
            const rows = scopes.map((scope, i) =>
              issues.linked(target(`ENG-${i + 1}`), capabilities, scope, {
                includeCommentCount: true,
              }),
            );
            const stops = rows.map((row) => state.atomRegistry.mount(row));
            yield* Effect.addFinalizer(() => Effect.sync(() => stops.forEach((stop) => stop())));
            for (const row of rows) {
              const item = yield* AtomRegistry.getResult(state.atomRegistry, row, {
                suspendOnWaiting: true,
              });
              expect(item?.commentCount).toBe(7);
            }
            expect(counted).toEqual([["ENG-1", "ENG-2", "ENG-3"]]);
            const other = target("ENG-1");
            const separate = issues.linked(
              { ...other, input: { ...other.input, projectId: ProjectId.make("other") } },
              capabilities,
            );
            const stop = state.atomRegistry.mount(separate);
            yield* Effect.addFinalizer(() => Effect.sync(stop));
            state.atomRegistry.refresh(atoms[0]!);
            for (const atom of [separate, atoms[0]!]) {
              yield* AtomRegistry.getResult(state.atomRegistry, atom, { suspendOnWaiting: true });
            }
            expect(batches.slice(3)).toEqual([["ENG-1"], ["ENG-1"]]);
            expect(counted).toHaveLength(1);
            expect(details).toBe(0);

            // Opening a previously missing issue updates both views. Only rows track comment counts.
            const panel = issues.detail(other);
            const stopPanel = state.atomRegistry.mount(panel);
            yield* Effect.addFinalizer(() => Effect.sync(stopPanel));
            const read = { suspendOnWaiting: true };
            count = 8;
            yield* AtomRegistry.getResult(state.atomRegistry, panel, read);
            expect((yield* AtomRegistry.getResult(state.atomRegistry, atoms[0]!, read))?.key).toBe(
              "ENG-1",
            );
            expect(
              (yield* AtomRegistry.getResult(state.atomRegistry, rows[0]!, read))?.commentCount,
            ).toBe(8);
            count = 9;
            state.atomRegistry.refresh(panel);
            yield* AtomRegistry.getResult(state.atomRegistry, panel, read);
            expect(
              (yield* AtomRegistry.getResult(state.atomRegistry, rows[0]!, read))?.commentCount,
            ).toBe(9);
            expect(batches).toHaveLength(6);
            expect(counted).toHaveLength(3);

            yield* issues.setState.run(state.atomRegistry, {
              environmentId: host.environmentId,
              input: { ...other.input, state: "Done" },
            });
            for (const atom of [atoms[0]!, rows[0]!]) {
              expect(
                (yield* AtomRegistry.getResult(state.atomRegistry, atom, read))?.state.category,
              ).toBe("closed");
            }
            expect(batches).toHaveLength(7);
            expect(counted).toHaveLength(4);
          }),
        ),
      );
    },
  );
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
