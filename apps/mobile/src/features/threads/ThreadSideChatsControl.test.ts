import {
  EnvironmentId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type { ThreadRuntimeSummary } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSideChatsControl,
  createExpandedSideChatsRowStore,
  type SideChatControlItem,
  type SideChatsControlColors,
} from "./sideChatsControl";

const ENV_ID = EnvironmentId.make("env-1");

const COLORS: SideChatsControlColors = {
  "--color-warning-foreground": "#f59e0b",
  "--color-primary-text": "#2563eb",
};

function makeRuntime(status: ThreadRuntimeSummary["status"]): ThreadRuntimeSummary {
  return {
    status,
    activeRunId:
      status === "preparing" ||
      status === "queued" ||
      status === "starting" ||
      status === "running" ||
      status === "waiting"
        ? RunId.make("run-active")
        : null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: null,
    lastError: null,
    updatedAt: "2026-12-17T00:00:00.000Z",
  };
}

function makeSideChat(
  id: string,
  title: string,
  overrides: Partial<SideChatControlItem> = {},
): SideChatControlItem {
  return {
    id: ThreadId.make(id),
    environmentId: ENV_ID,
    title,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    pendingBackgroundTasks: [],
    source: { pendingRuntimeRequest: null },
    ...overrides,
  };
}

describe("buildSideChatsControl", () => {
  it("returns null when there are no side chats or no live parent thread", () => {
    const opened: Array<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }> =
      [];

    expect(
      buildSideChatsControl({
        sideChats: [],
        colors: COLORS,
        onOpenSideChat: (target) => opened.push(target),
      }),
    ).toBeNull();

    expect(
      buildSideChatsControl({
        hasLiveThread: false,
        sideChats: [makeSideChat("sc-1", "Quick check")],
        colors: COLORS,
        onOpenSideChat: (target) => opened.push(target),
      }),
    ).toBeNull();
  });

  it("returns a single-tap pinned AppBarAction when there is 1 side chat", () => {
    const opened: Array<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }> =
      [];
    const idleSideChat = makeSideChat("sc-1", "Investigate crash");

    const idleControl = buildSideChatsControl({
      sideChats: [idleSideChat],
      colors: COLORS,
      onOpenSideChat: (target) => opened.push(target),
    });

    expect(idleControl?.kind).toBe("action");
    if (idleControl?.kind !== "action") return;
    expect(idleControl.action).toMatchObject({
      id: "thread-side-chats",
      title: "Side chats",
      accessibilityLabel: "Side chats, 1",
      icon: "bubble.left.and.bubble.right",
      separateBackground: true,
      pinOutsideDuoMore: true,
    });
    expect("subtitle" in idleControl.action).toBe(false);
    expect("tintColor" in idleControl.action).toBe(false);

    idleControl.action.onPress();
    expect(opened).toEqual([{ environmentId: ENV_ID, threadId: ThreadId.make("sc-1") }]);

    let liveSingle: ReadonlyArray<SideChatControlItem> = [idleSideChat];
    const guardedControl = buildSideChatsControl({
      sideChats: liveSingle,
      getLiveSideChats: () => liveSingle,
      colors: COLORS,
      onOpenSideChat: (target) => opened.push(target),
    });
    liveSingle = [];
    if (guardedControl?.kind === "action") guardedControl.action.onPress();
    expect(opened).toEqual([{ environmentId: ENV_ID, threadId: ThreadId.make("sc-1") }]);

    const workingControl = buildSideChatsControl({
      sideChats: [makeSideChat("sc-1", "Investigate crash", { runtime: makeRuntime("running") })],
      colors: COLORS,
      onOpenSideChat: () => {},
    });
    expect(workingControl?.kind).toBe("action");
    if (workingControl?.kind !== "action") return;
    expect(workingControl.action.subtitle).toBe("Working");
    expect(workingControl.action.accessibilityLabel).toBe("Side chats, 1");
    expect("tintColor" in workingControl.action).toBe(false);

    const approvalControl = buildSideChatsControl({
      sideChats: [makeSideChat("sc-1", "Investigate crash", { hasPendingApprovals: true })],
      colors: COLORS,
      onOpenSideChat: () => {},
    });
    expect(approvalControl?.kind).toBe("action");
    if (approvalControl?.kind !== "action") return;
    expect(approvalControl.action.subtitle).toBe("Needs approval");
    expect(approvalControl.action.accessibilityLabel).toBe("Side chats, 1, Needs approval");
    expect(approvalControl.action.tintColor).toBe(COLORS["--color-warning-foreground"]);

    const inputControl = buildSideChatsControl({
      sideChats: [
        makeSideChat("sc-1", "Investigate crash", {
          hasPendingUserInput: true,
          source: {
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-1"),
              kind: "user_input",
              createdAt: DateTime.makeUnsafe("2026-12-17T00:00:00.000Z"),
            },
          },
        }),
      ],
      colors: COLORS,
      onOpenSideChat: () => {},
    });
    expect(inputControl?.kind).toBe("action");
    if (inputControl?.kind !== "action") return;
    expect(inputControl.action.subtitle).toBe("Needs your input");
    expect(inputControl.action.accessibilityLabel).toBe("Side chats, 1, Needs your input");
    expect(inputControl.action.tintColor).toBe(COLORS["--color-primary-text"]);
  });

  it("returns a pinned AppBarMenu with per-item statuses, attention tint, and stale-entry guard when there are 2+ side chats", () => {
    const approvalChat = makeSideChat("sc-1", "Run migration", { hasPendingApprovals: true });
    const inputChat = makeSideChat("sc-2", "Clarify API", { hasPendingUserInput: true });
    const workingChat = makeSideChat("sc-3", "Benchmark build", {
      runtime: makeRuntime("running"),
    });
    const idleChat = makeSideChat("sc-4", "Notes");

    let liveSideChats: ReadonlyArray<SideChatControlItem> = [
      approvalChat,
      inputChat,
      workingChat,
      idleChat,
    ];
    const opened: Array<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }> =
      [];

    const control = buildSideChatsControl({
      sideChats: liveSideChats,
      getLiveSideChats: () => liveSideChats,
      colors: COLORS,
      onOpenSideChat: (target) => opened.push(target),
    });

    expect(control?.kind).toBe("menu");
    if (control?.kind !== "menu") return;
    expect(control.menu).toMatchObject({
      title: "Side chats",
      accessibilityLabel: "Side chats, 4, Needs approval",
      icon: "bubble.left.and.bubble.right",
      separateBackground: true,
      pinOutsideDuoMore: true,
      tintColor: COLORS["--color-warning-foreground"],
    });
    expect(control.menu.items).toHaveLength(4);

    const [first, second, third, fourth] = control.menu.items;
    expect(first).toMatchObject({
      id: "sc-1",
      title: "Run migration",
      icon: "bubble.left",
      subtitle: "Needs approval",
    });
    expect(second).toMatchObject({
      id: "sc-2",
      title: "Clarify API",
      icon: "bubble.left",
      subtitle: "Needs your input",
    });
    expect(third).toMatchObject({
      id: "sc-3",
      title: "Benchmark build",
      icon: "bubble.left",
      subtitle: "Working",
    });
    expect(fourth).toMatchObject({
      id: "sc-4",
      title: "Notes",
      icon: "bubble.left",
    });
    expect(fourth && "subtitle" in fourth).toBe(false);

    if (first && "onPress" in first) first.onPress();
    expect(opened).toEqual([{ environmentId: ENV_ID, threadId: ThreadId.make("sc-1") }]);

    liveSideChats = [approvalChat, workingChat, idleChat];
    if (second && "onPress" in second) second.onPress();
    expect(opened).toEqual([{ environmentId: ENV_ID, threadId: ThreadId.make("sc-1") }]);
  });
});

