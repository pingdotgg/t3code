// @effect-diagnostics nodeBuiltinImport:off - The retention test forces garbage collection in Node.
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  type IssueComment,
  type IssueCommentsPage,
  type IssueDetail,
  type IssueListEntry,
  type IssueListResult,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  beginIssueCommentPost,
  clearIssueCommentDraftsEnvironment,
  createIssueCommentPager,
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  editIssueCommentDraft,
  finishIssueCommentPost,
  issueCommentDraftAtom,
  issueEntryKey,
  issueListPersistence,
  mergeIssueListPage,
  type IssueListTarget,
} from "./issues.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";

describe("issue comment drafts", () => {
  it.each([true, false])(
    "discards drafts when removing an environment (late send succeeded: %s)",
    (sent) => {
      const registry = AtomRegistry.make();
      const environmentId = EnvironmentId.make("local");
      const otherEnvironmentId = EnvironmentId.make("local:other");
      const firstUrl = "https://example.atlassian.net/browse/SUP-12";
      const draft = issueCommentDraftAtom(environmentId, firstUrl);
      const otherIssue = issueCommentDraftAtom(
        environmentId,
        "https://example.atlassian.net/browse/SUP-13",
      );
      const otherEnvironment = issueCommentDraftAtom(otherEnvironmentId, firstUrl);
      try {
        editIssueCommentDraft(registry, draft, { body: "Original reply" });
        editIssueCommentDraft(registry, otherIssue, { body: "Another issue" });
        editIssueCommentDraft(registry, otherEnvironment, { body: "Another environment" });
        const oldPost = beginIssueCommentPost(registry, draft)!;

        clearIssueCommentDraftsEnvironment(registry, environmentId);

        expect(registry.get(draft)).toEqual({ body: "", posting: false });
        expect(registry.get(otherIssue).body).toBe("");
        expect(registry.get(otherEnvironment).body).toBe("Another environment");

        editIssueCommentDraft(registry, draft, { body: "New reply after re-pairing" });
        const newPost = beginIssueCommentPost(registry, draft);
        finishIssueCommentPost(registry, draft, oldPost, sent);

        expect(registry.get(draft)).toBe(newPost);
      } finally {
        registry.dispose();
      }
    },
  );
});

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

  it("keys rows case-insensitively by host and scope, exactly by key", () => {
    expect(issueEntryKey(entry({ key: "1", host: "GitHub.com", scope: "Acme/App" }))).toBe(
      issueEntryKey(entry({ key: "1" })),
    );
    expect(issueEntryKey(entry({ key: "ENG-1" }))).not.toBe(issueEntryKey(entry({ key: "eng-1" })));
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
  it("keeps older pages through a failed refresh", async () => {
    const loaded = AsyncResult.success({ comments: [comment("newest")], commentsCursor: "first" });
    const detail =
      Atom.make<AsyncResult.AsyncResult<Pick<IssueDetail, "comments" | "commentsCursor">, string>>(
        loaded,
      );
    const pager = createIssueCommentPager(detail);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(pager.view);
    try {
      await pager.loadOlder(registry, async () =>
        AsyncResult.success({ comments: [comment("older")], nextCursor: null }),
      );
      await pager.refresh(registry, async () => {
        registry.set(detail, AsyncResult.waiting(loaded));
        registry.set(
          detail,
          AsyncResult.failure(Cause.fail("rate limited"), { previousSuccess: Option.some(loaded) }),
        );
      });
      expect(registry.get(pager.view).comments.map(({ id }) => id)).toEqual(["older", "newest"]);
    } finally {
      unmount();
      registry.dispose();
    }
  });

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

  it("does not count a retry after a failure as a first load, unless another list is on its first", () => {
    const initial = (): AsyncResult.AsyncResult<IssueListResult, string> =>
      AsyncResult.initial(true);
    const results = { retried: Atom.make(initial()), other: Atom.make(initial()) };
    const listings = createMergedIssueListAtoms(
      {
        list: (target) => (target.environmentId === "retried" ? results.retried : results.other),
        refreshList: () => {},
      },
      (cause) => String(Cause.squash(cause)),
    );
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
