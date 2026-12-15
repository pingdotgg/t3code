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
import { threadKey } from "./entities.ts";
import { presentThreadShell } from "./models.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";
import { canSnooze, effectiveSnoozed } from "./threadSettled.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { filterVisibleThreadListThreads } from "./threadList.ts";
import { resolveThreadListStatus } from "./threadStatus.ts";
import { childThreadInputsTitle, createEnvironmentThreadShellAtoms } from "./threadShell.ts";

const environmentId = EnvironmentId.make("environment-v2");
const remoteEnvironmentId = EnvironmentId.make("remote-environment-v2");
const otherProjectId = ProjectId.make("other-project");

function makeHarness(
  environmentIds: ReadonlyArray<EnvironmentId> = [environmentId],
  backgroundHiddenThreadTagsAtom?: Atom.Atom<ReadonlyArray<string> | null>,
) {
  const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase>("connected"),
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(v2ShellSnapshot),
  );
  const threadGroupsEnabledAtom = Atom.family((_environmentId: EnvironmentId) => Atom.make(true));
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
    threadGroupsEnabledAtom,
    threads: createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom,
      connectionPhaseAtom,
      hiddenThreadTagsAtom: () => Atom.make(null),
      ...(backgroundHiddenThreadTagsAtom === undefined ? {} : { backgroundHiddenThreadTagsAtom }),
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
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [raw] });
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
      ].filter((thread) => thread?.environmentId === environmentId),
    );
    const dispose = registry.mount(reads);
    const before = registry.get(threads.threadShellAtom(ref));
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

  it("keeps navigation stable on hidden subagent updates and retains user forks", () => {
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
    const snapshot = { ...v2ShellSnapshot, threads: [root, child, fork] };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    const before = registry.get(threads.navigationThreadShellsAtom);
    expect(before.map((thread) => thread.id)).toEqual([root.id, fork.id]);
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [root, { ...child, title: "Child streaming" }, fork],
    });
    expect(registry.get(threads.navigationThreadShellsAtom)).toBe(before);
    expect(registry.get(threads.threadShellsAtom)).toHaveLength(3);
    dispose();
    registry.dispose();
  });

  it("keeps a live subagent question inside the parent without flagging its thread", () => {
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
        id: RuntimeRequestId.make("question"),
        kind: "user_input" as const,
        createdAt: v2Now,
      },
    };
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: root.id });
    const dispose = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    expect(
      registry.get(threads.threadShellAtom({ environmentId, threadId: root.id }))
        ?.pendingSubagentRequest,
    ).toBeNull();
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

  it("flags the parent while a live subagent waits on a secret card", () => {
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

  it("keeps sidebarSideChatsAtom stable across streaming updates while surfacing completion, visit, and archive changes", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const later = DateTime.makeUnsafe("2026-01-01T00:05:00.000Z");
    const parentRef = { environmentId, threadId: root.id };
    const sideChat = {
      ...root,
      id: ThreadId.make("sidebar-side-chat"),
      status: "running" as const,
      activityRunStatus: "running" as const,
      latestRunId: RunId.make("sidebar-side-chat-run"),
      itemCount: 1,
      visibleItemCount: 1,
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    };
    const sidebarSideChats = threads.sidebarSideChatsAtom(parentRef);
    const dispose = registry.mount(sidebarSideChats);

    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, sideChat] });
    const first = registry.get(sidebarSideChats);
    expect(first.map((thread) => thread.id)).toEqual([sideChat.id]);

    // Streaming bumps item counts and timestamps: array reference stays stable.
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [
        root,
        {
          ...sideChat,
          itemCount: 4,
          visibleItemCount: 3,
          updatedAt: later,
        },
      ],
    });
    expect(registry.get(sidebarSideChats)).toBe(first);

    // Completing updates immediately.
    const completed = {
      ...sideChat,
      status: "completed" as const,
      activityRunStatus: null,
      latestRunCompletedAt: later,
      updatedAt: later,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, completed] });
    const afterComplete = registry.get(sidebarSideChats);
    expect(afterComplete).not.toBe(first);
    expect(afterComplete[0]?.latestRun?.status).toBe("completed");

    // Archiving removes it from the sidebar side-chat list.
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...completed, archivedAt: later }],
    });
    expect(registry.get(sidebarSideChats)).toEqual([]);

    dispose();
    registry.dispose();
  });

  it("excludes background-hidden side chats under visible parents and updates when the filter toggles", () => {
    const backgroundTagsAtom = Atom.make<ReadonlyArray<string> | null>(["background"]);
    const { registry, threads, snapshotAtom } = makeHarness([environmentId], backgroundTagsAtom);
    const root = v2ThreadShell;
    const parentRef = { environmentId, threadId: root.id };
    const normalSideChat = {
      ...root,
      id: ThreadId.make("sidebar-side-chat-normal"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    };
    const backgroundSideChat = {
      ...normalSideChat,
      id: ThreadId.make("sidebar-side-chat-bg"),
      tags: ["background"],
    };
    const sidebarSideChats = threads.sidebarSideChatsAtom(parentRef);
    const dispose = registry.mount(sidebarSideChats);
    try {
      registry.set(snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        threads: [root, normalSideChat, backgroundSideChat],
      });
      expect(registry.get(sidebarSideChats).map((thread) => thread.id)).toEqual([
        normalSideChat.id,
      ]);

      registry.set(backgroundTagsAtom, null);
      expect(registry.get(sidebarSideChats).map((thread) => thread.id)).toEqual([
        normalSideChat.id,
        backgroundSideChat.id,
      ]);

      registry.set(backgroundTagsAtom, ["background"]);
      expect(registry.get(sidebarSideChats).map((thread) => thread.id)).toEqual([
        normalSideChat.id,
      ]);
    } finally {
      dispose();
      registry.dispose();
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
    expect(resolveThreadListStatus(login)).toBe("input");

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

  it("tracks background-tagged threads and their children without tripping strict privacy or streaming rescans", () => {
    const backgroundTagsAtom = Atom.make<ReadonlyArray<string> | null>(["background"]);
    const { registry, snapshotAtom, threads } = makeHarness([environmentId], backgroundTagsAtom);
    const runId = RunId.make("bg-stream");
    const normal = { ...v2ThreadShell, id: ThreadId.make("normal"), tags: [] };
    const bgParent: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("bg-parent"),
      tags: ["background"],
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
    };
    const bgChild = {
      ...v2ThreadShell,
      id: ThreadId.make("bg-child"),
      tags: [],
      lineage: {
        rootThreadId: bgParent.id,
        parentThreadId: bgParent.id,
        relationshipToParent: "subagent" as const,
      },
    };
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      snapshotSequence: 1,
      threads: [normal, bgParent, bgChild],
    });
    const dispose = registry.mount(threads.backgroundHiddenThreadKeysAtom);
    try {
      expect(registry.get(threads.hiddenThreadKeysAtom).size).toBe(0);
      expect(registry.get(threads.anyEnvironmentHidingAtom)).toBe(false);
      expect(registry.get(threads.visibleThreadShellsAtom).map((t) => t.id)).toEqual([
        normal.id,
        bgParent.id,
        bgChild.id,
      ]);
      expect(registry.get(threads.quietThreadShellsAtom).map((t) => t.id)).toEqual([
        normal.id,
        bgParent.id,
        bgChild.id,
      ]);
      expect(registry.get(threads.navigationThreadShellsAtom).map((t) => t.id)).toEqual([
        normal.id,
        bgParent.id,
      ]);
      const firstKeys = registry.get(threads.backgroundHiddenThreadKeysAtom);
      expect([...firstKeys]).toEqual(
        expect.arrayContaining([
          threadKey({ environmentId, threadId: bgParent.id }),
          threadKey({ environmentId, threadId: bgChild.id }),
        ]),
      );

      // Streaming ticks keep the exact same key set without recomputing visibility.
      registry.set(snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: 2,
        threads: [
          normal,
          { ...bgParent, updatedAt: DateTime.add(v2Now, { seconds: 1 }), itemCount: 5 },
          bgChild,
        ],
      });
      expect(registry.get(threads.backgroundHiddenThreadKeysAtom)).toBe(firstKeys);

      registry.set(backgroundTagsAtom, null);
      expect(registry.get(threads.backgroundHiddenThreadKeysAtom).size).toBe(0);
    } finally {
      dispose();
      registry.dispose();
    }
  });

  it("hides a directly background-tagged delegated task even when its untagged parent is loaded", () => {
    const backgroundTagsAtom = Atom.make<ReadonlyArray<string> | null>(["background"]);
    const { registry, snapshotAtom, threads } = makeHarness(
      [environmentId, remoteEnvironmentId],
      backgroundTagsAtom,
    );
    const archivedParent = {
      ...v2ThreadShell,
      id: ThreadId.make("archived-parent"),
      archivedAt: v2Now,
      tags: [],
    };
    const delegatedTask = {
      ...v2ThreadShell,
      id: ThreadId.make("delegated-bg"),
      tags: ["background"],
      delegatedFrom: {
        environmentId,
        threadId: archivedParent.id,
        title: archivedParent.title,
      },
    };
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [archivedParent],
    });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [delegatedTask],
    });
    const dispose = registry.mount(threads.backgroundHiddenThreadKeysAtom);
    try {
      expect([...registry.get(threads.backgroundHiddenThreadKeysAtom)]).toEqual([
        threadKey({ environmentId: remoteEnvironmentId, threadId: delegatedTask.id }),
      ]);
    } finally {
      dispose();
      registry.dispose();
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

    // An archived continuation is not listed, so the copy left behind still is.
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