describe("createExpandedSideChatsRowStore", () => {
  it("persists explicit Side chats row expansion per parent thread until dismissed", () => {
    const store = createExpandedSideChatsRowStore(2);
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });

    expect(store.isExpanded("env-1:parent-a")).toBe(false);
    expect(store.isExpanded(null)).toBe(false);

    // Expanding parent A persists across switches to another thread and back.
    expect(store.toggleExpanded("env-1:parent-a")).toBe(true);
    expect(store.isExpanded("env-1:parent-a")).toBe(true);
    expect(store.isExpanded("env-1:parent-b")).toBe(false);
    expect(notifications).toBe(1);

    // Redundant setExpanded(true) does not emit duplicate notifications.
    store.setExpanded("env-1:parent-a", true);
    expect(notifications).toBe(1);

    // Bounded capacity evicts oldest expanded key when exceeded.
    store.setExpanded("env-1:parent-b", true);
    store.setExpanded("env-1:parent-c", true);
    expect(store.isExpanded("env-1:parent-a")).toBe(false);
    expect(store.isExpanded("env-1:parent-b")).toBe(true);
    expect(store.isExpanded("env-1:parent-c")).toBe(true);

    // Explicit dismissal collapses only the dismissed parent thread.
    store.setExpanded("env-1:parent-b", false);
    expect(store.isExpanded("env-1:parent-b")).toBe(false);
    expect(store.isExpanded("env-1:parent-c")).toBe(true);

    // Toggle off also dismisses and unsubscribing stops further notifications.
    const beforeUnsubscribe = notifications;
    unsubscribe();
    expect(store.toggleExpanded("env-1:parent-c")).toBe(false);
    expect(store.isExpanded("env-1:parent-c")).toBe(false);
    expect(notifications).toBe(beforeUnsubscribe);
  });
});
