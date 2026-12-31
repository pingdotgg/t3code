import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueOperationError,
  IssueTrackerKind,
  type IssueComment,
  type IssueCommentsPage,
  type IssueDetail,
  type IssueListEntry,
  type IssueListResult,
  type IssueState,
} from "@t3tools/contracts/issue";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { layerRemoteHttpClient } from "../rpc/http.ts";
import {
  createIssueCommentPager,
  createIssueEnvironmentAtoms,
  createMergedIssueListAtoms,
  editIssuePages,
  issueEditsAtom,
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
  it("drops older pages once a refresh lands or a comment is posted, including one still loading, and pauses paging until it ends", async () => {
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

      registry.set(
        detail,
        AsyncResult.success({ comments: [comment("posted")], commentsCursor: "first-page" }),
      );
      expect(ids()).toEqual(["posted"]);
      expect(registry.get(pager.view).canLoadOlder).toBe(true);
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

const issueEnvironment = Effect.fnUntraced(function* (client: Record<string, unknown>) {
  const environmentId = EnvironmentId.make("issues");
  const url = "https://issues.example.test";
  const target = { environmentId, label: "Issues", httpBaseUrl: url };
  const httpAuthorization = { _tag: "Bearer", token: "token" };
  const connection = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    phase: "connected",
  });
  const supervisor = {
    target,
    state: connection,
    session: yield* SubscriptionRef.make(
      Option.some({
        client,
        closed: Effect.never,
        initialConfig: Effect.succeed({
          environment: { capabilities: { gitHubIssueSummaries: true } },
        }),
      }),
    ),
    prepared: yield* SubscriptionRef.make(Option.some({ ...target, httpAuthorization, target })),
  } as unknown as EnvironmentSupervisor["Service"];
  const environments = {
    run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
      Effect.provideService(effect, EnvironmentSupervisor, supervisor),
    followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown>) =>
      Stream.provideService(stream, EnvironmentSupervisor, supervisor),
  } as unknown as EnvironmentRegistry["Service"];
  const auth = { policy: "remote-reachable", bootstrapMethods: [], sessionMethods: [] };
  const session = {
    authenticated: true,
    auth: { ...auth, sessionCookieName: "t3_session" },
    scopes: [AuthSourceControlWriteScope],
  };
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const runtime = Atom.runtime(
    Layer.mergeAll(
      layerRemoteHttpClient(async () => Response.json(session)),
      Layer.succeed(EnvironmentRegistry, environments),
      Layer.succeed(PullRequestRefreshes, {} as PullRequestRefreshes["Service"]),
    ),
  );
  return { ...createIssueEnvironmentAtoms(runtime), registry, environmentId, connection };
});

