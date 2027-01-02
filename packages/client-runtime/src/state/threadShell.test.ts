import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadFamily,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { EnvironmentShellState } from "./shell.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { presentThreadShell } from "./models.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";
import { canSnooze, effectiveSnoozed } from "./threadSettled.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { filterVisibleThreadListThreads } from "./threadList.ts";
import { filterSearchableThreads } from "./threadSearch.ts";
import { resolveThreadListRowStatus, resolveThreadListStatus } from "./threadStatus.ts";
import {
  createCaptainRequestAtoms,
  createCaptainShowsRoleAtom,
  pickCaptainRequest,
} from "./captain.ts";
import { createEnvironmentProjectAtoms } from "./projectEntities.ts";
import { threadKey } from "./entities.ts";
import type { PendingThreadRequests } from "./threadRequests.ts";
import {
  childThreadInputsTitle,
  createEnvironmentThreadShellAtoms,
  quietThreadShellList,
  resolveListedAncestorThreadRef,
} from "./threadShell.ts";

const environmentId = EnvironmentId.make("environment-v2");
const remoteEnvironmentId = EnvironmentId.make("remote-environment-v2");
const otherProjectId = ProjectId.make("other-project");

function makeHarness(environmentIds: ReadonlyArray<EnvironmentId> = [environmentId]) {
  const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase>("connected"),
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(v2ShellSnapshot),
  );
  const shellStateAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<Pick<EnvironmentShellState, "status" | "removedAt">>({
      status: "live",
      removedAt: new Map(),
    }),
  );
  const familyAtom = Atom.family((_key: string) =>
    Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily, unknown>>(AsyncResult.initial()),
  );
  const threadFamilyAtom = (familyEnvironmentId: EnvironmentId, threadId: ThreadId) =>
    familyAtom(JSON.stringify([familyEnvironmentId, threadId]));
  const threadGroupsEnabledAtom = Atom.family((_environmentId: EnvironmentId) => Atom.make(true));
  const hiddenThreadTagsAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<string> | null>(null),
  );
  const hiddenThreadTagsUnreadAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(false),
  );
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map(
      environmentIds.map((id) => [
        id,
        {
          target: new PrimaryConnectionTarget({
            environmentId: id,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  });
  return {
    registry: AtomRegistry.make(),
    snapshotAtom,
    catalogValueAtom,
    connectionPhaseAtom,
    shellStateAtom,
    threadFamilyAtom,
    threadGroupsEnabledAtom,
    hiddenThreadTagsAtom,
    hiddenThreadTagsUnreadAtom,
    threads: createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom,
      connectionPhaseAtom,
      shellStateAtom,
      threadFamilyAtom,
      hiddenThreadTagsAtom,
      hiddenThreadTagsUnreadAtom,
      threadGroupsEnabledAtom,
    }),
  };
}

describe("v2 thread shell lists", () => {
  it("reads a machine's threads as ungrouped while its Thread groups setting is off", () => {
    const { registry, threads, snapshotAtom, threadGroupsEnabledAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const group = { id: "launch", name: "Launch week" };
    for (const id of [environmentId, remoteEnvironmentId]) {
      registry.set(snapshotAtom(id), {
        ...v2ShellSnapshot,
        threads: [{ ...v2ThreadShell, group }],
      });
    }
    const remoteRef = { environmentId: remoteEnvironmentId, threadId: v2ThreadShell.id };
    const groups = () =>
      registry.get(threads.threadShellsAtom).map((thread) => thread.group ?? null);

    registry.set(threadGroupsEnabledAtom(remoteEnvironmentId), false);
    expect(groups()).toEqual([group, null]);
    expect(registry.get(threads.threadShellAtom(remoteRef))?.group ?? null).toBeNull();

    registry.set(threadGroupsEnabledAtom(remoteEnvironmentId), true);
    expect(groups()).toEqual([group, group]);
  });

  it("lists no thread that a config not read yet could hide, without calling it hidden", () => {
    const { registry, threads, snapshotAtom, hiddenThreadTagsAtom, hiddenThreadTagsUnreadAtom } =
      makeHarness([environmentId, remoteEnvironmentId]);
    const row = (id: string, fields: Partial<OrchestrationV2ThreadShell> = {}) => ({
      ...v2ThreadShell,
      id: ThreadId.make(id),
      ...fields,
    });
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [row("plain"), row("private", { tags: ["private"] })],
    });
    // Its parent is settled or archived, so no shell says whether that one is hidden.
    const delegatedFrom = { environmentId, threadId: ThreadId.make("unlisted"), title: "Parent" };
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [row("delegated", { delegatedFrom })],
    });
    const listed = () =>
      registry.get(threads.navigationThreadShellsAtom).map((thread) => thread.id as string);
    registry.mount(threads.navigationThreadShellsAtom);

    registry.set(hiddenThreadTagsUnreadAtom(environmentId), true);
    expect(listed()).toEqual(["plain"]);
    expect(registry.get(threads.hiddenThreadKeysAtom).size).toBe(0);

    registry.set(hiddenThreadTagsUnreadAtom(environmentId), false);
    expect(listed()).toEqual(["plain", "private", "delegated"]);
    registry.set(hiddenThreadTagsAtom(environmentId), ["private"]);
    expect(listed()).toEqual(["plain"]);
  });

  it("hides a moved thread's copy only once its continuation is known to be archived or deleted", () => {
    const { registry, threads, snapshotAtom, shellStateAtom, threadFamilyAtom, catalogValueAtom } =
      makeHarness([environmentId, remoteEnvironmentId]);
    const continuationId = ThreadId.make("thread-continues");
    const copy: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("thread-left-behind"),
      handoff: {
        state: "departed",
        handoffId: "handoff-1",
        environmentId: remoteEnvironmentId,
        label: "There",
        threadId: continuationId,
      },
    };
    const continuation = { ...v2ThreadShell, id: continuationId };
    // An unrelated project on the destination has older settled threads cut from its snapshot.
    const destination = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) => ({
      ...v2ShellSnapshot,
      threads,
      olderSettled: {
        before: "2026-01-01T00:00:00.000Z",
        asOfSequence: v2ShellSnapshot.snapshotSequence,
        counts: [{ projectId: otherProjectId, count: 1 }],
      },
    });
    const removal = new Map([[continuationId, 1]]);
    const family = (threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
      registry.set(
        threadFamilyAtom(remoteEnvironmentId, continuationId),
        AsyncResult.success({ snapshotSequence: 1, threads }),
      );
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [copy] });
    registry.set(snapshotAtom(remoteEnvironmentId), destination([continuation]));
    const ids = (atom: Atom.Atom<ReadonlyArray<{ readonly id: string }>>) =>
      registry.get(atom).map((thread) => thread.id);
    const expectListed = (listed: ReadonlyArray<string>) => {
      for (const list of [
        threads.quietThreadShellsAtom,
        threads.visibleThreadShellsAtom,
        threads.navigationThreadShellsAtom,
      ]) {
        expect(ids(list)).toEqual(listed);
      }
    };
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    try {
      // A listed continuation leaves the copy to list-level deduplication, which honours scopes.
      expect(ids(threads.quietThreadShellsAtom)).toEqual([
        "thread-left-behind",
        "thread-continues",
      ]);
      expect(ids(threads.navigationThreadShellsAtom)).toEqual(["thread-continues"]);

      // The live shell removed it, so the copy stays hidden despite the cut.
      registry.set(snapshotAtom(remoteEnvironmentId), destination([]));
      registry.set(shellStateAtom(remoteEnvironmentId), { status: "live", removedAt: removal });
      expectListed([]);
      expect(ids(threads.threadShellsAtom)).toEqual(["thread-left-behind"]);

      // Resyncing, as on every return to the app, keeps the copy hidden.
      registry.set(shellStateAtom(remoteEnvironmentId), {
        status: "synchronizing",
        removedAt: removal,
      });
      expectListed([]);

      // Offline, the destination cannot say, so the copy is reachable again.
      registry.set(shellStateAtom(remoteEnvironmentId), { status: "cached", removedAt: removal });
      expectListed(["thread-left-behind"]);
      // Resyncing from offline does not hide the copy before a live confirmation.
      registry.set(shellStateAtom(remoteEnvironmentId), {
        status: "synchronizing",
        removedAt: new Map(),
      });
      expectListed(["thread-left-behind"]);

      // A new generation forgets removals: missing from a cut snapshot proves nothing until the
      // continuation's family is read without it.
      registry.set(shellStateAtom(remoteEnvironmentId), { status: "live", removedAt: new Map() });
      expectListed(["thread-left-behind"]);
      family([]);
      expectListed([]);

      // Resyncing or waiting on a new generation's family read keeps the copy hidden.
      registry.set(shellStateAtom(remoteEnvironmentId), {
        status: "synchronizing",
        removedAt: new Map(),
      });
      expectListed([]);
      registry.set(shellStateAtom(remoteEnvironmentId), { status: "live", removedAt: new Map() });
      registry.set(
        threadFamilyAtom(remoteEnvironmentId, continuationId),
        AsyncResult.initial(true),
      );
      expectListed([]);

      // Still active below the cut, the conversation keeps its row.
      family([continuation]);
      expectListed(["thread-left-behind"]);

      // Turned off, the destination lists nothing here, so the copy comes back.
      family([]);
      const catalog = registry.get(catalogValueAtom);
      const entries = new Map(catalog.entries);
      entries.set(remoteEnvironmentId, { ...entries.get(remoteEnvironmentId)!, enabled: false });
      registry.set(catalogValueAtom, { ...catalog, entries });
      expectListed(["thread-left-behind"]);
    } finally {
      dispose();
      registry.dispose();
    }
  });

  it("hides every earlier copy of a thread that moved repeatedly once its last copy is gone", () => {
    const environmentIds = ["a", "b", "c", "d"].map((id) => EnvironmentId.make(id));
    const [a, b, c, d] = environmentIds as [
      EnvironmentId,
      EnvironmentId,
      EnvironmentId,
      EnvironmentId,
    ];
    const { registry, threads, snapshotAtom, shellStateAtom } = makeHarness(environmentIds);
    const idIn = (id: EnvironmentId) => ThreadId.make(`thread-${id}`);
    const departedTo = (id: EnvironmentId): OrchestrationV2ThreadShell["handoff"] => ({
      state: "departed",
      handoffId: `handoff-${id}`,
      environmentId: id,
      label: id,
      threadId: idIn(id),
    });
    const list = (id: EnvironmentId, shell: Partial<OrchestrationV2ThreadShell>) =>
      registry.set(snapshotAtom(id), {
        ...v2ShellSnapshot,
        threads: [{ ...v2ThreadShell, id: idIn(id), ...shell }],
      });
    // A went offline before it heard of its move; C's older server does not send `movedFrom`.
    list(a, {});
    list(b, { handoff: departedTo(c), movedFrom: { environmentId: a, threadId: idIn(a) } });
    list(c, { handoff: departedTo(d) });
    // What A delegated has no other place once A is hidden.
    list(d, {
      id: ThreadId.make("task"),
      delegatedFrom: { environmentId: a, threadId: idIn(a), title: "Parent" },
    });
    registry.set(shellStateAtom(d), { status: "live", removedAt: new Map([[idIn(d), 1]]) });

    const ids = (atom: typeof threads.threadShellsAtom) =>
      registry.get(atom).map((thread) => thread.id);
    expect(ids(threads.visibleThreadShellsAtom)).toEqual(["task"]);
    expect(ids(threads.navigationThreadShellsAtom)).toEqual(["task"]);
    expect(registry.get(threads.threadShellsAtom)).toHaveLength(4);
    registry.dispose();
  });

  it("updates cached point and list reads on connection loss and recovery without changing runtime", () => {
    const { registry, threads, snapshotAtom, connectionPhaseAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const raw = {
      ...v2ThreadShell,
      status: "running" as const,
      activeRunId: RunId.make("run-disconnected"),
      latestRunId: RunId.make("run-disconnected"),
      pinnedAt: v2Now,
    };
    const idle = { ...v2ThreadShell, id: ThreadId.make("idle") };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [raw, idle] });
    const ref = { environmentId, threadId: raw.id };
    const reads = Atom.make((get) =>
      [
        get(threads.threadShellAtom(ref)),
        get(threads.quietThreadShellAtom(ref)),
        ...get(threads.threadShellsAtom),
        ...get(threads.quietThreadShellsAtom),
        ...get(threads.navigationThreadShellsAtom),
        ...get(
          threads.threadShellsForProjectRefsAtom([{ environmentId, projectId: raw.projectId }]),
        ),
      ].filter((thread) => thread?.environmentId === environmentId && thread.id === raw.id),
    );
    const dispose = registry.mount(reads);
    const before = registry.get(threads.threadShellAtom(ref));
    // A reconnect flips every environment's phase; idle rows that rebuilt would rebuild
    // every list holding them once per row.
    const idleRow = () =>
      registry.get(threads.quietThreadShellsAtom).find((thread) => thread.id === idle.id);
    const idleBefore = idleRow();
    expect(idleBefore?.connectionPhase).toBeUndefined();
    const other = registry.get(
      threads.threadShellAtom({ ...ref, environmentId: remoteEnvironmentId }),
    );
    for (const phase of ["reconnecting", "error", "offline", "connecting", "connected"] as const) {
      registry.set(connectionPhaseAtom(environmentId), phase);
      expect(registry.get(reads)).toHaveLength(6);
      for (const thread of registry.get(reads)) {
        expect(thread).toMatchObject({
          connectionPhase: phase,
          pinnedAt: DateTime.formatIso(v2Now),
        });
        expect(thread?.runtime).toEqual(before?.runtime);
        expect(thread?.source).toBe(raw);
      }
      expect(
        registry.get(threads.threadShellAtom({ ...ref, environmentId: remoteEnvironmentId })),
      ).toBe(other);
      expect(idleRow()).toBe(idleBefore);
    }
    dispose();
    registry.dispose();
  });

  it("preserves ordered reference arrays when a middle thread changes", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const snapshot = {
      ...v2ShellSnapshot,
      threads: ["a", "b", "c"].map((id) => ({ ...v2ThreadShell, id: ThreadId.make(id) })),
    };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.threadRefsAtom);
    const before = registry.get(threads.threadRefsAtom);
    registry.set(
      snapshotAtom(environmentId),
      applyShellStreamEvent(snapshot, {
        kind: "thread.updated",
        location: "active",
        sequence: 1,
        thread: { ...snapshot.threads[1]!, title: "Updated" },
      }),
    );
    expect(registry.get(threads.threadRefsAtom)).toBe(before);
    dispose();
    registry.dispose();
  });

  it("publishes whole families and keeps only the parent and forks in navigation", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const fork = {
      ...child,
      id: ThreadId.make("fork"),
      lineage: { ...child.lineage, relationshipToParent: "fork" as const },
    };
    const lists: ThreadId[][] = [];
    const stop = registry.subscribe(threads.quietThreadShellsAtom, (rows) => {
      lists.push(rows.map((row) => row.id));
    });
    const snapshot = { ...v2ShellSnapshot, threads: [root, child, fork] };
    registry.set(snapshotAtom(environmentId), snapshot);
    expect(lists).toEqual([[root.id, child.id, fork.id]]);
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    const before = registry.get(threads.navigationThreadShellsAtom);
    expect(before.map((thread) => thread.id)).toEqual([root.id, fork.id]);
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [root, { ...child, title: "Child streaming" }, fork],
    });
    expect(registry.get(threads.navigationThreadShellsAtom)).toBe(before);
    expect(registry.get(threads.threadShellsAtom)).toHaveLength(3);
    lists.length = 0;
    registry.set(snapshotAtom(environmentId), v2ShellSnapshot);
    expect(lists).toEqual([[root.id]]);
    stop();
    dispose();
    registry.dispose();
  });

  it("flags a live subagent question once its coordinator stops without answering", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = {
      ...v2ThreadShell,
      status: "running" as const,
      activityRunStatus: "running" as const,
    };
    const child = {
      ...root,
      id: ThreadId.make("child"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("question"),
        kind: "user_input" as const,
        createdAt: v2Now,
      },
    };
    const parent = threads.threadShellAtom({ environmentId, threadId: root.id });
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: root.id });
    const dispose = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    const requestWith = (coordinator: Partial<OrchestrationV2ThreadShell>) => {
      registry.set(snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        threads: [{ ...root, activityRunStatus: null, ...coordinator }, child],
      });
      return registry.get(parent)?.pendingSubagentRequest;
    };
    // An idle coordinator is woken for the question in a later commit.
    const before = DateTime.makeUnsafe("2026-06-19T23:00:00.000Z");
    expect(requestWith({ status: "completed", latestRunRequestedAt: before })).toBeNull();
    expect(requestWith({ status: "queued", latestRunRequestedAt: v2Now })).toBeNull();
    expect(requestWith({ status: "completed", latestRunRequestedAt: v2Now })).toBe("user_input");
    expect(
      requestWith({
        status: "interrupted",
        latestRunRequestedAt: before,
        latestRunCompletedAt: v2Now,
      }),
    ).toBe("user_input");
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...child, status: "queued" as const }],
    });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...child, status: "completed" as const, activityRunStatus: null }],
    });
    expect(registry.get(inputs)).toEqual([]);
    const { activityRunStatus: _omitted, ...legacyChild } = child;
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...legacyChild, status: "completed" as const }],
    });
    expect(registry.get(inputs)).toEqual([]);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    dispose();
    registry.dispose();
  });

  it("flags the parent while a subagent waits on a user-only card, even after its run ends", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("secret-card"),
        kind: "user_input" as const,
        createdAt: v2Now,
        blocking: true,
        userOnly: true,
      },
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(
      registry.get(threads.threadShellAtom({ environmentId, threadId: root.id }))
        ?.pendingSubagentRequest,
    ).toBe("user_input");

    // A link card outlives the run that posted it.
    const finished = { ...child, status: "completed" as const, activityRunStatus: null };
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, finished],
    });
    expect(
      registry.get(threads.threadShellAtom({ environmentId, threadId: root.id }))
        ?.pendingSubagentRequest,
    ).toBe("user_input");
    registry.dispose();
  });

  it("gives a captain the first go at a thread's question, then keeps it with the user", () => {
    vi.useFakeTimers({ now: DateTime.toEpochMillis(v2Now) });
    try {
      const { registry, threads, snapshotAtom } = makeHarness();
      const running = { status: "running" as const, activityRunStatus: "running" as const };
      const idle = { status: "completed" as const, activityRunStatus: null };
      const captain = { ...v2ThreadShell, captain: { promotedAt: DateTime.formatIso(v2Now) } };
      const worker = (
        id: string,
        request: OrchestrationV2ThreadShell["pendingRuntimeRequest"],
      ) => ({
        ...v2ThreadShell,
        ...running,
        id: ThreadId.make(id),
        lineage: {
          ...v2ThreadShell.lineage,
          parentThreadId: captain.id,
          relationshipToParent: "subagent" as const,
        },
        pendingRuntimeRequest: request,
      });
      const ask = (id: string, kind: "user_input" | "command") => ({
        id: RuntimeRequestId.make(id),
        kind,
        createdAt: v2Now,
        blocking: false,
      });
      const show = (...shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
        registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [...shells] });
      const detail = Atom.family((_threadId: string) =>
        Atom.make<PendingThreadRequests | null>(null),
      );
      const ref = { environmentId, threadId: captain.id };
      const atoms = createCaptainRequestAtoms({
        captainThreadInputsAtom: threads.captainThreadInputsAtom,
        threadShellAtom: threads.threadShellAtom,
        pendingRequestsAtom: ({ threadId }) => detail(threadId),
        quietThreadAtom: () => Atom.make(null),
        assistantMessageTextAtom: () => Atom.make(null),
      });
      const asking = atoms.captainRequestThreadsAtom(ref);
      const cards = atoms.captainRequestsAtom(ref);
      const dispose = registry.mount(cards);
      const ids = () => registry.get(asking).map((thread) => thread.id);
      const shown = () => registry.get(cards).map(({ thread, kind }) => `${thread.id} ${kind}`);
      const load = (threadId: string, ...kinds: ReadonlyArray<"approval" | "question">) =>
        registry.set(detail(threadId), {
          approvals: kinds.includes("approval")
            ? [
                {
                  requestId: RuntimeRequestId.make(`${threadId}:approval`),
                  requestKind: "command",
                  createdAt: "2026-10-19T00:00:00Z",
                  responseCapability: "live",
                },
              ]
            : [],
          userInputs: kinds.includes("question")
            ? [
                {
                  requestId: RuntimeRequestId.make(`${threadId}:question`),
                  createdAt: "2026-10-19T00:00:00Z",
                  questions: [],
                  dismissible: true,
                  responseCapability: "message",
                },
              ]
            : [],
        });

      const question = worker("question", ask("q", "user_input"));
      const approval = worker("approval", ask("a", "command"));
      show({ ...captain, ...running }, question, approval);
      expect(ids()).toEqual(["approval"]);

      vi.advanceTimersByTime(31_000);
      expect(ids()).toEqual(["approval", "question"]);

      // The card somebody answers stays in front: a slower one, or a second request of the same
      // thread, joins behind it, and a detail that reloads takes nothing away.
      load("question", "question");
      expect(shown()).toEqual(["question question"]);
      load("approval", "approval");
      load("question", "approval", "question");
      expect(shown()).toEqual(["question question", "approval approval", "question approval"]);
      registry.set(detail("question"), null);
      expect(shown()).toEqual(["question question", "approval approval", "question approval"]);

      // "Answer there" shows that thread's request once; its next one does not take over.
      const card = atoms.shownCaptainRequestAtom(ref);
      const disposeCard = registry.mount(card);
      const front = () => registry.get(card).request?.key.split("\u0000").at(-1);
      expect(front()).toBe("question:question:question");
      pickCaptainRequest(registry, ref, threadKey({ environmentId, threadId: approval.id }));
      expect(front()).toBe("approval:approval:approval");
      load("approval");
      expect(front()).toBe("question:question:approval");
      load("approval", "approval");
      expect(front()).toBe("question:question:approval");
      disposeCard();

      // The summary names one request. A newer one must not hide a thread the user already sees,
      // even while the captain could still answer it.
      const early = (id: string, kind: "user_input" | "command") =>
        worker("early", { ...ask(id, kind), createdAt: DateTime.nowUnsafe() });
      show({ ...captain, ...running }, early("first", "user_input"));
      expect(ids()).toEqual([]);
      show({ ...captain, ...running }, early("approve", "command"));
      show({ ...captain, ...running }, early("first", "user_input"));
      expect(ids()).toEqual(["early"]);
      show({ ...captain, ...running }, early("second", "user_input"));
      expect(ids()).toEqual(["early"]);
      show({ ...captain, ...running }, question);

      // The captain's next turn must not take a card away, nor must the end of the asking run.
      show({ ...captain, ...running }, { ...question, ...idle });
      expect(ids()).toEqual(["question"]);

      show({ ...captain, ...running }, { ...question, pendingRuntimeRequest: null });
      expect(ids()).toEqual([]);
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a captain's row", () => {
    const home = v2ShellSnapshot.projects[0]!;
    const repository = (canonicalKey: string) => ({
      canonicalKey,
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: `https://${canonicalKey}.git`,
      },
      rootPath: home.workspaceRoot,
    });
    const other = { ...home, id: otherProjectId, workspaceRoot: "/projects/other" };
    const scratchRoot = "/scratch";
    const captain = { ...v2ThreadShell, captain: { promotedAt: DateTime.formatIso(v2Now) } };
    const running = { status: "running" as const, activityRunStatus: "running" as const };
    const worker = (overrides: Partial<OrchestrationV2ThreadShell> = {}) => ({
      ...v2ThreadShell,
      ...running,
      id: ThreadId.make("worker"),
      projectId: other.id,
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: captain.id,
        relationshipToParent: "subagent" as const,
      },
      ...overrides,
    });
    const finished = { status: "completed" as const, activityRunStatus: null };

    function setup(environmentIds?: ReadonlyArray<EnvironmentId>) {
      const harness = makeHarness(environmentIds);
      const { registry, threads, snapshotAtom, catalogValueAtom } = harness;
      const projects = createEnvironmentProjectAtoms({
        catalogValueAtom,
        snapshotAtom,
        serverConfigValueAtom: () => Atom.make({ scratchWorkspaceRoot: scratchRoot }),
      });
      const role = createCaptainShowsRoleAtom({
        captainProjectRefsAtom: threads.captainProjectRefsAtom,
        projectAtom: projects.projectAtom,
      })({ environmentId, threadId: captain.id });
      const changes: boolean[] = [];
      registry.subscribe(role, (value) => changes.push(value));
      const show = (
        shells: ReadonlyArray<OrchestrationV2ThreadShell>,
        listed: OrchestrationV2ShellSnapshot["projects"] = [home, other],
        on = environmentId,
      ) =>
        registry.set(snapshotAtom(on), { ...v2ShellSnapshot, projects: listed, threads: shells });
      return { ...harness, show, changes, showsRole: () => registry.get(role) };
    }

    it.each<[string, boolean, ReadonlyArray<OrchestrationV2ThreadShell>]>([
      ["has no threads", false, [captain]],
      ["works in its own project", false, [captain, worker({ projectId: home.id })]],
      ["works in another project", true, [captain, worker()]],
      [
        "waits for the user in another project",
        true,
        [
          captain,
          worker({
            ...finished,
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("ask"),
              kind: "user_input",
              createdAt: v2Now,
            },
          }),
        ],
      ],
      ["finished in another project", false, [captain, worker(finished)]],
      ["archived its thread in another project", false, [captain, worker({ archivedAt: v2Now })]],
      [
        "gave its thread in another project back",
        false,
        [captain, worker({ lineage: v2ThreadShell.lineage })],
      ],
    ])("when it %s, names its role: %s", (_case, expected, shells) => {
      const { registry, show, showsRole } = setup();
      show(shells);
      expect(showsRole()).toBe(expected);
      registry.dispose();
    });

    it("names its role without a project, and counts no thread without one", () => {
      const { registry, show, showsRole } = setup();
      const scratch = { ...home, id: otherProjectId, workspaceRoot: scratchRoot };
      show([{ ...captain, projectId: scratch.id }], [home, scratch]);
      expect(showsRole()).toBe(true);
      show([captain, worker()], [home, scratch]);
      expect(showsRole()).toBe(false);
      registry.dispose();
    });

    it.each([
      ["its own", [home]],
      ["the other", [other]],
    ])("keeps its project while only %s project has loaded", (_which, loaded) => {
      const { registry, show, showsRole, changes } = setup();
      show([captain, worker()], []);
      show([captain, worker()], loaded);
      expect(showsRole()).toBe(false);
      show([captain, worker()]);
      expect(showsRole()).toBe(true);
      expect(changes).toEqual([true]);
      registry.dispose();
    });

    it("does not change as it opens, closes or reconnects with a finished thread elsewhere", () => {
      const { registry, show, showsRole, changes, connectionPhaseAtom } = setup();
      const done = worker(finished);
      show([captain]);
      // Opening it loads the finished thread; leaving drops that thread again.
      show([captain, done]);
      show([captain]);
      registry.set(connectionPhaseAtom(environmentId), "reconnecting");
      show([captain]);
      registry.set(connectionPhaseAtom(environmentId), "connected");
      show([captain, done]);
      expect(showsRole()).toBe(false);
      expect(changes).toEqual([]);

      // One at work elsewhere keeps the role through a reconnect, and an unrelated thread's
      // updates publish nothing.
      show([captain, worker()]);
      registry.set(connectionPhaseAtom(environmentId), "reconnecting");
      show([captain, worker(), { ...v2ThreadShell, id: ThreadId.make("unrelated") }]);
      registry.set(connectionPhaseAtom(environmentId), "connected");
      show([captain, worker(), { ...v2ThreadShell, ...running, id: ThreadId.make("unrelated") }]);
      expect(showsRole()).toBe(true);
      expect(changes).toEqual([true]);
      registry.dispose();
    });

    it("counts a linked machine's copy of its repository as its own project", () => {
      const { registry, show, showsRole } = setup([environmentId, remoteEnvironmentId]);
      const demo = repository("github.com/example-org/demo");
      const onOtherMachine = worker({
        lineage: v2ThreadShell.lineage,
        delegatedFrom: { environmentId, threadId: captain.id, title: captain.title },
      });
      show([captain], [{ ...home, repositoryIdentity: demo }]);
      show(
        [onOtherMachine],
        [{ ...other, repositoryIdentity: { ...demo, rootPath: other.workspaceRoot } }],
        remoteEnvironmentId,
      );
      expect(showsRole()).toBe(false);
      show(
        [onOtherMachine],
        [
          {
            ...other,
            repositoryIdentity: {
              ...repository("github.com/example-org/payments"),
              rootPath: other.workspaceRoot,
            },
          },
        ],
        remoteEnvironmentId,
      );
      expect(showsRole()).toBe(true);
      registry.dispose();
    });
  });

  it("rolls a side chat's questions and approvals up to its parent row", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const sideChat = {
      ...root,
      id: ThreadId.make("side-chat"),
      status: "running" as const,
      activityRunStatus: "running" as const,
      latestRunId: RunId.make("side-chat-run"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    };
    const request = { id: RuntimeRequestId.make("ask"), createdAt: v2Now };
    const parentRef = { environmentId, threadId: root.id };
    const parent = threads.threadShellAtom(parentRef);
    const inputs = threads.childThreadInputsAtom(parentRef);
    const disposeParent = registry.mount(parent);
    const disposeInputs = registry.mount(inputs);
    const disposeNavigation = registry.mount(threads.navigationThreadShellsAtom);
    const withRequest = (
      kind: "user_input" | "command",
      options: { readonly blocking?: boolean } = {},
    ) =>
      registry.set(snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        threads: [
          root,
          {
            ...sideChat,
            pendingRuntimeRequest: {
              ...request,
              kind,
              ...(options.blocking === undefined ? {} : { blocking: options.blocking }),
            },
          },
        ],
      });

    withRequest("user_input");
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("user_input");
    expect(childThreadInputsTitle(registry.get(inputs))).toBe("Side chat needs input");
    expect(registry.get(threads.navigationThreadShellsAtom).map((thread) => thread.id)).toEqual([
      root.id,
    ]);

    withRequest("user_input", { blocking: false });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("user_input");

    withRequest("command");
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("approval");
    expect(childThreadInputsTitle(registry.get(inputs))).toBe("Side chat needs approval");

    const helper = {
      ...sideChat,
      id: ThreadId.make("side-chat-helper"),
      creationSource: "mcp" as const,
      lineage: {
        ...sideChat.lineage,
        parentThreadId: sideChat.id,
        relationshipToParent: "subagent" as const,
        sideChat: false,
      },
      pendingRuntimeRequest: { ...request, kind: "command" as const },
    };
    const sideChats = threads.sideChatsAtom(parentRef);
    const disposeSideChats = registry.mount(sideChats);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, sideChat, helper],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("approval");
    expect(
      registry.get(sideChats).map((thread) => [thread.id, thread.pendingSubagentRequest]),
    ).toEqual([[sideChat.id, "approval"]]);

    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, sideChat] });
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    expect(registry.get(sideChats).map((thread) => thread.pendingSubagentRequest)).toEqual([null]);
    expect(registry.get(inputs)).toEqual([]);
    disposeSideChats();
    disposeNavigation();
    disposeInputs();
    disposeParent();
    registry.dispose();
  });

  // regression: #28659
  it("keeps a finished parent in Working while its side chat works", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = {
      ...v2ThreadShell,
      latestRunId: RunId.make("root-run"),
      status: "completed" as const,
    };
    const other = { ...root, id: ThreadId.make("other") };
    const sideChat = {
      ...root,
      id: ThreadId.make("side-chat"),
      status: "running" as const,
      activityRunStatus: "running" as const,
      latestRunId: RunId.make("side-chat-run"),
      activeRunId: RunId.make("side-chat-run"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    };
    const finished = {
      ...sideChat,
      status: "completed" as const,
      activityRunStatus: null,
      activeRunId: null,
    };
    const parent = threads.quietThreadShellAtom({ environmentId, threadId: root.id });
    registry.mount(parent);
    registry.mount(threads.navigationThreadShellsAtom);
    registry.mount(threads.quietThreadShellsAtom);
    const parentWorks = (
      parentShell: OrchestrationV2ThreadShell,
      ...sideChats: ReadonlyArray<OrchestrationV2ThreadShell>
    ) => {
      registry.set(snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        threads: [parentShell, other, ...sideChats],
      });
      const working = isThreadWorking(registry.get(parent)!);
      for (const list of [threads.navigationThreadShellsAtom, threads.quietThreadShellsAtom]) {
        expect(isThreadWorking(registry.get(list)[0]!)).toBe(working);
      }
      return working;
    };

    expect(parentWorks(root, finished)).toBe(false);
    const otherRow = registry.get(threads.navigationThreadShellsAtom)[1];
    expect(parentWorks(root, sideChat)).toBe(true);
    expect(registry.get(threads.navigationThreadShellsAtom)[1]).toBe(otherRow);
    expect(
      parentWorks(root, {
        ...finished,
        pendingBackgroundTasks: [{ taskId: "review", kind: "subagent" }],
      }),
    ).toBe(true);

    // What needs the user still brings the parent back.
    expect(parentWorks({ ...root, status: "failed" }, sideChat)).toBe(false);
    expect(parentWorks({ ...root, pendingGuestMessageCount: 1 }, sideChat)).toBe(false);
    expect(
      parentWorks({ ...root, interactionMode: "plan", hasActionableProposedPlan: true }, sideChat),
    ).toBe(false);
    expect(
      parentWorks(root, sideChat, {
        ...sideChat,
        id: ThreadId.make("asking-side-chat"),
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("ask"),
          createdAt: v2Now,
          kind: "command",
        },
      }),
    ).toBe(false);

    expect(parentWorks(root, sideChat)).toBe(true);
    expect(parentWorks(root, finished)).toBe(false);
    registry.dispose();
  });

  it("shows a provider-native subagent working while its runless work is active", () => {
    const child = (activityRunStatus: "running" | null) =>
      presentThreadShell(environmentId, {
        ...v2ThreadShell,
        lineage: {
          parentThreadId: ThreadId.make("thread:native-parent"),
          relationshipToParent: "subagent",
          rootThreadId: ThreadId.make("thread:native-parent"),
        },
        creationSource: "provider",
        latestRunId: null,
        activeRunId: null,
        status: "idle",
        activityRunStatus,
      });
    const working = child("running");
    expect(working.runtime?.status).toBe("running");
    expect(isThreadWorking(working)).toBe(true);
    expect(resolveThreadListStatus(working)).toBe("working");
    const done = child(null);
    expect(done.runtime).toBeNull();
    expect(resolveThreadListStatus(done)).toBe("ready");
  });

  // regression: #18386
  it("needs the user after the provider blocked tool calls, until they open the thread", () => {
    const shell = {
      ...v2ThreadShell,
      status: "completed" as const,
      latestRunId: RunId.make("denied-run"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-12-07T11:30:00.000Z"),
      latestRunPermissionDenied: true,
    };
    // Neither background work nor a delegate on another machine hides it, and both show once seen.
    const { registry, threads, snapshotAtom } = makeHarness([environmentId, remoteEnvironmentId]);
    const pendingBackgroundTasks = [{ taskId: "build", kind: "subagent" as const }];
    for (const [thread, seen] of [
      [shell, "working"],
      [{ ...shell, pendingBackgroundTasks }, "waiting"],
    ] as const) {
      registry.set(snapshotAtom(remoteEnvironmentId), {
        ...v2ShellSnapshot,
        threads: [
          {
            ...v2ThreadShell,
            id: ThreadId.make("remote-child"),
            status: "running",
            latestRunId: RunId.make("remote-run"),
            activityRunStatus: "running",
            delegatedFrom: { environmentId, threadId: shell.id, title: "Parent" },
          },
        ],
      });
      for (const [visited, status] of [
        [null, "action"],
        ["2026-12-07T11:00:00.000Z", "action"],
        ["2026-12-07T12:00:00.000Z", seen],
      ] as const) {
        const lastVisitedAt = visited === null ? null : DateTime.makeUnsafe(visited);
        registry.set(snapshotAtom(environmentId), {
          ...v2ShellSnapshot,
          threads: [{ ...thread, lastVisitedAt }],
        });
        const row = registry.get(threads.threadShellAtom({ environmentId, threadId: shell.id }))!;
        expect(resolveThreadListRowStatus(row)).toBe(status);
        expect(isThreadWorking(row)).toBe(status !== "action");
      }
    }
  });

  it("asks for input while the agent waits on work only the user can finish", () => {
    const waiting = (task: { readonly needsUserAction?: true }) =>
      presentThreadShell(environmentId, {
        ...v2ThreadShell,
        status: "completed",
        pendingBackgroundTasks: [
          { taskId: "login", kind: "command", awaited: true, ...task },
          { taskId: "dev", kind: "command" },
        ],
      });
    const plain = waiting({});
    expect(isThreadWorking(plain)).toBe(true);
    expect(resolveThreadListStatus(plain)).toBe("waiting");
    const login = waiting({ needsUserAction: true });
    expect(isThreadWorking(login)).toBe(false);
    // No question to answer, so the list says it needs you rather than asking for input.
    expect(resolveThreadListStatus(login)).toBe("action");

    // A snoozed wait stays snoozed after an unrelated run ends; only a fresh mark wakes it,
    // even behind an older open question.
    const now = "2026-12-07T12:00:00.000Z";
    const snoozed = (marks: ReadonlyArray<string>, questionAt?: string) => ({
      ...presentThreadShell(environmentId, {
        ...v2ThreadShell,
        status: "completed",
        latestRunId: RunId.make("build-run"),
        latestRunCompletedAt: DateTime.makeUnsafe("2026-12-07T11:30:00.000Z"),
        updatedAt: DateTime.makeUnsafe(now),
        pendingRuntimeRequest:
          questionAt === undefined
            ? null
            : {
                kind: "user_input" as const,
                id: RuntimeRequestId.make("question"),
                blocking: false,
                createdAt: DateTime.makeUnsafe(questionAt),
              },
        pendingBackgroundTasks: marks.map((needsUserActionAt, index) => ({
          taskId: `login-${index}`,
          kind: "command" as const,
          awaited: true as const,
          needsUserAction: true as const,
          needsUserActionAt,
        })),
      }),
      snoozedAt: "2026-12-07T11:00:00.000Z",
      snoozedUntil: "2026-12-07T13:00:00.000Z",
    });
    // An open question still reads as input while the wait runs.
    expect(
      resolveThreadListStatus(snoozed(["2026-12-07T10:00:00.000Z"], "2026-12-07T10:30:00.000Z")),
    ).toBe("input");
    expect(canSnooze(snoozed(["2026-12-07T10:00:00.000Z"]), { now })).toBe(true);
    expect(effectiveSnoozed(snoozed(["2026-12-07T10:00:00.000Z"]), { now })).toBe(true);
    expect(
      effectiveSnoozed(snoozed(["2026-12-07T10:00:00.000Z", "2026-12-07T11:45:00.000Z"]), { now }),
    ).toBe(false);
    expect(
      effectiveSnoozed(snoozed(["2026-12-07T11:45:00.000Z"], "2026-12-07T10:00:00.000Z"), { now }),
    ).toBe(false);
  });

  it("brings a parent back from Working while a hidden child waits on the user to act", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const child = {
      ...v2ThreadShell,
      id: ThreadId.make("deploy"),
      creationSource: "mcp" as const,
      status: "completed" as const,
      latestRunId: RunId.make("deploy-run"),
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const root = {
      ...v2ThreadShell,
      latestRunId: RunId.make("root-run"),
      status: "completed" as const,
      pendingBackgroundTasks: [
        { taskId: "deploy", kind: "subagent" as const, childThreadId: child.id },
      ],
    };
    const login = [
      {
        taskId: "login",
        kind: "command" as const,
        awaited: true as const,
        needsUserAction: true as const,
      },
    ];
    const parent = threads.threadShellAtom({ environmentId, threadId: root.id });
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: root.id });
    const disposeParent = registry.mount(parent);
    const disposeInputs = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...child, pendingBackgroundTasks: login }],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("user_input");
    expect(resolveThreadListStatus(registry.get(parent)!)).toBe("input");
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);

    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    expect(isThreadWorking(registry.get(parent)!)).toBe(true);
    disposeInputs();
    disposeParent();
    registry.dispose();
  });

  it("brings a parent back from Working while a nested subagent waits for approval", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const child = {
      ...v2ThreadShell,
      id: ThreadId.make("review"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const grandchild = {
      ...child,
      id: ThreadId.make("review-helper"),
      lineage: { ...child.lineage, parentThreadId: child.id },
    };
    const root = {
      ...v2ThreadShell,
      latestRunId: RunId.make("root-run"),
      status: "completed" as const,
      pendingBackgroundTasks: [
        { taskId: "review", kind: "subagent" as const, childThreadId: child.id },
      ],
    };
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    const parent = threads.threadShellAtom({ environmentId, threadId: root.id });
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: root.id });
    const disposeParent = registry.mount(parent);
    const disposeInputs = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, grandchild],
    });
    expect(isThreadWorking(registry.get(parent)!)).toBe(true);

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, { ...grandchild, pendingRuntimeRequest: approval }],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("approval");
    expect(isThreadWorking(registry.get(parent)!)).toBe(false);
    const asking = registry.get(inputs);
    expect(asking.map((thread) => thread.id)).toEqual([grandchild.id]);
    expect(childThreadInputsTitle(asking)).toBe("Subagent needs approval");

    // Its own background agent can ask after the helper's run ended.
    const ended = {
      ...grandchild,
      status: "completed" as const,
      activityRunStatus: null,
      pendingRuntimeRequest: approval,
    };
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, { ...ended, runningSubagentCount: 1 }],
    });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([grandchild.id]);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, ended],
    });
    expect(registry.get(inputs)).toEqual([]);

    // A question stops at the running reviewer and reaches the root once the reviewer stops.
    const question = {
      ...grandchild,
      pendingRuntimeRequest: { ...approval, kind: "user_input" as const },
    };
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, question],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    const reviewed = { ...child, status: "completed" as const, latestRunRequestedAt: v2Now };
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...reviewed, activityRunStatus: null }, question],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("user_input");

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, grandchild],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    expect(isThreadWorking(registry.get(parent)!)).toBe(true);
    disposeInputs();
    disposeParent();
    registry.dispose();
  });

  it("lists a taken thread on its own once its captain on another machine is none any more", () => {
    const { registry, threads, snapshotAtom } = makeHarness([environmentId, remoteEnvironmentId]);
    const captain = { ...v2ThreadShell, captain: { promotedAt: "2026-04-10T12:00:00.000Z" } };
    const from = { environmentId, threadId: captain.id, title: captain.title };
    const taken = {
      ...v2ThreadShell,
      id: ThreadId.make("taken"),
      delegatedFrom: { ...from, claimId: "claim" },
    };
    const started = { ...v2ThreadShell, id: ThreadId.make("started"), delegatedFrom: from };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [captain] });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [taken, started],
    });
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    const listed = () => registry.get(threads.navigationThreadShellsAtom).map(({ id }) => id);
    expect(listed()).toEqual([captain.id]);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...captain, captain: null }],
    });
    expect(listed().toSorted()).toEqual([captain.id, taken.id].toSorted());
    dispose();
    registry.dispose();
  });

  it("lists a task a linked environment runs for a listed thread under that thread", () => {
    const { registry, threads, snapshotAtom, shellStateAtom, catalogValueAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const parent = v2ThreadShell;
    const task = {
      ...v2ThreadShell,
      id: ThreadId.make("remote-task"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      delegatedFrom: { environmentId, threadId: parent.id, title: parent.title },
    };
    const helper = {
      ...task,
      id: ThreadId.make("remote-helper"),
      delegatedFrom: undefined,
      lineage: {
        ...task.lineage,
        parentThreadId: task.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [parent] });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [task, helper],
    });
    const parentRef = { environmentId, threadId: parent.id };
    const inputs = threads.childThreadInputsAtom(parentRef);
    const disposeNavigation = registry.mount(threads.navigationThreadShellsAtom);
    const disposeParent = registry.mount(threads.threadShellAtom(parentRef));
    const disposeInputs = registry.mount(inputs);
    const listed = () =>
      registry
        .get(threads.navigationThreadShellsAtom)
        .map((thread) => `${thread.environmentId}/${thread.id}`);
    expect(listed()).toEqual([`${environmentId}/${parent.id}`]);

    // The helper the task started there asks for approval: the parent here hears of it.
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [task, { ...helper, pendingRuntimeRequest: approval }],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
      "approval",
    );
    expect(registry.get(inputs).map((thread) => `${thread.environmentId}/${thread.id}`)).toEqual([
      `${remoteEnvironmentId}/${helper.id}`,
    ]);

    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [
        task,
        { ...helper, pendingRuntimeRequest: { ...approval, kind: "user_input" as const } },
      ],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBeNull();
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([helper.id]);

    // A secret card needs the user, so it still reaches the parent here.
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [
        task,
        {
          ...helper,
          pendingRuntimeRequest: { ...approval, kind: "user_input" as const, userOnly: true },
        },
      ],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
      "user_input",
    );

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...parent, status: "running" as const, activityRunStatus: "running" as const }],
    });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [
        {
          ...task,
          status: "completed" as const,
          activityRunStatus: null,
          latestRunRequestedAt: v2Now,
          pendingBackgroundTasks: [
            { taskId: "login", kind: "command" as const, awaited: true, needsUserAction: true },
          ],
        },
        { ...helper, pendingRuntimeRequest: { ...approval, kind: "user_input" as const } },
      ],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
      "user_input",
    );

    // A task whose parent is gone there is listed on its own, as is one whose
    // parent's environment is switched off.
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [] });
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    // Archiving the parent here leaves the task there unarchived, so it is listed on its own.
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...parent, archivedAt: v2Now }],
    });
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [parent] });
    expect(listed()).toEqual([`${environmentId}/${parent.id}`]);

    // A machine that went offline before the move was heard of keeps an unmarked copy, so only
    // the continuation tells. Without it, the task is back under that copy.
    const continuation = {
      ...parent,
      id: ThreadId.make("continuation"),
      movedFrom: parentRef,
    };
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [continuation, task],
    });
    expect(listed()).toEqual([
      `${remoteEnvironmentId}/${continuation.id}`,
      `${remoteEnvironmentId}/${task.id}`,
    ]);
    const taskRef = { environmentId: remoteEnvironmentId, threadId: task.id };
    expect(registry.get(threads.threadShellAtom(taskRef))?.parentMoved).toBe(true);
    registry.set(snapshotAtom(remoteEnvironmentId), { ...v2ShellSnapshot, threads: [task] });
    expect(listed()).toEqual([`${environmentId}/${parent.id}`]);

    // Once the parent moved away, its copy here is hidden, so the task and what it asks get a row.
    const moved = {
      ...parent,
      handoff: {
        state: "departed" as const,
        handoffId: "handoff",
        environmentId: remoteEnvironmentId,
        label: "There",
        threadId: ThreadId.make("continuation"),
      },
    };
    const asking = { ...helper, pendingRuntimeRequest: approval };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [moved] });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...parent, id: moved.handoff.threadId }, task, asking],
    });
    expect(listed()).toEqual([
      `${remoteEnvironmentId}/continuation`,
      `${remoteEnvironmentId}/${task.id}`,
    ]);
    const visible = registry.get(threads.visibleThreadShellsAtom);
    expect(
      visible.filter((thread) => thread.pendingSubagentRequest !== null).map((thread) => thread.id),
    ).toEqual([task.id]);
    expect(filterSearchableThreads(visible).map((thread) => thread.id)).toEqual([
      "continuation",
      task.id,
    ]);
    expect(registry.get(inputs)).toEqual([]);
    const helperRow = () =>
      resolveListedAncestorThreadRef(
        { environmentId: remoteEnvironmentId, threadId: helper.id },
        registry.get(threads.visibleThreadShellsAtom),
      );
    expect(helperRow()).toEqual({ environmentId: remoteEnvironmentId, threadId: task.id });

    // Deleting the continuation also drops the moved copy, but not a subagent it left behind.
    const left = {
      ...helper,
      id: ThreadId.make("left-subagent"),
      lineage: { ...helper.lineage, parentThreadId: parent.id },
      pendingRuntimeRequest: approval,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [moved, left] });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [
        { ...task, delegatedFrom: { environmentId, threadId: left.id, title: left.title } },
        asking,
      ],
    });
    registry.set(shellStateAtom(remoteEnvironmentId), {
      status: "live",
      removedAt: new Map([[moved.handoff.threadId, 1]]),
    });
    expect(registry.get(threads.visibleThreadShellsAtom).map((thread) => thread.id)).toEqual([
      left.id,
      task.id,
      helper.id,
    ]);
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    expect(helperRow()).toEqual({ environmentId: remoteEnvironmentId, threadId: task.id });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([left.id]);

    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [parent] });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [task, helper],
    });
    const catalog = registry.get(catalogValueAtom);
    const entries = new Map(catalog.entries);
    entries.set(environmentId, { ...entries.get(environmentId)!, enabled: false });
    registry.set(catalogValueAtom, { ...catalog, entries });
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    disposeInputs();
    disposeParent();
    disposeNavigation();
    registry.dispose();
  });

  it.each([{ reason: "switched-off", state: { enabled: false } }])(
    "leaves $reason environments out of navigation until restored",
    ({ state }) => {
      const { registry, threads, catalogValueAtom } = makeHarness([
        environmentId,
        remoteEnvironmentId,
      ]);
      const dispose = registry.mount(threads.navigationThreadShellsAtom);
      const environmentsOf = () =>
        new Set(registry.get(threads.navigationThreadShellsAtom).map((t) => t.environmentId));
      expect(environmentsOf()).toEqual(new Set([environmentId, remoteEnvironmentId]));

      const setRemotePaused = (paused: boolean) => {
        const catalog = registry.get(catalogValueAtom);
        const entries = new Map(catalog.entries);
        entries.set(remoteEnvironmentId, {
          ...entries.get(remoteEnvironmentId)!,
          ...(paused ? state : { enabled: true, unsupportedReason: undefined }),
        });
        registry.set(catalogValueAtom, { ...catalog, entries });
      };
      setRemotePaused(true);
      expect(environmentsOf()).toEqual(new Set([environmentId]));
      setRemotePaused(false);
      expect(environmentsOf()).toEqual(new Set([environmentId, remoteEnvironmentId]));
      dispose();
      registry.dispose();
    },
  );

  it("preserves project memberships on updates and keeps the same thread separate per environment", () => {
    const harness = makeHarness([environmentId, remoteEnvironmentId]);
    const otherThread = {
      ...v2ThreadShell,
      id: ThreadId.make("other-thread"),
      projectId: otherProjectId,
    };
    const snapshot = { ...v2ShellSnapshot, threads: [v2ThreadShell, otherThread] };
    harness.registry.set(harness.snapshotAtom(environmentId), snapshot);
    const membershipAtom = harness.threads.environmentThreadRefsByProjectAtom(environmentId);
    const listAtom = harness.threads.threadShellsForProjectRefsAtom([
      { environmentId: remoteEnvironmentId, projectId: v2ThreadShell.projectId },
      { environmentId, projectId: v2ThreadShell.projectId },
    ]);
    const disposeList = harness.registry.mount(listAtom);
    try {
      const membership = harness.registry.get(membershipAtom);
      const before = harness.registry.get(listAtom);
      expect(before).toHaveLength(2);
      expect(before[0]).not.toBe(before[1]);
      expect(before.map((thread) => thread.environmentId)).toEqual([
        remoteEnvironmentId,
        environmentId,
      ]);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [v2ThreadShell, { ...otherThread, title: "Changed elsewhere" }],
      });
      expect(harness.registry.get(membershipAtom)).toBe(membership);
      expect(harness.registry.get(listAtom)).toBe(before);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [{ ...v2ThreadShell, projectId: otherProjectId }, otherThread],
      });
      expect(harness.registry.get(listAtom)).toEqual([before[0]]);
      harness.registry.set(harness.snapshotAtom(remoteEnvironmentId), {
        ...v2ShellSnapshot,
        threads: [],
      });
      expect(harness.registry.get(listAtom)).toEqual([]);
    } finally {
      disposeList();
      harness.registry.dispose();
    }
  });

  it("keeps the quiet shell through streaming ticks and follows every change once the run stops", () => {
    const harness = makeHarness();
    const runId = RunId.make("streaming-run");
    const running: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
    };
    const setThread = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [thread],
      });
    const at = (seconds: number) => DateTime.add(v2Now, { seconds });
    setThread(running, 1);
    const ref = { environmentId, threadId: v2ThreadShell.id };
    const quietAtom = harness.threads.quietThreadShellAtom(ref);
    const dispose = harness.registry.mount(quietAtom);
    try {
      const first = harness.registry.get(quietAtom);
      setThread({ ...running, updatedAt: at(1), itemCount: 4, visibleItemCount: 3 }, 2);
      expect(harness.registry.get(quietAtom)).toBe(first);
      expect(harness.registry.get(harness.threads.threadShellAtom(ref))?.itemCount).toBe(4);

      setThread({ ...running, updatedAt: at(2), itemCount: 5, title: "Renamed" }, 3);
      const renamed = harness.registry.get(quietAtom);
      expect(renamed?.title).toBe("Renamed");

      const stopped: OrchestrationV2ThreadShell = {
        ...running,
        activeRunId: null,
        status: "completed",
      };
      setThread({ ...stopped, title: "Renamed", updatedAt: at(3) }, 4);
      const completed = harness.registry.get(quietAtom);
      expect(completed).not.toBe(renamed);
      setThread({ ...stopped, title: "Renamed", updatedAt: at(4) }, 5);
      expect(harness.registry.get(quietAtom)?.updatedAt).toBe(DateTime.formatIso(at(4)));
      expect(harness.registry.get(quietAtom)).not.toBe(completed);
    } finally {
      dispose();
      harness.registry.dispose();
    }
  });

  it("starts a picker's own quiet list from current timestamps, then holds it through ticks", () => {
    const harness = makeHarness();
    const scheduled: Array<() => void> = [];
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        scheduled.push(task);
        return () => {};
      },
    });
    const runId = RunId.make("picker-run");
    const running: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
    };
    const at = (seconds: number) => DateTime.add(v2Now, { seconds });
    const tick = (seconds: number) =>
      registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: seconds,
        threads: [{ ...running, updatedAt: at(seconds) }],
      });
    const updatedAt = (atom: Atom.Atom<ReadonlyArray<{ readonly updatedAt: string }>>) =>
      registry.get(atom)[0]?.updatedAt;
    tick(1);
    const sidebar = registry.mount(harness.threads.quietThreadShellsAtom);
    const picker = quietThreadShellList(harness.threads.visibleThreadShellsAtom);
    try {
      tick(2);
      expect(updatedAt(harness.threads.quietThreadShellsAtom)).toBe(DateTime.formatIso(at(1)));

      const closePicker = registry.mount(picker);
      const opened = registry.get(picker);
      expect(updatedAt(picker)).toBe(DateTime.formatIso(at(2)));
      tick(3);
      expect(registry.get(picker)).toBe(opened);
      closePicker();
      // Runs the scheduled removal, as the render between closing and reopening would.
      for (const task of scheduled.splice(0)) task();

      const reopen = registry.mount(picker);
      expect(updatedAt(picker)).toBe(DateTime.formatIso(at(3)));
      reopen();
    } finally {
      sidebar();
      registry.dispose();
    }
  });

  it("follows recorded opens in a list that ranks by them, and still holds through ticks", () => {
    const harness = makeHarness();
    const setThread = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [thread],
      });
    const idle: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      activeRunId: null,
      status: "completed",
      lastVisitedAt: v2Now,
    };
    setThread(idle, 1);
    const ranked = quietThreadShellList(harness.threads.visibleThreadShellsAtom, {
      followOpens: true,
    });
    const unranked = quietThreadShellList(harness.threads.visibleThreadShellsAtom);
    const dispose = [harness.registry.mount(ranked), harness.registry.mount(unranked)];
    try {
      const unrankedBefore = harness.registry.get(unranked);
      setThread({ ...idle, opens: { openedAt: 1_000, score: 1, picks: [] } }, 2);
      expect(harness.registry.get(ranked)[0]?.opens?.openedAt).toBe(1_000);
      expect(harness.registry.get(unranked)).toBe(unrankedBefore);

      const runId = RunId.make("ranked-run");
      const running: OrchestrationV2ThreadShell = {
        ...idle,
        opens: { openedAt: 1_000, score: 1, picks: [] },
        latestRunId: runId,
        activeRunId: runId,
        status: "running",
        itemCount: 1,
        visibleItemCount: 1,
      };
      setThread(running, 3);
      const rankedRunning = harness.registry.get(ranked);
      setThread({ ...running, updatedAt: DateTime.add(v2Now, { seconds: 1 }), itemCount: 2 }, 4);
      expect(harness.registry.get(ranked)).toBe(rankedRunning);
    } finally {
      for (const stop of dispose) stop();
      harness.registry.dispose();
    }
  });

  it("keeps a thread's workspace through runs and visits and follows a move", () => {
    const harness = makeHarness();
    const runId = RunId.make("workspace-run");
    const setThread = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [thread],
      });
    const at = (seconds: number) => DateTime.add(v2Now, { seconds });
    setThread(v2ThreadShell, 1);
    const workspaceAtom = harness.threads.threadWorkspaceAtom({
      environmentId,
      threadId: v2ThreadShell.id,
    });
    const dispose = harness.registry.mount(workspaceAtom);
    try {
      const first = harness.registry.get(workspaceAtom);
      setThread({ ...v2ThreadShell, latestRunId: runId, activeRunId: runId, status: "running" }, 2);
      setThread({ ...v2ThreadShell, status: "completed", updatedAt: at(1), itemCount: 9 }, 3);
      setThread({ ...v2ThreadShell, status: "completed", lastVisitedAt: at(2) }, 4);
      expect(harness.registry.get(workspaceAtom)).toBe(first);

      const worktreePath = "/repo/.worktrees/moved";
      setThread({ ...v2ThreadShell, worktreePath }, 5);
      expect(harness.registry.get(workspaceAtom)).toEqual({
        projectId: v2ThreadShell.projectId,
        worktreePath,
      });
    } finally {
      dispose();
      harness.registry.dispose();
    }
  });

  it("keeps the navigation list through streaming ticks and follows the run's end", () => {
    const harness = makeHarness();
    const runId = RunId.make("streaming-navigation-run");
    const running: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
    };
    const idle = { ...v2ThreadShell, id: ThreadId.make("idle-thread") };
    const setThreads = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [idle, thread],
      });
    const at = (seconds: number) => DateTime.add(v2Now, { seconds });
    setThreads(running, 1);
    const listAtom = harness.threads.navigationThreadShellsAtom;
    const dispose = harness.registry.mount(listAtom);
    try {
      const first = harness.registry.get(listAtom);
      expect(first).toHaveLength(2);
      setThreads({ ...running, updatedAt: at(1), itemCount: 4, visibleItemCount: 3 }, 2);
      expect(harness.registry.get(listAtom)).toBe(first);

      setThreads({ ...running, updatedAt: at(2), title: "Renamed" }, 3);
      const renamed = harness.registry.get(listAtom);
      expect(renamed).not.toBe(first);
      expect(renamed[0]).toBe(first[0]);
      expect(renamed[1]?.title).toBe("Renamed");

      setThreads({ ...running, activeRunId: null, status: "completed", updatedAt: at(3) }, 4);
      expect(harness.registry.get(listAtom)[1]?.updatedAt).toBe(DateTime.formatIso(at(3)));
    } finally {
      dispose();
      harness.registry.dispose();
    }
  });

  it("holds quiet and navigation shells through recorded opens while live shells update", () => {
    const harness = makeHarness();
    const idle: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      activeRunId: null,
      status: "completed",
      lastVisitedAt: v2Now,
    };
    const setThread = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [thread],
      });
    setThread(idle, 1);
    const ref = { environmentId, threadId: idle.id };
    const quietAtom = harness.threads.quietThreadShellAtom(ref);
    const quietListAtom = harness.threads.quietThreadShellsAtom;
    const navListAtom = harness.threads.navigationThreadShellsAtom;
    const liveNavListAtom = harness.threads.liveNavigationThreadShellsAtom;
    const liveAtom = harness.threads.threadShellAtom(ref);
    const visibleListAtom = harness.threads.visibleThreadShellsAtom;
    const dispose = [
      harness.registry.mount(quietAtom),
      harness.registry.mount(quietListAtom),
      harness.registry.mount(navListAtom),
      harness.registry.mount(liveNavListAtom),
      harness.registry.mount(liveAtom),
      harness.registry.mount(visibleListAtom),
    ];
    try {
      const quietBefore = harness.registry.get(quietAtom);
      const quietListBefore = harness.registry.get(quietListAtom);
      const navListBefore = harness.registry.get(navListAtom);

      const firstOpen: OrchestrationV2ThreadShell = {
        ...idle,
        opens: { openedAt: 1_000, score: 1, picks: [] },
      };
      setThread(firstOpen, 2);
      expect(harness.registry.get(quietAtom)).toBe(quietBefore);
      expect(harness.registry.get(quietListAtom)).toBe(quietListBefore);
      expect(harness.registry.get(navListAtom)).toBe(navListBefore);
      expect(harness.registry.get(liveAtom)?.opens?.openedAt).toBe(1_000);
      expect(harness.registry.get(visibleListAtom)[0]?.opens?.openedAt).toBe(1_000);
      expect(harness.registry.get(liveNavListAtom)[0]?.opens?.openedAt).toBe(1_000);

      const revisit: OrchestrationV2ThreadShell = {
        ...idle,
        opens: {
          openedAt: 2_000,
          scoredAt: 2_000,
          score: 1.9,
          picks: [{ query: "perf", at: 2_000 }],
        },
      };
      setThread(revisit, 3);
      expect(harness.registry.get(quietAtom)).toBe(quietBefore);
      expect(harness.registry.get(quietListAtom)).toBe(quietListBefore);
      expect(harness.registry.get(navListAtom)).toBe(navListBefore);
      expect(harness.registry.get(liveAtom)?.opens?.openedAt).toBe(2_000);
      expect(harness.registry.get(liveNavListAtom)[0]?.opens?.openedAt).toBe(2_000);

      // A visit mark or rename arriving with an open still updates quiet and navigation shells.
      const visited = { ...revisit, lastVisitedAt: DateTime.add(v2Now, { seconds: 5 }) };
      setThread(visited, 4);
      const quietAfterVisit = harness.registry.get(quietAtom);
      const quietListAfterVisit = harness.registry.get(quietListAtom);
      const navListAfterVisit = harness.registry.get(navListAtom);
      expect(quietAfterVisit).not.toBe(quietBefore);
      expect(quietListAfterVisit).not.toBe(quietListBefore);
      expect(navListAfterVisit).not.toBe(navListBefore);

      const renamed = { ...visited, title: "Renamed thread" };
      setThread(renamed, 5);
      expect(harness.registry.get(quietAtom)?.title).toBe("Renamed thread");
      expect(harness.registry.get(quietListAtom)[0]?.title).toBe("Renamed thread");
      expect(harness.registry.get(navListAtom)[0]?.title).toBe("Renamed thread");
    } finally {
      for (const unmount of dispose) unmount();
      harness.registry.dispose();
    }
  });
});

