import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2SearchThreadsInput,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationSearchThreadsResult } from "@t3tools/contracts/threadSearch";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";
import { searchThreadList } from "./threadList.ts";
import {
  createThreadSearchResultsAtomFamily,
  makeThreadOpenLedger,
  filterSearchableThreads,
  groupProjectIdsByEnvironment,
  makeThreadSearchKey,
  leadFor,
  nextShownOrder,
  type ShownOrder,
  threadSearchMatchKey,
  threadTitleMatchesQuery,
} from "./threadSearch.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

it("matches thread titles regardless of accents and case, like the server search", () => {
  expect(threadTitleMatchesQuery("Résumé draft", "resume")).toBe(true);
  expect(threadTitleMatchesQuery("Resume draft", " RÉSUMÉ ")).toBe(true);
  expect(threadTitleMatchesQuery("Cafe\u0301 menu", "café")).toBe(true);
  expect(threadTitleMatchesQuery("Anything", "")).toBe(true);
  expect(threadTitleMatchesQuery("Résumé draft", "invoice")).toBe(false);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", "fix scroll")).toBe(true);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", "sidebar  fix")).toBe(true);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", '"mobile  sidebar"')).toBe(true);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", '"fix scroll"')).toBe(false);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", "fix invoice")).toBe(false);
  expect(threadTitleMatchesQuery("Julius\u2019s PR", "julius's")).toBe(true);

  const toLocaleLowerCase = String.prototype.toLocaleLowerCase;
  String.prototype.toLocaleLowerCase = function () {
    return toLocaleLowerCase.call(this, "tr");
  };
  try {
    expect(threadTitleMatchesQuery("İstanbul trip", "istanbul")).toBe(true);
  } finally {
    String.prototype.toLocaleLowerCase = toLocaleLowerCase;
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
  const messageMatches = (...ids: ReadonlyArray<string>) =>
    new Map(
      ids.map((id) => [
        threadSearchMatchKey({ environmentId: envA, threadId: ThreadId.make(id) }),
        {},
      ]),
    );

  it("ranks word matches by recent use, then lists message matches once", () => {
    expect(searchThreadList(threads, "work", messageMatches("thread-1", "thread-2"), now)).toEqual({
      results: [threads[0], threads[2], threads[3], threads[1]],
      contentMatches: [threads[1]],
    });
  });

  it("raises the leading match without dropping it or moving it down", () => {
    const search = (query: string, projects: Record<string, string>, lead: string) =>
      searchThreadList(
        threads.filter((thread) => thread.id in projects),
        query,
        new Map([
          [
            threadSearchMatchKey({ environmentId: envA, threadId: ThreadId.make(lead) }),
            { leads: true },
          ],
        ]),
        now,
        { projectTitleOf: (thread) => projects[thread.id] },
      ).results.map((thread) => thread.id);

    expect(search("redis", { "thread-1": "redis", "thread-2": "ops" }, "thread-2")).toEqual([
      "thread-2",
      "thread-1",
    ]);
    // Its own project name is a typo away and nothing else matches.
    expect(search("redis", { "thread-2": "redist" }, "thread-2")).toEqual(["thread-2"]);
    // Already above the only thread matched by name.
    expect(search("providrs", { "thread-2": "ops", "thread-3": "providrs" }, "thread-2")).toEqual([
      "thread-2",
      "thread-3",
    ]);
  });

  it("matches project titles and environment labels when provided", () => {
    const multiEnvThreads = [
      searchThread("thread-local", "Fix auth", "2026-10-20T00:00:00.000Z"),
      {
        ...searchThread("thread-remote", "Fix auth", "2026-10-20T00:00:00.000Z"),
        environmentId: envB,
      },
    ];
    const result = searchThreadList(multiEnvThreads, "beebox auth", new Map(), now, {
      projectTitleOf: () => "t3code",
      environmentLabelOf: (thread) => (thread.environmentId === envB ? "BeeBox" : "MacBook"),
    });
    expect(result.results.map((thread) => thread.id)).toEqual(["thread-remote"]);
  });

  it("keeps message matches visible when titleLimit trims overflow title matches", () => {
    const result = searchThreadList(threads, "work", messageMatches("thread-4", "thread-2"), now, {
      titleLimit: 1,
    });
    expect(result.results.map((thread) => thread.id)).toEqual(["thread-1", "thread-4", "thread-2"]);
    expect(result.contentMatches.map((thread) => thread.id)).toEqual(["thread-4", "thread-2"]);
  });
});

