// @effect-diagnostics nodeBuiltinImport:off - The retention test forces garbage collection in Node.
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  IssueBoard as IssueBoardSchema,
  IssueCandidates as IssueCandidatesSchema,
  IssueChildren as IssueChildrenSchema,
  IssueDetail as IssueDetailSchema,
  IssueListResult as IssueListResultSchema,
  type IssueChildren,
  type IssueComment,
  type IssueCommentsPage,
  type IssueListEntry,
  type IssueListResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  createIssueCommentPager,
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createIssueChildrenAtoms,
  createMergedIssueListAtoms,
  mergeIssueListPage,
  signalIssueFocus,
  signalIssuePoll,
  type IssueListTarget,
} from "./issues.ts";
import { EnvironmentQueryStore, persistStampedQuery } from "./queryPersistence.ts";
import { type IssueDetail, WS_METHODS } from "@t3tools/contracts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";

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

  it("discards loaded and late older pages after refreshing unchanged detail", async () => {
    const value = { comments: [comment("newest")], commentsCursor: "first" };
    const detail = Atom.make(AsyncResult.success(value));
    const pager = createIssueCommentPager(detail);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(pager.view);
    const pending = Promise.withResolvers<AsyncResult.Success<IssueCommentsPage>>();
    try {
      await pager.loadOlder(registry, async () =>
        AsyncResult.success({ comments: [comment("older")], nextCursor: "second" }),
      );
      const inFlight = pager.loadOlder(registry, () => pending.promise);
      await pager.refresh(registry, async () => {
        registry.set(detail, AsyncResult.waiting(registry.get(detail)));
        registry.set(detail, AsyncResult.success(value));
      });
      const afterRefresh = registry.get(pager.view);

      pending.resolve(AsyncResult.success({ comments: [comment("oldest")], nextCursor: null }));
      await inFlight;

      expect(afterRefresh.comments.map(({ id }) => id)).toEqual(["newest"]);
      const settled = registry.get(pager.view);
      expect(settled.comments.map(({ id }) => id)).toEqual(["newest"]);
      expect(settled.nextCursor).toBe("first");
      expect(settled.canLoadOlder).toBe(true);
    } finally {
      unmount();
      registry.dispose();
    }
  });
});

