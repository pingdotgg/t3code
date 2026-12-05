import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { searchThreadList } from "./threadList.ts";

import {
  createThreadSearchResultsAtomFamily,
  makeThreadOpenLedger,
  filterSearchableThreads,
  groupProjectIdsByEnvironment,
  makeThreadSearchKey,
  nextShownOrder,
  threadSearchMatchKey,
  visibleThreadSearch,
} from "./threadSearch.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

it("creates keys without array methods unavailable in Hermes", () => {
  const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
  Reflect.deleteProperty(Array.prototype, "toSorted");

  try {
    expect(makeThreadSearchKey([envB, envA], "needle")).toBe('[["env-a","env-b"],"needle"]');
  } finally {
    if (descriptor !== undefined) {
      Reflect.defineProperty(Array.prototype, "toSorted", descriptor);
    }
  }
});

it("encodes scoped thread keys without delimiter collisions", () => {
  const first = threadSearchMatchKey({
    environmentId: EnvironmentId.make("env\u0000thread"),
    threadId: ThreadId.make("id"),
  });
  const second = threadSearchMatchKey({
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make("thread\u0000id"),
  });

  expect(first).not.toBe(second);
});

it("ignores invalid search keys", () => {
  let searchCount = 0;
  const searchAtom = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: () => {
      searchCount += 1;
      return Atom.make(AsyncResult.success({ matches: [] }));
    },
    labelPrefix: "test:thread-search",
  }).results;
  const registry = AtomRegistry.make();

  try {
    const state = registry.get(searchAtom(makeThreadSearchKey([envA], "a".repeat(201))));
    const malformedState = registry.get(searchAtom("not json{{"));

    expect(state).toEqual({ matches: [], isLoading: false, failed: false, rows: [] });
    expect(malformedState).toEqual({ matches: [], isLoading: false, failed: false, rows: [] });
    expect(searchCount).toBe(0);
  } finally {
    registry.dispose();
  }
});

it("merges successful environments, and reports a failure only when none answered", () => {
  const result: OrchestrationSearchThreadsResult = {
    matches: [
      {
        threadId: ThreadId.make("thread-a"),
        projectId: ProjectId.make("project-a"),
        source: "user",
        snippet: "needle",
        messageCreatedAt: "2026-07-30T00:00:00.000Z",
      },
    ],
  };
  const searchAtom = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId) =>
      environmentId === envA
        ? Atom.make(AsyncResult.success(result))
        : Atom.make(
            AsyncResult.failure<OrchestrationSearchThreadsResult, Error>(
              Cause.fail(new Error("unsupported rpc")),
            ),
          ),
    labelPrefix: "test:thread-search",
  }).results;
  const registry = AtomRegistry.make();

  const state = registry.get(searchAtom(makeThreadSearchKey([envB, envA], "needle")));
  expect(state).toEqual({
    matches: [{ ...result.matches[0], environmentId: envA }],
    isLoading: false,
    failed: false,
    rows: [],
  });
  expect(threadSearchMatchKey(state.matches[0]!)).toBe('["env-a","thread-a"]');
  // With no environment answering, an empty result must not read as "no matches".
  expect(registry.get(searchAtom(makeThreadSearchKey([envB], "needle")))).toEqual({
    matches: [],
    isLoading: false,
    failed: true,
    rows: [],
  });

  registry.dispose();
});

