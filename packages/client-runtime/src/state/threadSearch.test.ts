import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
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
  threadTitleMatchesQuery,
  visibleThreadSearch,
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
    archivedMatches: [],
    archivedThreads: [],
    hasMore: false,
  });
  expect(threadSearchMatchKey(state.matches[0]!)).toBe('["env-a","thread-a"]');
  // With no environment answering, an empty result must not read as "no matches".
  expect(registry.get(searchAtom(makeThreadSearchKey([envB], "needle")))).toEqual({
    matches: [],
    isLoading: false,
    failed: true,
    rows: [],
    archivedMatches: [],
    archivedThreads: [],
    hasMore: false,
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
  expect(inputs).toEqual([
    [envB, { query: "needle", includeSubagents: true, includeCommands: true }],
  ]);
  inputs.length = 0;
  // Message hits stay in the caller's projects without an older settled cut too.
  registry.get(search.results(makeThreadSearchKey([envB], "needle", scope)));
  expect(inputs).toEqual([
    [
      envB,
      { query: "needle", projectIds: [projectB], includeSubagents: true, includeCommands: true },
    ],
  ]);

  registry.dispose();
});

it("asks only environments that cut their results for the rest, showing the cut ones meanwhile", () => {
  const inputs: Array<readonly [EnvironmentId, OrchestrationV2SearchThreadsInput]> = [];
  const match = (id: string) => ({
    threadId: ThreadId.make(id),
    projectId: ProjectId.make("project"),
    source: "user" as const,
    snippet: "needle",
    messageCreatedAt: null,
  });
  const rest = Atom.make<AsyncResult.AsyncResult<OrchestrationV2SearchThreadsResult, Error>>(
    AsyncResult.initial(true),
  );
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId, input) => {
      inputs.push([environmentId, input]);
      if (input.expanded === true) return rest;
      return Atom.make(
        AsyncResult.success(
          environmentId === envA
            ? { matches: [match("first")], hasMore: true }
            : { matches: [match("other")] },
        ),
      );
    },
    labelPrefix: "test:thread-search-expanded",
  });
  const registry = AtomRegistry.make();
  const ids = (state: { readonly matches: ReadonlyArray<{ readonly threadId: ThreadId }> }) =>
    state.matches.map(({ threadId }) => threadId);

  const cut = registry.get(search.results(makeThreadSearchKey([envA, envB], "needle")));
  expect([ids(cut), cut.hasMore, cut.isLoading]).toEqual([["first", "other"], true, false]);
  expect(inputs.some(([, input]) => input.expanded === true)).toBe(false);

  const expanded = search.results(makeThreadSearchKey([envA, envB], "needle", { expanded: true }));
  const release = registry.mount(expanded);
  const waiting = registry.get(expanded);
  expect([ids(waiting), waiting.isLoading]).toEqual([["first", "other"], true]);
  registry.set(rest, AsyncResult.success({ matches: [match("first"), match("second")] }));
  const whole = registry.get(expanded);
  expect([ids(whole), whole.hasMore, whole.isLoading]).toEqual([
    ["first", "second", "other"],
    false,
    false,
  ]);
  const wider = inputs.filter(([, input]) => input.expanded === true);
  expect(new Set(wider.map(([environmentId]) => environmentId))).toEqual(new Set([envA]));
  expect(wider[0]?.[1]).toEqual({
    query: "needle",
    includeSubagents: true,
    includeCommands: true,
    expanded: true,
  });

  release();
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
  const contentKeys = (...ids: ReadonlyArray<string>) =>
    new Set(
      ids.map((id) => threadSearchMatchKey({ environmentId: envA, threadId: ThreadId.make(id) })),
    );

  it("ranks word matches by recent use, then lists message matches once", () => {
    expect(searchThreadList(threads, "work", contentKeys("thread-1", "thread-2"), now)).toEqual({
      titleMatches: [threads[0], threads[2], threads[3]],
      contentMatches: [threads[1]],
      titlesCut: false,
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
    expect(result.titlesCut).toBe(true);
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
    expect(inputs).toEqual([
      [
        envA,
        {
          query: "compaction",
          projectIds: [projA, projB],
          includeSubagents: true,
          includeCommands: true,
        },
      ],
    ]);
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

it("gates archived search on server capability and keeps archived threads out of rows", () => {
  const inputs: Array<readonly [EnvironmentId, OrchestrationV2SearchThreadsInput]> = [];
  const stamp = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
  const archivedShell = {
    id: ThreadId.make("thread-archived"),
    projectId: ProjectId.make("project-a"),
    title: "Deploy release notes",
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-archived"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    status: "idle",
    latestUserMessageAt: stamp,
    pendingRuntimeRequest: null,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: stamp,
    updatedAt: stamp,
    archivedAt: stamp,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
  } as unknown as OrchestrationV2ThreadShell;
  const archivedMatch = {
    threadId: archivedShell.id,
    projectId: archivedShell.projectId,
    source: "assistant" as const,
    snippet: "https://deploy.example.com/release-notes",
    messageCreatedAt: "2026-10-04T00:00:00.000Z",
  };
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId, input) => {
      inputs.push([environmentId, input]);
      return Atom.make(
        AsyncResult.success({
          matches: [],
          ...(input.includeArchived === true
            ? { archivedMatches: [archivedMatch], archivedThreads: [archivedShell] }
            : {}),
          ...(input.archivedOnly === true ? { matches: [archivedMatch] } : {}),
        }),
      );
    },
    supportsArchivedSearch: (environmentId) => Atom.make(environmentId === envA),
    labelPrefix: "test:thread-search-archived",
  });
  const registry = AtomRegistry.make();
  try {
    // includeArchived sends the flag only to capable servers and never leaks into rows.
    const combined = registry.get(
      search.results(
        makeThreadSearchKey([envA, envB], "release-notes", {
          includeArchived: true,
          environmentLabels: { [envA]: "Home", [envB]: "Legacy" },
        }),
      ),
    );
    expect(inputs).toEqual([
      [
        envA,
        {
          query: "release-notes",
          includeArchived: true,
          includeSubagents: true,
          includeCommands: true,
          environmentLabel: "Home",
        },
      ],
      [envB, { query: "release-notes", includeSubagents: true, includeCommands: true }],
    ]);
    expect(combined.rows).toEqual([]);
    expect(combined.archivedMatches).toEqual([{ ...archivedMatch, environmentId: envA }]);
    expect(combined.archivedThreads.map((thread) => thread.id)).toEqual([archivedShell.id]);

    // Two-character queries ask capable servers for archived titles only.
    inputs.length = 0;
    registry.get(
      search.results(
        makeThreadSearchKey([envA, envB], "ui", {
          includeArchived: true,
          environmentLabels: { [envA]: "Home" },
        }),
      ),
    );
    expect(inputs).toEqual([
      [
        envA,
        {
          query: "ui",
          titlesOnly: true,
          includeArchived: true,
          environmentLabel: "Home",
        },
      ],
    ]);

    // archivedOnly skips unsupported environments and omits olderSettledBefore.
    inputs.length = 0;
    const onlyArchived = registry.get(
      search.results(makeThreadSearchKey([envA, envB], "release-notes", { archivedOnly: true })),
    );
    expect(inputs).toEqual([
      [
        envA,
        {
          query: "release-notes",
          archivedOnly: true,
          includeSubagents: true,
          includeCommands: true,
        },
      ],
    ]);
    expect(onlyArchived.matches).toEqual([{ ...archivedMatch, environmentId: envA }]);
    expect(onlyArchived.rows).toEqual([]);
  } finally {
    registry.dispose();
  }
});

it("excludes archived threads and matches hidden by hiddenThreadTags", () => {
  const stamp = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
  const makeArchivedShell = (id: string, tags: ReadonlyArray<string>) =>
    ({
      id: ThreadId.make(id),
      projectId: ProjectId.make("project-a"),
      title: `Archived ${id}`,
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      tags,
      lineage: {
        rootThreadId: ThreadId.make(id),
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: null,
      status: "idle",
      latestUserMessageAt: stamp,
      pendingRuntimeRequest: null,
      hasActionableProposedPlan: false,
      itemCount: 1,
      visibleItemCount: 1,
      createdAt: stamp,
      updatedAt: stamp,
      archivedAt: stamp,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    }) as unknown as OrchestrationV2ThreadShell;
  const hiddenShell = makeArchivedShell("hidden-1", ["private"]);
  const visibleShell = makeArchivedShell("visible-1", ["public"]);
  const makeMatch = (shell: OrchestrationV2ThreadShell) => ({
    threadId: shell.id,
    projectId: shell.projectId,
    source: "assistant" as const,
    snippet: "https://deploy.example.com/release-notes",
    messageCreatedAt: "2026-10-04T00:00:00.000Z",
  });
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: () =>
      Atom.make(
        AsyncResult.success({
          matches: [],
          archivedThreads: [hiddenShell, visibleShell],
          archivedMatches: [makeMatch(hiddenShell), makeMatch(visibleShell)],
        }),
      ),
    supportsArchivedSearch: () => Atom.make(true),
    archivedTagFilter: {
      hiddenThreadTagsAtom: () => Atom.make(["private"]),
      hiddenThreadKeysAtom: Atom.make(new Set<string>()),
      liveThreadRefsAtom: Atom.make([]),
      anyEnvironmentHidingAtom: Atom.make(true),
    },
    labelPrefix: "test:thread-search-archived-tags",
  });
  const registry = AtomRegistry.make();
  try {
    const state = registry.get(
      search.results(makeThreadSearchKey([envA], "release-notes", { includeArchived: true })),
    );
    expect(state.archivedThreads.map((thread) => thread.id)).toEqual([visibleShell.id]);
    expect(state.archivedMatches.map((match) => match.threadId)).toEqual([visibleShell.id]);
  } finally {
    registry.dispose();
  }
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

it("clears previous search results when scopeKey changes even for the same query", () => {
  const previous = {
    scopeKey: makeThreadSearchKey([envA], "", {
      projectIdsByEnvironment: { [envA]: [ProjectId.make("proj-a")] },
    }),
    query: "brilho",
    matches: [
      {
        environmentId: envA,
        threadId: ThreadId.make("thread-a"),
        projectId: ProjectId.make("proj-a"),
        source: "assistant" as const,
        snippet: "menos brilho na face",
        messageCreatedAt: "2026-10-04T00:00:00.000Z",
      },
    ],
  };
  expect(visibleThreadSearch("brilho ", null, previous, previous.scopeKey)).toBe(previous);
  const nextScopeKey = makeThreadSearchKey([envA], "", {
    projectIdsByEnvironment: { [envA]: [ProjectId.make("proj-b")] },
  });
  expect(visibleThreadSearch("brilho", null, previous, nextScopeKey)).toMatchObject({
    query: "",
    matches: [],
  });
});