describe("createMergedIssueCandidatesAtoms", () => {
  it("keeps every scope's team sprint schedules", () => {
    const registry = AtomRegistry.make();
    const target = (scope: string) => ({
      environmentId: EnvironmentId.make("issues"),
      input: {
        projectId: ProjectId.make(scope),
        tracker: IssueTrackerKind.make("azure-devops"),
        host: "dev.azure.com",
        scope,
      },
    });
    const sprint = (name: string) => ({ name, path: `Web App\\${name}` });
    const schedules: Record<
      string,
      Record<string, ReadonlyArray<{ name: string; path: string }>>
    > = {
      "acme/Web": { "team-a": [sprint("Sprint 5"), sprint("Sprint 6")] },
      "acme/Api": { "team-b": [sprint("Sprint 1")] },
    };
    const merged = createMergedIssueCandidatesAtoms(
      (t) =>
        Atom.make(
          AsyncResult.success({
            labels: [],
            assignees: [],
            truncated: false,
            azureDevOps: {
              iterationPath: [],
              workItemType: [],
              areaPath: [],
              teamIterations: schedules[t.input.scope]!,
            },
          }),
        ),
      () => "unavailable",
    );
    const view = merged.atom([target("acme/Web"), target("acme/Api")]);
    const unmount = registry.mount(view);
    try {
      expect(registry.get(view).azureDevOps?.teamIterations).toEqual({
        "team-a": [sprint("Sprint 5"), sprint("Sprint 6")],
        "team-b": [sprint("Sprint 1")],
      });
    } finally {
      unmount();
      registry.dispose();
    }
  });

  it("retries only failed scopes that are not already reloading", () => {
    const registry = AtomRegistry.make();
    const target = (scope: string) => ({
      environmentId: EnvironmentId.make("issues"),
      input: {
        projectId: ProjectId.make(scope),
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope,
      },
    });
    const targets = [target("acme/healthy"), target("acme/flaky")];
    const requests: string[] = [];
    const candidates = Atom.family((scope: string) =>
      Atom.make(
        Effect.suspend(() => {
          requests.push(scope);
          if (scope === "acme/healthy") {
            return Effect.succeed({ labels: [], assignees: [], truncated: false });
          }
          return requests.length === 2 ? Effect.fail("Repository unavailable") : Effect.never;
        }),
      ),
    );
    const merged = createMergedIssueCandidatesAtoms(
      (t) => candidates(t.input.scope),
      () => "Repository unavailable",
    );
    const view = merged.atom(targets);
    const unmount = registry.mount(view);
    try {
      expect(registry.get(view)).toMatchObject({
        error: "Repository unavailable",
        isPending: false,
      });

      merged.retry(registry, targets);
      expect(registry.get(view).isPending).toBe(true);
      merged.retry(registry, targets);

      expect(requests).toEqual(["acme/healthy", "acme/flaky", "acme/flaky"]);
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
    const listings = createMergedIssueListAtoms(
      { list, refreshList: (registry, target) => registry.refresh(list(target)) },
      String,
    );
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

  it("retries only failed environments, leaving one still loading to finish", () => {
    const registry = AtomRegistry.make();
    const targets = ["slow", "flaky"].map((environmentId) => ({
      environmentId: EnvironmentId.make(environmentId),
      input: { state: "open" as const },
    }));
    const requests: string[] = [];
    const lists = Atom.family((environmentId: string) =>
      Atom.make(
        Effect.suspend(() => {
          requests.push(environmentId);
          return environmentId === "flaky" ? Effect.fail("Tracker unavailable") : Effect.never;
        }),
      ),
    );
    const listings = createMergedIssueListAtoms(
      { list: (target) => lists(target.environmentId), refreshList: () => {} },
      () => "Tracker unavailable",
    );
    const view = listings.atom(targets);
    const unmount = registry.mount(view);
    try {
      expect(registry.get(view)).toMatchObject({ error: "Tracker unavailable", isPending: true });

      listings.retry(registry, targets);

      expect(requests).toEqual(["slow", "flaky", "flaky"]);
    } finally {
      unmount();
      registry.dispose();
    }
  });

  it("releases historical search targets when the list closes", async () => {
    NodeV8.setFlagsFromString("--expose-gc");
    const gc = NodeVM.runInNewContext("gc") as () => void;
    const listings = createMergedIssueListAtoms(
      { list: () => Atom.make(AsyncResult.success(answer)), refreshList: () => {} },
      String,
    );
    const registry = AtomRegistry.make();
    const environmentId = EnvironmentId.make("environment");
    try {
      const historical = ["search-one", "search-two", "search-three"].map((query) => {
        const targets = [
          { environmentId, input: { state: "open", query } },
        ] satisfies IssueListTarget[];
        const close = registry.mount(listings.atom(targets));
        close();
        return new WeakRef(targets);
      });
      // Let the registry remove all three unmounted queries and the WeakRefs leave their creation job.
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
      await NodeTimersPromises.setImmediate();
      gc();

      listings.refreshEnvironment(registry, environmentId);
      expect(
        historical.filter((target) => target.deref() !== undefined).length,
        "historical issue searches retained after closing",
      ).toBe(0);
    } finally {
      registry.dispose();
    }
  });
});

describe("createIssueChildrenAtoms", () => {
  const scope = {
    environmentId: "env-1" as EnvironmentId,
    projectId: "project-1" as ProjectId,
    tracker: "azure-devops" as IssueTrackerKind,
    scope: "Acme/App",
  };

  function setup() {
    const requested: Array<ReadonlyArray<string>> = [];
    const children = Atom.family((key: string) => {
      const { input } = JSON.parse(key) as { input: { parentKeys: ReadonlyArray<string> } };
      requested.push(input.parentKeys);
      return Atom.make(
        AsyncResult.success(
          input.parentKeys.map((parentKey): IssueChildren => ({
            parentKey,
            tasks: [],
            hiddenCount: 0,
          })),
        ) as AsyncResult.AsyncResult<ReadonlyArray<IssueChildren>, never>,
      );
    });
    const atoms = createIssueChildrenAtoms((target) => children(JSON.stringify(target)));
    return { requested, atoms, registry: AtomRegistry.make() };
  }

  it("requests only keys not yet cached", () => {
    const { requested, atoms, registry } = setup();
    const keys = Array.from({ length: 60 }, (_, index) => String(index + 1));

    const first = registry.get(atoms.atom(scope, keys));
    expect(first.byParent.size).toBe(60);
    expect(first.isLoading).toBe(false);
    expect(requested.map((batch) => batch.length)).toEqual([50, 10]);

    registry.get(atoms.atom(scope, keys));
    expect(requested).toHaveLength(2);

    registry.get(atoms.atom(scope, [...keys.slice(0, 50), "a", "b"]));
    expect(requested.map((batch) => batch.length)).toEqual([50, 10, 2]);
  });

  it("reports a failed batch and keeps the others' rows", () => {
    const children = Atom.family((key: string) => {
      const { input } = JSON.parse(key) as { input: { parentKeys: ReadonlyArray<string> } };
      return Atom.make(
        (input.parentKeys[0] === "51"
          ? AsyncResult.failure(Cause.fail("az: not logged in"))
          : AsyncResult.success(
              input.parentKeys.map((parentKey): IssueChildren => ({
                parentKey,
                tasks: [],
                hiddenCount: 0,
              })),
            )) as AsyncResult.AsyncResult<ReadonlyArray<IssueChildren>, string>,
      );
    });
    const atoms = createIssueChildrenAtoms((target) => children(JSON.stringify(target)));
    const registry = AtomRegistry.make();
    const keys = Array.from({ length: 60 }, (_, index) => String(index + 1));
    const merged = registry.get(atoms.atom(scope, keys));
    expect(merged.failed).toBe(true);
    expect(merged.byParent.size).toBe(50);
    expect(registry.get(atoms.atom(scope, keys.slice(0, 50))).failed).toBe(false);
  });

  it("reads nothing without parent keys", () => {
    const { requested, atoms, registry } = setup();
    expect(registry.get(atoms.atom(scope, [])).byParent.size).toBe(0);
    expect(requested).toEqual([]);
  });
});

describe("createIssueEnvironmentAtoms", () => {
  it.effect("reuses a fresh listing for the same labels selected in a different order", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("env");
        const target = new PrimaryConnectionTarget({
          environmentId,
          label: "Test environment",
          httpBaseUrl: "https://issues.example.test",
          wsBaseUrl: "wss://issues.example.test",
        });
        const answer: IssueListResult = {
          viewers: { "github.com": "octocat" },
          entries: [entry({ key: "1" })],
          trackers: [],
          nextCursors: {},
          errors: [],
        };
        let reads = 0;
        const client = {
          [WS_METHODS.issuesList]: () =>
            Effect.sync(() => {
              reads += 1;
              return answer;
            }),
        };
        const supervisor = EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected",
            network: "online",
            desired: true,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const environment = EnvironmentRegistry.of({
          run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor, supervisor),
        } as Pick<
          EnvironmentRegistry["Service"],
          "run" | "followStream"
        > as EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(Layer.succeed(EnvironmentRegistry, environment));
        const { list } = createIssueEnvironmentAtoms(runtime);
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        for (const labels of [
          ["bug", "p1"],
          ["p1", "bug"],
        ]) {
          const atom = list({ environmentId, input: { state: "open", labels } });
          yield* Effect.acquireRelease(
            Effect.sync(() => registry.mount(atom)),
            (unmount) => Effect.sync(unmount),
          ).pipe(
            Effect.andThen(AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true })),
            Effect.scoped,
          );
        }
        expect(reads, "issue searches for the same selected labels").toBe(1);
      }),
    ),
  );
});