it("filters out subagents, remote delegates, side chats, workflow steps, archived, and departed threads", () => {
  const listedLineage = {
    rootThreadId: ThreadId.make("root"),
    parentThreadId: null,
    relationshipToParent: null,
  } as const;
  const rows = [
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
    { id: "stale-copy", archivedAt: null, lineage: listedLineage },
    {
      id: "moved-here",
      archivedAt: null,
      lineage: listedLineage,
      movedFrom: { environmentId: envA, threadId: ThreadId.make("stale-copy") },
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
  const threads = rows.map((row) => ({
    ...row,
    id: ThreadId.make(row.id),
    environmentId: row.id === "moved-here" ? envB : envA,
  }));
  expect(filterSearchableThreads(threads).map((thread) => thread.id)).toEqual(["ok", "moved-here"]);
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

it("keeps recent local opens while older search results fall back to server order", () => {
  const thread = {
    environmentId: envA,
    id: ThreadId.make("first"),
    title: "First",
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    opens: null,
  };
  const ledger = makeThreadOpenLedger();
  ledger.claim(envA, thread.id, 1);
  ledger.claim(envA, "second", 2);
  for (let i = 3; i <= 1_024; i++) ledger.claim(envA, String(i), i);
  ledger.claim(envA, thread.id, 1_025);
  ledger.claim(envA, "latest", 1_026);
  expect(ledger.subject(thread, null).opens?.openedAt).toBe(1_025);
  expect(ledger.subject({ ...thread, id: ThreadId.make("second") }, null).opens).toBeNull();
});

it("holds the leading match once locked, and never adds one above rows the user moved into", () => {
  const canLead = (key: string) => key !== "weak";
  const next = (previous: ShownOrder | null, query: string, ranked: string[], locked: boolean) =>
    nextShownOrder(previous, query, ranked, 10, { locked, canLead });

  const fast = next(null, "acme", ["weak", "a"], false);
  expect(fast.lead).toBe("a");
  expect(next(fast, "acme", ["b", "a"], false).lead).toBe("b");
  expect(next(fast, "acme", ["b", "a"], true).lead).toBe("a");
  const none = next(null, "acme", ["weak"], false);
  expect(next(none, "acme", ["b", "weak"], true).lead).toBeNull();

  // A longer query hides it at once, and results that arrive after the user moved bring none back.
  expect(leadFor(fast, "acme ")).toBe("a");
  expect(leadFor(fast, "acmel")).toBeNull();
  expect(next(fast, "acmel", ["a"], true).lead).toBeNull();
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

it("rebuilds only the opened thread's subject after a local open", () => {
  const ledger = makeThreadOpenLedger();
  const shell = (id: string) => ({
    environmentId: envA,
    id: ThreadId.make(id),
    title: id,
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    opens: null,
    projectId: ProjectId.make("proj-active"),
  });
  const a = shell("thread-a");
  const b = shell("thread-b");
  const subjectA = ledger.subject(a, "App");
  const subjectB = ledger.subject(b, "App");

  ledger.claim(envA, b.id, 1_000);

  expect(ledger.subject(a, "App")).toBe(subjectA);
  expect(ledger.subject(b, "App")).not.toBe(subjectB);
  expect(ledger.recency(b)).not.toEqual(ledger.recency(a));
});
