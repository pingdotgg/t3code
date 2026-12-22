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
      const legacy = Story.Host.define("legacy", {
        label: "Older server",
        httpBaseUrl: "https://legacy.example.test",
        capabilities: { repositoryIdentity: true, issues: true },
      });
      const hosts = [host, legacy];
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
      return Story.make({ name: "linked-linear-badges", hosts })(
        Story.Server.replyRpc(host, WS_METHODS.issuesSetState, Schema.Null, () => {
          closed = true;
          return null;
        }),
        ...hosts.map((server) =>
          Story.Server.replyRpc(server, WS_METHODS.issuesDetail, IssueDetail, () => {
            details++;
            const permissions = { edit: true, comment: true, labels: true, assignees: true };
            return {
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
            };
          }),
        ),
        Story.Server.replyRpc(
          host,
          WS_METHODS.issuesSummaries,
          Schema.Array(IssueSummary),
          ({ input }) => {
            const { tracker, keys, includeCommentCount } = decodeSummaries(input);
            expect(tracker).toBe(linear);
            if (includeCommentCount) {
              counted.push([...keys]);
              return keys.map((key) => linkedRow(key, count));
            }
            batches.push([...keys]);
            return details ? [linkedRow("ENG-1", 0)] : [];
          },
        ),
        ...hosts.flatMap((server) => [
          Story.Client.registerBearer(server),
          Story.Client.awaitConnected(server),
        ]),
        Story.do("mount all badges together", (state) =>
          Effect.gen(function* () {
            const issues = createIssueEnvironmentAtoms(Atom.runtime(state.runtimeLayer()));
            const registry = state.atomRegistry;
            const read = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
              AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
            const keys = Array.from({ length: 157 }, (_, i) => `ENG-${i + 1}`);
            const target = (key: string, tracker = linear) => ({
              environmentId: host.environmentId,
              input: { projectId: ProjectId.make("p"), tracker, scope: "ENG", key },
            });
            const older = { repositoryIdentity: true, gitLabIssueSummaries: true };
            const primary = target("ENG-1");
            const link = { ...primary, input: { ...primary.input, title: "saved" } };
            expect(issues.linked(link, older)).toBe(issues.detail(primary));
            const atoms = keys.map((key) => issues.linked(target(key), capabilities, "sidebar"));
            // A mounted GitLab badge can survive reconnecting to a Linear-only host.
            atoms.push(issues.linked(target("1", gitlab), older, "sidebar"));
            for (const atom of atoms) yield* AtomRegistry.mount(registry, atom);
            for (const atom of atoms) expect(yield* read(atom)).toBeNull();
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
            for (const row of rows) yield* AtomRegistry.mount(registry, row);
            for (const row of rows) expect((yield* read(row))?.commentCount).toBe(7);
            expect(counted).toEqual([["ENG-1", "ENG-2", "ENG-3"]]);
            const separate = issues.linked(
              { ...primary, input: { ...primary.input, projectId: ProjectId.make("other") } },
              capabilities,
            );
            const badge = atoms[0]!;
            const row = rows[0]!;
            yield* AtomRegistry.mount(registry, separate);
            registry.refresh(badge);
            yield* read(separate);
            yield* read(badge);
            expect(batches.slice(3)).toEqual([["ENG-1"], ["ENG-1"]]);
            expect(counted).toHaveLength(1);
            expect(details).toBe(0);

            // Opening a previously missing issue updates both views. Only rows track comment counts.
            const panel = issues.detail(primary);
            yield* AtomRegistry.mount(registry, panel);
            count = 8;
            yield* read(panel);
            expect((yield* read(badge))?.key).toBe("ENG-1");
            expect((yield* read(row))?.commentCount).toBe(8);
            count = 9;
            registry.refresh(panel);
            yield* read(panel);
            expect((yield* read(row))?.commentCount).toBe(9);
            expect(batches).toHaveLength(6);
            expect(counted).toHaveLength(3);

            yield* issues.setState.run(state.atomRegistry, {
              environmentId: host.environmentId,
              input: { ...primary.input, state: "Done" },
            });
            for (const atom of [badge, row])
              expect((yield* read(atom))?.state.category).toBe("closed");

            expect(batches).toHaveLength(7);
            expect(counted).toHaveLength(4);

            // A stale caller can still advertise summaries after a downgrade.
            const stale = issues.linked(
              { ...link, environmentId: legacy.environmentId },
              capabilities,
              "sidebar",
            );
            expect((yield* read(stale))?.commentCount).toBe(9);
          }),
        ),
        Story.Server.expectRpc(legacy, { [WS_METHODS.issuesDetail]: 1 }),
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