it("asks environments that omit older settled threads for their rows, with the caller's scope", () => {
  const inputs: Array<readonly [EnvironmentId, OrchestrationV2SearchThreadsInput]> = [];
  const row = { id: ThreadId.make("thread-old") } as OrchestrationV2ThreadShell;
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId, input) => {
      inputs.push([environmentId, input]);
      return Atom.make(AsyncResult.success({ matches: [], snapshotSequence: 9, threads: [row] }));
    },
    olderSettledBefore: (environmentId) =>
      Atom.make(environmentId === envA ? "2026-10-01T00:00:00.000Z" : null),
    labelPrefix: "test:thread-search",
  });
  const registry = AtomRegistry.make();
  const projectA = ProjectId.make("project-a");
  const projectB = ProjectId.make("project-b");
  const scope = {
    projectIdsByEnvironment: { [envA]: [projectA], [envB]: [projectB] },
    environmentLabels: { [envA]: "Laptop" },
  };

  // Too short to match messages: only the environment with older rows is asked, for titles.
  const key = makeThreadSearchKey([envA, envB], "ui", scope);
  expect(registry.get(search.results(key)).rows).toEqual([
    { environmentId: envA, read: { snapshotSequence: 9, threads: [row] } },
  ]);
  expect(registry.get(search.rows(key, envA))).toEqual([{ snapshotSequence: 9, threads: [row] }]);
  expect(inputs).toEqual([
    [
      envA,
      {
        query: "ui",
        olderSettledBefore: "2026-10-01T00:00:00.000Z",
        projectIds: [projectA],
        environmentLabel: "Laptop",
        titlesOnly: true,
      },
    ],
  ]);
  inputs.length = 0;
  registry.get(search.results(makeThreadSearchKey([envB], "needle")));
  expect(inputs).toEqual([[envB, { query: "needle" }]]);
  inputs.length = 0;
  // Message hits stay in the caller's projects without an older settled cut too.
  registry.get(search.results(makeThreadSearchKey([envB], "needle", scope)));
  expect(inputs).toEqual([[envB, { query: "needle", projectIds: [projectB] }]]);

  registry.dispose();
});

it("keeps the previous results visible only while a refined or widened query is pending", () => {
  const previous = {
    query: "websock",
    matches: [
      {
        environmentId: envA,
        threadId: ThreadId.make("thread-a"),
        projectId: ProjectId.make("project-a"),
        source: "user" as const,
        snippet: "websocket reconnect",
        messageCreatedAt: null,
      },
    ],
  };
  expect(visibleThreadSearch("websocke", null, previous)).toBe(previous);
  expect(visibleThreadSearch("webso", null, previous)).toBe(previous);
  expect(visibleThreadSearch("billing", null, previous)).toEqual({ query: "", matches: [] });
  const ready = { query: "websocke", matches: [] };
  expect(visibleThreadSearch("websocke", ready, previous)).toBe(ready);
});

it("ranks recent threads by this client's own latest open", () => {
  const opens = makeThreadOpenLedger();
  const thread = {
    environmentId: envA,
    id: ThreadId.make("thread-local"),
    title: "Local",
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    opens: { openedAt: 1_000, score: 1, picks: [] },
  };
  opens.claim(envA, "thread-local", 5_000);
  expect(opens.subject(thread, null).opens).toEqual({
    openedAt: 5_000,
    scoredAt: 1_000,
    score: 1,
    picks: [],
  });
  // Also when the server has no record of opens, as an older server would not.
  opens.claim(envA, "thread-unrecorded", 6_000);
  expect(
    opens.subject({ ...thread, id: ThreadId.make("thread-unrecorded"), opens: null }, null).opens,
  ).toEqual({ openedAt: 6_000, score: 1, picks: [] });
  // A subject built before the open does not hide it.
  opens.claim(envA, "thread-local", 7_000);
  expect(opens.subject(thread, null).opens?.openedAt).toBe(7_000);
  expect(opens.subject(thread, "Project").projectTitle).toBe("Project");
});

it("counts recency from what the user wrote, else from when the thread began", () => {
  const opens = makeThreadOpenLedger();
  const thread = {
    environmentId: envA,
    id: ThreadId.make("thread-agent"),
    title: "Launched by an agent",
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-20T00:00:00.000Z",
    latestUserMessageAt: "2026-10-20T00:00:00.000Z",
    opens: null,
  };
  expect(opens.subject({ ...thread, latestUserAuthoredMessageAt: null }, null).activityAt).toBe(
    Date.parse("2026-10-01T00:00:00.000Z"),
  );
  expect(
    opens.subject({ ...thread, latestUserAuthoredMessageAt: "2026-10-05T00:00:00.000Z" }, null)
      .activityAt,
  ).toBe(Date.parse("2026-10-05T00:00:00.000Z"));
  // An older server omits the field.
  expect(opens.subject(thread, null).activityAt).toBe(Date.parse("2026-10-20T00:00:00.000Z"));
});