describe("filterVisibleThreadListThreads", () => {
  it("lists a moved thread once, where it continues", () => {
    const here = EnvironmentId.make("environment-here");
    const there = EnvironmentId.make("environment-there");
    const thread = (envId: EnvironmentId, id: string) => ({
      environmentId: envId,
      id: ThreadId.make(id),
      projectId: "project",
      archivedAt: null,
      lineage: {
        rootThreadId: ThreadId.make(id),
        parentThreadId: null,
        relationshipToParent: null,
      },
    });
    const visible = filterVisibleThreadListThreads([
      {
        ...thread(here, "thread-left-behind"),
        handoff: {
          state: "departed" as const,
          environmentId: there,
          handoffId: "handoff-1",
          label: "There",
          threadId: ThreadId.make("thread-continues"),
        },
      },
      thread(there, "thread-continues"),
    ]);
    expect(visible.map((entry) => entry.id)).toEqual(["thread-continues"]);

    // The source went offline before this client heard of the move, so only the continuation tells.
    const stale = thread(here, "thread-stale");
    const continued = {
      ...thread(there, "thread-continued"),
      movedFrom: { environmentId: here, threadId: stale.id },
    };
    const ids = (environmentId?: EnvironmentId) =>
      filterVisibleThreadListThreads([stale, continued], { environmentId }).map(({ id }) => id);
    expect(ids()).toEqual(["thread-continued"]);
    expect(ids(here)).toEqual(["thread-stale"]);

    // Without the destination's live list, an archived continuation is indistinguishable from an
    // offline one, so the copy left behind stays; display shell lists drop it when the destination
    // lists every unarchived thread.
    const left = {
      ...thread(here, "thread-left"),
      handoff: {
        state: "departed" as const,
        environmentId: there,
        handoffId: "handoff-2",
        label: "There",
        threadId: ThreadId.make("thread-archived-there"),
      },
    };
    const archived = { ...thread(there, "thread-archived-there"), archivedAt: "2026-01-01" };
    expect(filterVisibleThreadListThreads([left, archived]).map((entry) => entry.id)).toEqual([
      "thread-left",
    ]);
  });

  it("lists a thread that moved twice once while the machine in between is not connected", () => {
    const [a, b, c] = ["a", "b", "c"].map((name) => EnvironmentId.make(`environment-${name}`)) as [
      EnvironmentId,
      EnvironmentId,
      EnvironmentId,
    ];
    const thread = (environmentId: EnvironmentId, id: string) => ({
      environmentId,
      id: ThreadId.make(id),
      projectId: "project",
      archivedAt: null,
      lineage: {
        rootThreadId: ThreadId.make(id),
        parentThreadId: null,
        relationshipToParent: null,
      },
    });
    const first = {
      ...thread(a, "thread-first"),
      handoff: {
        state: "departed" as const,
        environmentId: b,
        handoffId: "handoff-1",
        label: "B",
        threadId: ThreadId.make("thread-second"),
      },
    };
    const third = {
      ...thread(c, "thread-third"),
      movedFrom: { environmentId: b, threadId: ThreadId.make("thread-second") },
    };
    expect(filterVisibleThreadListThreads([first, third]).map(({ id }) => id)).toEqual([
      "thread-third",
    ]);
  });
});