describe("issue freshness", () => {
  // Local-time instants, so working hours hold in any zone. 2026-12-07 is a Monday.
  // @effect-diagnostics-next-line globalDate:off - A fixed local instant.
  const mondayAt = (hour: number, minute = 0) => new Date(2026, 11, 7, hour, minute).getTime();
  const environmentId = EnvironmentId.make("env");
  const answer: IssueListResult = {
    viewers: {},
    entries: [entry({ key: "1" })],
    trackers: [],
    nextCursors: {},
    errors: [],
  };
  const target: IssueListTarget = { environmentId, input: { state: "open" } };
  /** After the registry's own queued tasks: it schedules them with `setImmediate`, in order. */
  const afterRegistryTasks = Effect.promise(
    // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- a zero-delay macrotask boundary, not a wait for time
    () => NodeTimersPromises.setImmediate(),
  );

  const harness = Effect.fn(function* (store: Map<string, string> | null = null) {
    const requests: Array<{ readonly refresh?: boolean | undefined }> = [];
    const client = {
      [WS_METHODS.issuesList]: (input: { readonly refresh?: boolean | undefined }) =>
        Effect.sync(() => {
          requests.push(input);
          return answer;
        }),
    };
    const supervisor = EnvironmentSupervisor.of({
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Test environment",
        httpBaseUrl: "https://issues.example.test",
        wsBaseUrl: "wss://issues.example.test",
      }),
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
        network: "online",
        desired: true,
        generation: 1,
      }),
      session: yield* SubscriptionRef.make(Option.some({ client } as unknown as RpcSession)),
      prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
    const environment = EnvironmentRegistry.of({
      run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
      followStream: (_id, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor, supervisor),
    } as Pick<
      EnvironmentRegistry["Service"],
      "run" | "followStream"
    > as EnvironmentRegistry["Service"]);
    const queryStore: typeof EnvironmentQueryStore.Service =
      store === null
        ? null
        : {
            load: (id, key) => Effect.sync(() => Option.fromNullishOr(store.get(`${id}:${key}`))),
            save: (id, key, payload) => Effect.sync(() => void store.set(`${id}:${key}`, payload)),
          };
    const runtime = Atom.runtime(
      Layer.mergeAll(
        Layer.succeed(EnvironmentRegistry, environment),
        Layer.succeed(EnvironmentQueryStore, queryStore),
      ),
    );
    const atoms = createIssueEnvironmentAtoms(runtime);
    const registry = AtomRegistry.make();
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const atom = atoms.list(target);
    /** Mounts the listing as a view opening would, waits for it to settle, and unmounts it. */
    const open = Effect.acquireRelease(
      Effect.sync(() => registry.mount(atom)),
      (unmount) => Effect.sync(unmount),
    ).pipe(
      Effect.andThen(afterRegistryTasks),
      Effect.andThen(AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true })),
      Effect.andThen(Effect.sync(() => registry.get(atom))),
      Effect.scoped,
      // The registry lets an unmounted view go on its next tick, as a view switch would.
      Effect.tap(() => afterRegistryTasks),
    );
    return { atoms, registry, atom, open, requests };
  });

  it.effect("opens a listing again within the window without a request", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let now = mondayAt(10);
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        const { open, requests } = yield* harness();
        const first = yield* open;
        expect(requests).toHaveLength(1);
        now += 45_000;
        const second = yield* open;
        expect(requests, "a second open inside the working-hours minute").toHaveLength(1);
        expect(second._tag === "Success" && second.timestamp).toBe(
          first._tag === "Success" && first.timestamp,
        );
        now += 30_000;
        yield* open;
        expect(requests, "an open after the minute").toHaveLength(2);
      }),
    ),
  );

  it.effect("keeps a listing an hour outside working hours", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let now = mondayAt(20);
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        const { open, requests } = yield* harness();
        yield* open;
        now += 30 * 60_000;
        yield* open;
        expect(requests).toHaveLength(1);
        now += 31 * 60_000;
        yield* open;
        expect(requests).toHaveLength(2);
      }),
    ),
  );

  it.effect("reads past every cache on a manual refresh, and not on a fresh background one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const now = mondayAt(11);
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        const { atoms, registry, atom, requests } = yield* harness();
        const unmount = registry.mount(atom);
        yield* Effect.addFinalizer(() => Effect.sync(unmount));
        yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
        atoms.refreshList(registry, target, "background");
        yield* afterRegistryTasks;
        expect(requests).toHaveLength(1);
        atoms.refreshList(registry, target, "manual");
        yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
        expect(requests).toHaveLength(2);
        expect(requests[1]?.refresh).toBe(true);
      }),
    ),
  );

  it.effect("re-reads a shown listing on focus or poll only once it is stale", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let now = mondayAt(14);
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        const { registry, atom, requests } = yield* harness();
        const unmount = registry.mount(atom);
        yield* Effect.addFinalizer(() => Effect.sync(unmount));
        yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
        signalIssueFocus(registry);
        yield* afterRegistryTasks;
        expect(requests).toHaveLength(1);
        now += 5 * 60_000;
        signalIssuePoll(registry);
        yield* afterRegistryTasks;
        yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
        expect(requests).toHaveLength(2);
        expect(requests[1]?.refresh).toBeUndefined();
      }),
    ),
  );

  it.effect("shows a saved listing at once after a restart, read again only once stale", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let now = mondayAt(9, 30);
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        const store = new Map<string, string>();
        const before = yield* harness(store);
        yield* before.open;
        yield* afterRegistryTasks;
        expect(store.size).toBe(1);

        now += 20_000;
        const restarted = yield* harness(store);
        const shown = yield* restarted.open;
        expect(restarted.requests, "a fresh saved answer").toHaveLength(0);
        expect(shown._tag === "Success" && shown.timestamp).toBe(mondayAt(9, 30));

        now += 60_000;
        const later = yield* harness(store);
        yield* later.open;
        expect(later.requests, "a stale saved answer").toHaveLength(1);
      }),
    ),
  );
});