it("keeps shown message rows in place and leaves room for a slower environment", () => {
  // The fast environment answers first and fills the limit.
  const fast = Array.from({ length: 12 }, (_, index) => `a${index}`);
  const first = nextShownOrder(null, "rust", fast, 10);
  expect(first.keys.slice(0, first.shown)).toEqual(fast.slice(0, 10));
  // The slow one's matches rank first: shown rows hold, and its best few come next.
  const slow = ["b0", "b1", "b2", "b3"];
  const second = nextShownOrder(first, "rust", [...slow, ...fast], 10);
  expect(second.keys.slice(0, second.shown)).toEqual([...fast.slice(0, 10), "b0", "b1", "b2"]);
  // Nothing new: nothing moves and nothing grows.
  expect(nextShownOrder(second, "rust", [...slow, ...fast], 10)).toBe(second);
  // A third environment gets no more room past the limit.
  const third = nextShownOrder(second, "rust", ["c0", ...slow, ...fast], 10);
  expect(third.shown).toBe(13);
  expect(third.keys.slice(0, 13)).toEqual(second.keys.slice(0, 13));
  // A new query starts from its own ranking.
  expect(nextShownOrder(second, "rusty", ["b0"], 10).keys).toEqual(["b0"]);
});

it("dedupes repeated opens of the open thread but sends a switch back within ten minutes", () => {
  const opens = makeThreadOpenLedger();
  const minute = 60_000;
  expect(opens.claim(envA, "thread-open", 0)).toBe(true);
  expect(opens.claim(envA, "thread-open", 9 * minute)).toBe(false);
  expect(opens.claim(envB, "thread-open", 9 * minute)).toBe(true);
  expect(opens.claim(envA, "thread-open", 9 * minute + 1_000)).toBe(true);
  opens.release(envA, "thread-open");
  expect(opens.claim(envA, "thread-open", 9 * minute + 2_000)).toBe(true);
  expect(opens.claim(envA, "thread-open", 20 * minute)).toBe(true);
});

describe("searchThreadList", () => {
  const searchThread = (id: string, title: string, latestUserMessageAt: string) => ({
    environmentId: envA,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: latestUserMessageAt,
    latestUserMessageAt,
    opens: null,
  });
  const threads = [
    searchThread("thread-1", "Fix workspace search", "2026-10-20T00:00:00.000Z"),
    searchThread("thread-2", "Review providers", "2026-10-22T00:00:00.000Z"),
    searchThread("thread-3", "WORKTREE cleanup", "2026-09-01T00:00:00.000Z"),
    searchThread("thread-4", "Homework notes", "2026-10-22T00:00:00.000Z"),
  ];
  const now = Date.parse("2026-10-23T00:00:00.000Z");
  const contentKeys = (...ids: ReadonlyArray<string>) =>
    new Set(
      ids.map((id) => threadSearchMatchKey({ environmentId: envA, threadId: ThreadId.make(id) })),
    );

  it("ranks word matches by recent use, then lists message matches once", () => {
    expect(searchThreadList(threads, "work", contentKeys("thread-1", "thread-2"), now)).toEqual({
      titleMatches: [threads[0], threads[2], threads[3]],
      contentMatches: [threads[1]],
    });
  });

  it("matches project titles and environment labels when provided", () => {
    const multiEnvThreads = [
      searchThread("thread-local", "Fix auth", "2026-10-20T00:00:00.000Z"),
      {
        ...searchThread("thread-remote", "Fix auth", "2026-10-20T00:00:00.000Z"),
        environmentId: envB,
      },
    ];
    const result = searchThreadList(multiEnvThreads, "beebox auth", new Set(), now, {
      projectTitleOf: () => "t3code",
      environmentLabelOf: (thread) => (thread.environmentId === envB ? "BeeBox" : "MacBook"),
    });
    expect(result.titleMatches.map((thread) => thread.id)).toEqual(["thread-remote"]);
  });

  it("keeps message matches visible when titleLimit trims overflow title matches", () => {
    const result = searchThreadList(threads, "work", contentKeys("thread-4", "thread-2"), now, {
      titleLimit: 1,
    });
    expect(result.titleMatches.map((thread) => thread.id)).toEqual(["thread-1"]);
    expect(result.contentMatches.map((thread) => thread.id)).toEqual(["thread-4", "thread-2"]);
  });
});