it.effect("shows issue writes until a read has seen them, or they are refused", () =>
  Effect.gen(function* () {
    const open = { category: "open", name: "Open" } as const;
    const closed = { category: "closed", name: "Closed" } as const;
    const row = entry({ key: "1", state: open });
    const before = { ...row, body: "", states: [open, closed] } as unknown as IssueDetail;
    let host = before;
    const moved = yield* Deferred.make<void, IssueOperationError>();
    let moves = Deferred.await(moved);
    const renamed = yield* Deferred.make<void>();
    const ada = { login: "ada", name: "Ada", avatarUrl: null };
    const { detail, setState, update, registry, environmentId } = yield* issueEnvironment({
      [WS_METHODS.issuesDetail]: () => Effect.sync(() => host),
      [WS_METHODS.issuesSetState]: () => moves,
      [WS_METHODS.issuesUpdate]: () => Deferred.await(renamed),
    });
    const input = { projectId: row.projectId, tracker: row.tracker, scope: "Acme/App", key: "1" };
    const picked = new Map([["usr_1", { item: { ...ada, id: "usr_1" }, selected: true }]]);
    const atom = detail({ environmentId, input });
    registry.mount(atom);
    const settled = AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
      Effect.tap(() => Effect.yieldNow),
    );
    const pages = new Map([
      [environmentId, { entries: [row, entry({ key: "2" })] }],
      [EnvironmentId.make("same repository"), { entries: [row] }],
    ]);
    const listed = () =>
      [...editIssuePages(pages, registry.get(issueEditsAtom), "open").values()].map(({ entries }) =>
        entries.map(({ title }) => title),
      );
    const run = <A, E>(write: Effect.Effect<A, E>) =>
      Effect.forkChild(Effect.exit(write), { startImmediately: true });
    yield* settled;

    const move = { environmentId, input: { ...input, state: "Closed" } };
    const moving = yield* run(setState.run(registry, move));
    const rename = {
      environmentId,
      input: { ...input, title: "Renamed", assignees: ["usr_1"] },
      picked,
    };
    const renaming = yield* run(update.run(registry, rename));
    expect(yield* settled).toMatchObject({ state: closed, title: "Renamed", assignees: [ada] });
    expect(listed()).toEqual([["Issue 2"], []]);

    yield* Deferred.fail(moved, new IssueOperationError({ operation: "setState", detail: "No" }));
    expect((yield* Fiber.join(moving))._tag).toBe("Failure");
    expect(yield* settled).toMatchObject({ state: open, closedAt: null, title: "Renamed" });
    expect(listed()).toEqual([["Renamed", "Issue 2"], ["Renamed"]]);

    yield* Deferred.succeed(renamed, undefined);
    yield* Fiber.join(renaming);
    const later = { ...before, title: "Renamed later", updatedAt: "2026-10-02T00:00:00.000Z" };
    for (const [answer, title] of [
      [before, "Renamed"],
      [{ ...before, body: "Elsewhere", updatedAt: "2026-10-01T12:00:00.000Z" }, "Renamed"],
      [later, "Renamed later"],
      [before, "Renamed later"],
    ] as const) {
      host = answer;
      registry.refresh(atom);
      expect((yield* settled).title).toBe(title);
      expect(listed()).toEqual([[title, "Issue 2"], [title]]);
    }

    for (const text of [{ body: "First" }, { title: "Second" }])
      yield* update.run(registry, { environmentId, input: { ...input, ...text } });
    const first = { ...later, body: "First", updatedAt: "2026-10-03T00:00:00.000Z" };
    const third = { ...first, title: "Third", updatedAt: "2026-10-04T00:00:00.000Z" };
    for (const [answer, title] of [
      [first, "Second"],
      [third, "Third"],
    ] as const) {
      host = answer;
      registry.refresh(atom);
      expect(yield* settled).toMatchObject({ body: "First", title });
    }

    moves = Effect.void;
    for (const state of ["Closed", "Open"])
      yield* setState.run(registry, { environmentId, input: { ...input, state } });
    for (const answer of [
      third,
      { ...third, state: closed, updatedAt: "2026-10-05T00:00:00.000Z" },
      { ...third, updatedAt: "2026-10-06T00:00:00.000Z" },
    ]) {
      host = answer;
      registry.refresh(atom);
      expect((yield* settled).state).toEqual(open);
    }

    for (const state of ["Closed", "Open", "Closed"])
      yield* setState.run(registry, { environmentId, input: { ...input, state } });
    host = { ...third, state: closed, updatedAt: "2026-10-07T00:00:00.000Z" };
    registry.refresh(atom);
    yield* settled;
    const newer = new Map([
      [
        environmentId,
        { entries: [{ ...row, state: closed, updatedAt: "2026-10-20T00:00:00.000Z" }] },
      ],
    ]);
    expect(editIssuePages(newer, registry.get(issueEditsAtom), "closed")).toEqual(newer);

    const taken = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const;
    moves = Deferred.await(taken[0]);
    const queued = yield* Effect.forEach(["Open", "Closed"], (state) =>
      run(setState.run(registry, { environmentId, input: { ...input, state } })),
    );
    moves = Deferred.await(taken[1]);
    host = { ...host, updatedAt: "2026-10-09T00:00:00.000Z" };
    for (const [index, write] of queued.entries()) {
      yield* Deferred.succeed(taken[index]!, undefined);
      yield* Fiber.join(write);
      yield* settled;
    }
    host = { ...host, state: open, updatedAt: "2026-10-10T00:00:00.000Z" };
    registry.refresh(atom);
    expect((yield* settled).state).toEqual(open);

    const accepted = yield* Deferred.make<void>();
    const refused = yield* Deferred.make<void, IssueOperationError>();
    moves = Deferred.await(accepted);
    const [closing, reopening] = yield* Effect.all(
      (["Closed", "Open"] as const).map((state) =>
        run(setState.run(registry, { environmentId, input: { ...input, state } })),
      ),
    );
    moves = Deferred.await(refused);
    host = { ...host, body: "Elsewhere", updatedAt: "2026-10-11T00:00:00.000Z" };
    yield* Deferred.succeed(accepted, undefined);
    yield* Fiber.join(closing!);
    expect((yield* settled).body).toBe("Elsewhere");
    yield* Deferred.fail(refused, new IssueOperationError({ operation: "setState", detail: "No" }));
    yield* Fiber.join(reopening!);
    expect((yield* settled).state).toEqual(closed);

    const answers = yield* Effect.all([
      Deferred.make<void, IssueOperationError>(),
      Deferred.make<void, IssueOperationError>(),
      Deferred.make<void, IssueOperationError>(),
    ]);
    let sent = 0;
    moves = Effect.suspend(() => Deferred.await(answers[sent++]!));
    host = { ...host, state: closed, updatedAt: "2026-10-12T00:00:00.000Z" };
    registry.refresh(atom);
    yield* settled;
    const [reopened, closedAgain, refusedAgain] = yield* Effect.forEach(
      ["Open", "Closed", "Open"],
      (state) => run(setState.run(registry, { environmentId, input: { ...input, state } })),
    );
    yield* Deferred.succeed(answers[0], undefined);
    yield* Fiber.join(reopened!);
    yield* settled;
    host = { ...host, updatedAt: "2026-10-14T00:00:00.000Z" };
    yield* Deferred.succeed(answers[1], undefined);
    yield* Fiber.join(closedAgain!);
    yield* settled;
    yield* Deferred.fail(
      answers[2],
      new IssueOperationError({ operation: "setState", detail: "No" }),
    );
    yield* Fiber.join(refusedAgain!);
    expect(editIssuePages(newer, registry.get(issueEditsAtom), "closed")).toEqual(newer);
    host = { ...host, state: open, updatedAt: "2026-10-15T00:00:00.000Z" };
    registry.refresh(atom);
    expect((yield* settled).state).toEqual(open);

    const triaged = { category: "open", name: "Triaged" } as const;
    moves = Effect.void;
    host = { ...host, state: closed, updatedAt: "2026-10-16T00:00:00.000Z" };
    yield* setState.run(registry, { environmentId, input: { ...input, state: "Closed" } });
    yield* settled;
    const answered = yield* Deferred.make<void>();
    moves = Deferred.await(answered);
    const last = yield* run(
      setState.run(registry, { environmentId, input: { ...input, state: "Open" } }),
    );
    host = { ...host, state: triaged, updatedAt: "2026-10-18T00:00:00.000Z" };
    registry.refresh(atom);
    yield* settled;
    yield* Deferred.succeed(answered, undefined);
    yield* Fiber.join(last);
    yield* settled;
    host = { ...host, updatedAt: "2026-10-19T00:00:00.000Z" };
    registry.refresh(atom);
    expect((yield* settled).state).toEqual(triaged);
  }),
);