describe("issue answer persistence", () => {
  it.effect("keeps every kind of issue answer through a save and a load", () =>
    Effect.gen(function* () {
      const store = new Map<string, string>();
      const queryStore: typeof EnvironmentQueryStore.Service = {
        load: (id, key) => Effect.sync(() => Option.fromNullishOr(store.get(`${id}:${key}`))),
        save: (id, key, payload) => Effect.sync(() => void store.set(`${id}:${key}`, payload)),
      };
      const environmentId = EnvironmentId.make("env");
      const detail: IssueDetail = {
        ...entry({ key: "7", workItemType: "Bug" }),
        writable: true,
        capabilities: {
          create: false,
          edit: true,
          comment: true,
          labels: true,
          assignees: true,
          reactions: false,
          templates: false,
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
        states: [{ category: "open", name: "Active" }],
        viewer: "me",
        body: "<p>Steps</p>",
        comments: [comment("c1")],
        commentsCursor: null,
        events: [],
        linkedPullRequests: [],
        acceptanceCriteria: "Works",
        attachments: [{ name: "log.txt", url: "https://dev.azure.com/a/log.txt", size: 12 }],
      };
      const samples: ReadonlyArray<readonly [Schema.Codec<unknown, unknown>, unknown]> = [
        [IssueDetailSchema, detail],
        [
          IssueListResultSchema,
          {
            viewers: { "dev.azure.com": "me" },
            entries: [entry({ key: "1", workItemType: "Bug", boardColumn: "Doing", priority: 2 })],
            trackers: [],
            nextCursors: { a: "b" },
            errors: [],
          },
        ],
        [
          IssueBoardSchema,
          {
            teams: [
              {
                name: "Web",
                columns: [{ name: "To Do", kind: "incoming", stateMappings: { Bug: "New" } }],
              },
            ],
            types: [{ name: "Bug", states: [{ name: "New", category: "proposed" }] }],
            viewer: "me",
          },
        ],
        [
          IssueCandidatesSchema,
          {
            labels: [{ name: "bug", color: null, description: null }],
            assignees: [{ id: "a", login: "a", name: "A", avatarUrl: null }],
            azureDevOps: {
              iterationPath: ["P\\S1"],
              areaPath: ["P"],
              workItemType: ["Bug"],
              iterationTeams: [
                {
                  id: "00000000-0000-4000-8000-000000000a01",
                  name: "Web",
                  host: "dev.azure.com",
                  scope: "acme/P",
                  currentIteration: { name: "S1", finishDate: "2026-12-11T00:00:00Z" },
                },
              ],
              teamIterations: {
                "00000000-0000-4000-8000-000000000a01": [
                  { name: "S1", path: "P\\S1", startDate: "2026-11-30T00:00:00Z" },
                ],
              },
            },
            truncated: true,
          },
        ],
        [Schema.Array(IssueChildrenSchema), [{ parentKey: "1", tasks: [], hiddenCount: 0 }]],
      ];
      const kept = yield* Effect.forEach(samples, ([schema, value], index) => {
        const persistence = persistStampedQuery(schema);
        const key = `sample-${index}`;
        return persistence.save(environmentId, key, { fetchedAt: 42, value }).pipe(
          Effect.andThen(persistence.load(environmentId, key)),
          Effect.map((loaded) => [value, Option.getOrNull(loaded)] as const),
        );
      }).pipe(Effect.provideService(EnvironmentQueryStore, queryStore));
      for (const [value, loaded] of kept) expect(loaded).toEqual({ fetchedAt: 42, value });
    }),
  );
});