it("filters out subagents, remote delegates, side chats, workflow steps, archived, and departed threads", () => {
  const listedLineage = {
    rootThreadId: ThreadId.make("root"),
    parentThreadId: null,
    relationshipToParent: null,
  } as const;
  const threads = [
    { id: "ok", archivedAt: null, lineage: listedLineage },
    { id: "archived", archivedAt: "2026-10-01T00:00:00.000Z", lineage: listedLineage },
    {
      id: "subagent",
      archivedAt: null,
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("root"),
        relationshipToParent: "subagent" as const,
      },
    },
    {
      id: "side-chat",
      archivedAt: null,
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("root"),
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    },
    {
      id: "workflow",
      archivedAt: null,
      lineage: { ...listedLineage, workflowStep: true },
    },
    {
      id: "remote-delegate",
      archivedAt: null,
      lineage: listedLineage,
      delegatedFrom: {
        environmentId: envB,
        threadId: ThreadId.make("parent"),
        title: "Parent",
      },
    },
    {
      id: "departed",
      archivedAt: null,
      lineage: listedLineage,
      handoff: {
        handoffId: "h-1",
        state: "departed" as const,
        environmentId: envB,
        label: "Other",
        threadId: ThreadId.make("continued"),
      },
    },
  ];
  expect(filterSearchableThreads(threads).map((thread) => thread.id)).toEqual(["ok"]);
});

it("skips environments outside projectIdsByEnvironment", () => {
  const envC = EnvironmentId.make("env-c");
  const projA = ProjectId.make("proj-a");
  const projB = ProjectId.make("proj-b");
  const inputs: Array<readonly [EnvironmentId, OrchestrationV2SearchThreadsInput]> = [];
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId, input) => {
      inputs.push([environmentId, input]);
      return Atom.make(AsyncResult.success({ matches: [] }));
    },
    labelPrefix: "test:thread-search-scoped",
  });
  const registry = AtomRegistry.make();

  try {
    const projectIdsByEnvironment = groupProjectIdsByEnvironment([
      { environmentId: envA, projectId: projA },
      { environmentId: envA, projectId: projB },
    ]);
    registry.get(
      search.results(
        makeThreadSearchKey([envA, envB, envC], "compaction", {
          projectIdsByEnvironment,
        }),
      ),
    );
    expect(inputs).toEqual([[envA, { query: "compaction", projectIds: [projA, projB] }]]);
  } finally {
    registry.dispose();
  }
});

it("reranks freely while nextShownOrder is unlocked, then locks on settlement", () => {
  const fast = Array.from({ length: 12 }, (_, index) => `a${index}`);
  const first = nextShownOrder(null, "rust", fast, 10, { locked: false });
  expect(first.keys.slice(0, first.shown)).toEqual(fast.slice(0, 10));

  // While unlocked, slower environments can take top slots instead of being pushed past the limit.
  const slow = ["b0", "b1", "b2", "b3"];
  const unlocked = nextShownOrder(first, "rust", [...slow, ...fast], 10, { locked: false });
  expect(unlocked.keys.slice(0, unlocked.shown)).toEqual([...slow, ...fast.slice(0, 6)]);

  // Unchanged ranking reuses the previous object reference.
  expect(nextShownOrder(unlocked, "rust", [...slow, ...fast], 10, { locked: false })).toBe(
    unlocked,
  );

  // Once locked, shown rows hold their places.
  const locked = nextShownOrder(unlocked, "rust", ["c0", ...slow, ...fast], 10, { locked: true });
  expect(locked.keys.slice(0, 10)).toEqual(unlocked.keys.slice(0, 10));
  expect(locked.keys[10]).toBe("c0");
});

it("marks untouched automated threads and settled/pinned flags in subjects", () => {
  const base = {
    environmentId: envA,
    id: ThreadId.make("thread-flags"),
    title: "Automated run",
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: "2026-10-01T00:05:00.000Z",
    latestUserAuthoredMessageAt: null,
    opens: null,
    projectId: ProjectId.make("proj-active"),
    settledOverride: "settled" as const,
    pinnedAt: "2026-10-02T00:00:00.000Z",
  };
  const subject = makeThreadOpenLedger().subject(base, "App", "Laptop");
  expect(subject.untouchedAutomated).toBe(true);
  expect(subject.settled).toBe(true);
  expect(subject.pinned).toBe(true);

  // An empty brand-new thread or a human-authored thread is not marked untouched automated.
  expect(
    makeThreadOpenLedger().subject({ ...base, latestUserMessageAt: null }, "App", "Laptop")
      .untouchedAutomated,
  ).toBeUndefined();
  expect(
    makeThreadOpenLedger().subject(
      { ...base, latestUserAuthoredMessageAt: "2026-10-01T00:05:00.000Z" },
      "App",
      "Laptop",
    ).untouchedAutomated,
  ).toBeUndefined();
});