describe("runningSubagentCount", () => {
  it("propagates live count changes while streaming and falls back for older servers", () => {
    const { registry, snapshotAtom, threads } = makeHarness();
    const runId = RunId.make("run-streaming");
    const active: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      activityRunStatus: "running",
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
      pendingBackgroundTasks: [],
    };
    const ref = { environmentId, threadId: active.id };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [active] });
    const disposeLive = registry.mount(threads.threadShellAtom(ref));
    const disposeQuiet = registry.mount(threads.quietThreadShellAtom(ref));

    expect(registry.get(threads.threadShellAtom(ref))?.runningSubagentCount).toBe(0);
    expect(registry.get(threads.quietThreadShellAtom(ref))?.runningSubagentCount).toBe(0);

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...active, runningSubagentCount: 3 }],
    });
    expect(registry.get(threads.threadShellAtom(ref))?.runningSubagentCount).toBe(3);
    expect(registry.get(threads.quietThreadShellAtom(ref))?.runningSubagentCount).toBe(3);

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...active }],
    });
    expect(registry.get(threads.threadShellAtom(ref))?.runningSubagentCount).toBe(0);
    expect(registry.get(threads.quietThreadShellAtom(ref))?.runningSubagentCount).toBe(0);

    const legacyWaiting = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      status: "completed",
      pendingBackgroundTasks: [
        { taskId: "sub-1", kind: "subagent" },
        { taskId: "cmd-1", kind: "command" },
      ],
    });
    expect(legacyWaiting.runningSubagentCount).toBe(1);

    const awaitingDelivery = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      status: "completed",
      pendingBackgroundTasks: [{ taskId: "sub-finished", kind: "subagent" }],
      runningSubagentCount: 0,
    });
    expect(awaitingDelivery.runningSubagentCount).toBe(0);

    disposeQuiet();
    disposeLive();
    registry.dispose();
  });
});