it.effect("reads a mounted badge again when the open issue shows a change", () =>
  Effect.gen(function* () {
    let host = entry({ key: "1" });
    const { detail, linked, registry, environmentId } = yield* issueEnvironment({
      [WS_METHODS.issuesDetail]: () => Effect.sync(() => ({ ...host, body: "", states: [] })),
      [WS_METHODS.issuesSummaries]: () => Effect.sync(() => [host]),
    });
    const link = { ...host, source: "manual", linkedAt: host.createdAt } as const;
    const badge = linked(environmentId, link, ["github"], "sidebar");
    registry.mount(badge);
    const count = AtomRegistry.getResult(registry, badge, { suspendOnWaiting: true }).pipe(
      Effect.map((issue) => issue?.commentCount),
    );
    yield* Effect.forkChild(TestClock.adjust("10 millis"));
    expect(yield* count).toBe(0);

    host = { ...host, commentCount: 3 };
    const { projectId, tracker, scope, key } = host;
    const issue = detail({
      environmentId,
      input: { projectId, tracker, host: host.host, scope, key },
    });
    registry.mount(issue);
    yield* AtomRegistry.getResult(registry, issue, { suspendOnWaiting: true });
    yield* Effect.yieldNow;
    yield* Effect.forkChild(TestClock.adjust("10 millis"));
    expect(yield* count).toBe(3);
  }),
);

