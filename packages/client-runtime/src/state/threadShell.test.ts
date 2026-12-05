import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";
import { presentThreadShell } from "./models.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { canSnooze, effectiveSnoozed } from "./threadSettled.ts";
import {
  childThreadInputsTitle,
  createEnvironmentThreadShellAtoms,
  quietThreadShellList,
  resolveListedAncestorThreadRef,
  sameQuietThread,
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
    threads: createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom,
      connectionPhaseAtom,
      hiddenThreadTagsAtom: () => Atom.make(null),
    }),
  };
}

describe("v2 thread shell lists", () => {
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

  it("drops an open thread's point reads once its environment is removed", () => {
    const { registry, threads, catalogValueAtom } = makeHarness();
    const ref = { environmentId, threadId: v2ThreadShell.id };
    const reads = Atom.make((get) => ({
      shell: get(threads.threadShellAtom(ref)),
      quiet: get(threads.quietThreadShellAtom(ref)),
      listed: get(threads.threadShellsAtom).some((thread) => thread.id === ref.threadId),
    }));
    const dispose = registry.mount(reads);
    expect(registry.get(reads).quiet).not.toBeNull();

    // The open thread screen keeps the snapshot subscribed after the catalog drops the entry.
    registry.set(catalogValueAtom, { isReady: true, entries: new Map() });

    expect(registry.get(reads)).toEqual({ shell: null, quiet: null, listed: false });
    dispose();
    registry.dispose();
  });

  it("builds no child index while no child asks for input", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    let parentIdReads = 0;
    const child = {
      ...v2ThreadShell,
      id: ThreadId.make("child"),
      creationSource: "mcp" as const,
      lineage: {
        rootThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
        // Nothing is pending, so only the child index would read parent ids.
        get parentThreadId() {
          parentIdReads++;
          return v2ThreadShell.id;
        },
      },
    };
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: v2ThreadShell.id });
    const dispose = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [v2ThreadShell, child],
    });
    expect(registry.get(inputs)).toEqual([]);
    expect(parentIdReads).toBe(0);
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
    const done = child(null);
    expect(done.runtime).toBeNull();
    expect(isThreadWorking(done)).toBe(false);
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
    expect(plain.runtime?.status).toBe("idle");
    expect(plain.hasPendingUserInput).toBe(false);
    const login = waiting({ needsUserAction: true });
    expect(isThreadWorking(login)).toBe(false);
    expect(login.runtime?.status).toBe("idle");
    expect(login.hasPendingUserInput).toBe(true);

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
    const withQuestion = snoozed(["2026-12-07T10:00:00.000Z"], "2026-12-07T10:30:00.000Z");
    expect(withQuestion.hasPendingUserInput).toBe(true);
    expect(withQuestion.source.pendingRuntimeRequest?.kind).toBe("user_input");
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
    expect(isThreadWorking(registry.get(parent)!)).toBe(false);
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
      threads: [
        root,
        child,
        { ...ended, pendingBackgroundTasks: [{ taskId: "task:background", kind: "subagent" }] },
      ],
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

  it("lists a task a linked environment runs for a listed thread under that thread", () => {
    const { registry, threads, snapshotAtom, catalogValueAtom } = makeHarness([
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

  it("brings an approval up a chain of tasks across three environments to its root", () => {
    const thirdEnvironmentId = EnvironmentId.make("third-environment-v2");
    const { registry, threads, snapshotAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
      thirdEnvironmentId,
    ]);
    const root = v2ThreadShell;
    const running = {
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
    };
    const task = {
      ...v2ThreadShell,
      ...running,
      id: ThreadId.make("remote-task"),
      delegatedFrom: { environmentId, threadId: root.id, title: root.title },
    };
    const nestedTask = {
      ...v2ThreadShell,
      ...running,
      id: ThreadId.make("third-task"),
      delegatedFrom: { environmentId: remoteEnvironmentId, threadId: task.id, title: task.title },
    };
    // A task the middle one delegates back to the root's own environment.
    const returningTask = {
      ...nestedTask,
      id: ThreadId.make("returning-task"),
    };
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root] });
    registry.set(snapshotAtom(remoteEnvironmentId), { ...v2ShellSnapshot, threads: [task] });
    registry.set(snapshotAtom(thirdEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...nestedTask, pendingRuntimeRequest: approval }],
    });
    const rootRef = { environmentId, threadId: root.id };
    const taskRef = { environmentId: remoteEnvironmentId, threadId: task.id };
    const disposeRoot = registry.mount(threads.threadShellAtom(rootRef));
    const disposeTask = registry.mount(threads.threadShellAtom(taskRef));
    expect(registry.get(threads.threadShellAtom(taskRef))?.pendingSubagentRequest).toBe("approval");
    expect(registry.get(threads.threadShellAtom(rootRef))?.pendingSubagentRequest).toBe("approval");

    // Once it is answered, neither stays flagged.
    registry.set(snapshotAtom(thirdEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [nestedTask],
    });
    expect(registry.get(threads.threadShellAtom(rootRef))?.pendingSubagentRequest).toBeNull();

    // Environments that delegate to each other still settle on the root's flag.
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...returningTask, pendingRuntimeRequest: approval }],
    });
    expect(registry.get(threads.threadShellAtom(rootRef))?.pendingSubagentRequest).toBe("approval");
    disposeTask();
    disposeRoot();
    registry.dispose();
  });

  it.each([
    { reason: "switched-off", state: { enabled: false } },
    {
      reason: "unsupported",
      state: { enabled: true, unsupportedReason: "Use a compatible client." },
    },
  ])("leaves $reason environments out of navigation until restored", ({ state }) => {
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
  });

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

  it("keeps the quiet shell list through streaming ticks", () => {
    const harness = makeHarness();
    const runId = RunId.make("streaming-list-run");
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
    setThread(running, 1);
    const listAtom = harness.threads.quietThreadShellsAtom;
    const dispose = harness.registry.mount(listAtom);
    try {
      const first = harness.registry.get(listAtom);
      expect(first).toHaveLength(1);
      setThread({ ...running, updatedAt: DateTime.add(v2Now, { seconds: 1 }), itemCount: 4 }, 2);
      expect(harness.registry.get(listAtom)).toBe(first);

      setThread({ ...running, title: "Renamed" }, 3);
      expect(harness.registry.get(listAtom)).not.toBe(first);
      expect(harness.registry.get(listAtom)[0]?.title).toBe("Renamed");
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
});

describe("resolveListedAncestorThreadRef", () => {
  type Thread = Parameters<typeof resolveListedAncestorThreadRef>[1][number];
  const otherEnvironmentId = EnvironmentId.make("environment-other");
  const ref = (environment: EnvironmentId, threadId: ThreadId) => ({
    environmentId: environment,
    threadId,
  });
  const listed = (
    id: string,
    environment = environmentId,
    overrides?: Partial<Thread>,
  ): Thread => ({
    id: ThreadId.make(id),
    environmentId: environment,
    lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
    archivedAt: null,
    delegatedFrom: null,
    ...overrides,
  });
  const subagentOf = (id: string, parentId: ThreadId, environment = environmentId) =>
    listed(id, environment, {
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
    });
  const rowOf = (threadId: ThreadId, environment: EnvironmentId, threads: readonly Thread[]) =>
    resolveListedAncestorThreadRef(ref(environment, threadId), threads);

  it("maps an open subagent to its nearest listed ancestor", () => {
    const root = listed("thread-root");
    const fork = listed("thread-fork", environmentId, {
      lineage: { rootThreadId: root.id, parentThreadId: root.id, relationshipToParent: "fork" },
    });
    const child = subagentOf("thread-child", root.id);
    const grandchild = subagentOf("thread-grandchild", child.id);
    const forkChild = subagentOf("thread-fork-child", fork.id);
    const orphan = subagentOf("thread-orphan", ThreadId.make("thread-missing"));
    const elsewhere = subagentOf("thread-elsewhere", root.id, otherEnvironmentId);
    const threads = [root, fork, child, grandchild, forkChild, orphan, elsewhere];

    expect(rowOf(child.id, environmentId, threads)).toEqual(ref(environmentId, root.id));
    expect(rowOf(grandchild.id, environmentId, threads)).toEqual(ref(environmentId, root.id));
    expect(rowOf(forkChild.id, environmentId, threads)).toEqual(ref(environmentId, fork.id));
    expect(rowOf(elsewhere.id, otherEnvironmentId, threads)).toEqual(
      ref(otherEnvironmentId, elsewhere.id),
    );
    expect(rowOf(orphan.id, environmentId, threads)).toEqual(ref(environmentId, orphan.id));
    const loopA = subagentOf("thread-loop-a", ThreadId.make("thread-loop-b"));
    const loopB = subagentOf("thread-loop-b", loopA.id);
    expect(rowOf(loopA.id, environmentId, [loopA, loopB])).toEqual(ref(environmentId, loopA.id));
  });

  it("maps an open task a linked environment delegated to its listed parent", () => {
    const parent = listed("thread-parent", remoteEnvironmentId);
    const task = listed("thread-task", environmentId, {
      delegatedFrom: { environmentId: remoteEnvironmentId, threadId: parent.id, title: "Parent" },
    });

    expect(rowOf(task.id, environmentId, [parent, task])).toEqual(
      ref(remoteEnvironmentId, parent.id),
    );
  });
});

describe("sameQuietThread", () => {
  it("ignores opens-only changes whether idle or running", () => {
    const base: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      itemCount: 2,
      visibleItemCount: 2,
      opens: null,
    };
    const opened: OrchestrationV2ThreadShell = {
      ...base,
      opens: { openedAt: 1, score: 1, picks: [{ query: "upl", at: 1 }] },
    };

    expect(sameQuietThread(base, opened, false)).toBe(true);
    expect(sameQuietThread(base, opened, true)).toBe(true);
    expect(
      sameQuietThread(
        opened,
        { ...base, updatedAt: DateTime.makeUnsafe("2026-03-20T00:00:05.000Z"), itemCount: 3 },
        true,
      ),
    ).toBe(true);
    expect(sameQuietThread(base, { ...opened, title: "Renamed" }, true)).toBe(false);
  });
});