it.effect("keeps a reopened row while a list answer from before the reopen lacks it", () =>
  Effect.gen(function* () {
    const open: IssueState = { category: "open", name: "Open" };
    const closed: IssueState = { category: "closed", name: "Closed" };
    const row = entry({ key: "1", state: open });
    let host = open;
    let reads = 0;
    let listing = Effect.void;
    const writes: Array<Deferred.Deferred<void, IssueOperationError>> = [];
    const issues = yield* issueEnvironment({
      [WS_METHODS.issuesDetail]: () =>
        Effect.sync(() => ({ ...row, state: host, body: "", states: [open, closed] })),
      [WS_METHODS.issuesList]: () =>
        Effect.suspend(() => {
          reads += 1;
          const entries = host === open ? [row] : [];
          return Effect.as(listing, { entries, viewers: {}, trackers: [], errors: [] });
        }),
      [WS_METHODS.issuesSetState]: ({ state }: { state: string }) =>
        Effect.gen(function* () {
          const taken = Deferred.makeUnsafe<void, IssueOperationError>();
          writes.push(taken);
          yield* Deferred.await(taken);
          host = state === "Open" ? open : closed;
        }),
    });
    const { detail, setState, registry, environmentId } = issues;
    const lists = createMergedIssueListAtoms(issues);
    const list = lists.atom([{ environmentId, input: { state: "open" } }]);
    const input = { projectId: row.projectId, tracker: row.tracker, scope: row.scope, key: "1" };
    registry.mount(list);
    registry.mount(detail({ environmentId, input }));
    const idle = Effect.repeat(Effect.yieldNow, { times: 50 });
    const click = (state: string) =>
      setState.run(registry, { environmentId, input: { ...input, state } }).pipe(
        Effect.ignore,
        Effect.tap(() => Effect.sync(() => lists.refreshEnvironment(registry, environmentId))),
        Effect.forkChild({ startImmediately: true }),
        Effect.andThen(idle),
      );
    const settle = (answer: Effect.Effect<void, IssueOperationError> = Effect.void) =>
      Effect.andThen(Deferred.complete(writes.shift()!, answer), idle);
    const shown = () => {
      const pages = new Map(registry.get(list).answers);
      const page = editIssuePages(pages, registry.get(issueEditsAtom), "open").get(environmentId);
      return { rows: page?.entries.length, reads };
    };
    yield* idle;
    yield* click("Closed");
    yield* click("Open");
    yield* settle();
    expect(shown()).toEqual({ rows: 1, reads: 2 });
    yield* settle();
    expect(shown()).toEqual({ rows: 1, reads: 3 });

    const answered = yield* Deferred.make<void>();
    listing = Deferred.await(answered);
    yield* click("Closed");
    yield* settle();
    yield* click("Open");
    listing = Effect.void;
    yield* Deferred.succeed(answered, undefined);
    yield* idle;
    expect(shown()).toEqual({ rows: 1, reads: 4 });
    yield* settle();
    expect(shown()).toEqual({ rows: 1, reads: 5 });

    yield* click("Closed");
    yield* click("Open");
    yield* settle();
    yield* settle(Effect.fail(new IssueOperationError({ operation: "setState", detail: "No" })));
    expect(shown()).toEqual({ rows: 0, reads: 7 });
    expect(registry.get(list).answers[0]?.[1].entries).toEqual([]);
  }),
);

it.effect("shows an earlier read only on the issue page, until the tracker answers", () =>
  Effect.gen(function* () {
    const row = entry({ key: "1" });
    let reads = 0;
    let answer: Effect.Effect<unknown, IssueOperationError> = Effect.fail(
      new IssueOperationError({ operation: "detail", detail: "The tracker is down." }),
    );
    const { detail, openDetail, registry, environmentId, connection } = yield* issueEnvironment({
      [WS_METHODS.issuesDetail]: ({ allowHeld }: { allowHeld?: boolean }) =>
        allowHeld
          ? Effect.succeed({ ...row, held: true })
          : Effect.suspend(() => (reads++, answer)),
    });
    const target = { environmentId, input: row };
    const shown: unknown[] = [];
    const show = (name: string, atom: ReturnType<typeof detail>) =>
      registry.subscribe(atom, (result) =>
        shown.push([name, result._tag, AsyncResult.getOrElse(result, () => null)?.title]),
      );
    const idle = Effect.repeat(Effect.yieldNow, { times: 50 });
    const close = [show("badge", detail(target)), show("page", openDetail(target))];
    yield* idle;
    expect(shown).toEqual([
      ["badge", "Initial", undefined],
      ["page", "Success", "Issue 1"],
      ["badge", "Failure", undefined],
      ["page", "Failure", undefined],
    ]);

    const online = yield* SubscriptionRef.get(connection);
    yield* SubscriptionRef.set(connection, {
      ...online,
      phase: "backoff",
      lastFailure: new ConnectionTransientError({ reason: "timeout", detail: "No answer." }),
    });
    yield* idle;
    expect(registry.get(openDetail(target)).waiting).toBe(false);
    yield* SubscriptionRef.set(connection, online);
    yield* idle;
    reads = 0;

    close.forEach((stop) => stop());
    yield* idle;
    answer = Effect.succeed({ ...row, title: "Read again" });
    show("page", openDetail(target));
    yield* idle;
    expect(reads).toBe(1);
    expect(shown.at(-1)).toEqual(["page", "Success", "Read again"]);

    answer = Effect.never;
    const other = detail({ environmentId, input: { ...row, key: "2" } });
    registry.mount(other);
    yield* idle;
    yield* SubscriptionRef.set(connection, {
      ...online,
      phase: "backoff",
      lastFailure: new ConnectionTransientError({ reason: "timeout", detail: "No answer." }),
    });
    yield* idle;
    expect(registry.get(other)).toMatchObject({ _tag: "Failure", waiting: false });
  }),
);
