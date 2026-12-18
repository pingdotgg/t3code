import type { ThreadListStatusInput } from "@t3tools/client-runtime/state/thread-status";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { DetailRoutes } from "../../routes.ts";
import { encodeNavigationBarItems } from "../../ui/navigationBar.logic.ts";
import type { ThreadInspectorPreviewTarget } from "./threadInspectorContext.ts";
import {
  buildSideChatsControl,
  createExpandedSideChatsRowStore,
  SIDE_CHATS_CONTROL_ID,
  type SideChatControlThread,
} from "./sideChatsControl.logic.ts";

const ENV_ID = EnvironmentId.make("env-1");
const SIDE_A_ID = ThreadId.make("thread-side-a");
const SIDE_B_ID = ThreadId.make("thread-side-b");
const SIDE_C_ID = ThreadId.make("thread-side-c");
const OTHER_ID = ThreadId.make("thread-other");

const COLORS = {
  approval: "#d97706",
  input: "#4f46e5",
} as const;

type SideChatFixtureOverrides = Partial<
  Pick<SideChatControlThread, "id" | "environmentId" | "title"> & ThreadListStatusInput
>;

function makeSideChat(overrides: SideChatFixtureOverrides = {}): SideChatControlThread {
  return {
    id: SIDE_A_ID,
    environmentId: ENV_ID,
    title: "Investigate logs",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: "connected",
    remoteWorking: false,
    ...overrides,
  };
}

function makeRuntime(
  status: NonNullable<ThreadListStatusInput["runtime"]>["status"],
): NonNullable<ThreadListStatusInput["runtime"]> {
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

describe("buildSideChatsControl", () => {
  it("returns null when there are no side chats", () => {
    const openedInInspector: Array<Extract<ThreadInspectorPreviewTarget, { type: "thread" }>> = [];
    const pushedThreads: Array<DetailRoutes["Thread"]> = [];

    const control = buildSideChatsControl({
      sideChats: [],
      label: "Side chats",
      colors: COLORS,
      canUseInspectorColumn: false,
      resolveLiveSideChat: () => null,
      onOpenInInspector: (target) => openedInInspector.push(target),
      onPushThread: (params) => pushedThreads.push(params),
    });

    expect(control).toBeNull();
    expect(openedInInspector).toEqual([]);
    expect(pushedThreads).toEqual([]);
  });

  it("returns null inside inspectorPreview even if side chats are passed", () => {
    const sideChat = makeSideChat();
    const control = buildSideChatsControl({
      sideChats: [sideChat],
      inspectorPreview: true,
      label: "Side chats",
      colors: COLORS,
      canUseInspectorColumn: false,
      resolveLiveSideChat: () => sideChat,
      onOpenInInspector: () => {},
      onPushThread: () => {},
    });

    expect(control).toBeNull();
  });

  it("returns a pinned 1-tap NavigationAction for a single side chat with semantic tint, accessibility label, and inspector-or-push routing", () => {
    const approvalSideChat = makeSideChat({
      id: SIDE_A_ID,
      title: "Approve migration",
      hasPendingApprovals: true,
    });
    const openedInInspector: Array<Extract<ThreadInspectorPreviewTarget, { type: "thread" }>> = [];
    const pushedThreads: Array<DetailRoutes["Thread"]> = [];

    const inspectorControl = buildSideChatsControl({
      sideChats: [approvalSideChat],
      label: "Side chats",
      colors: COLORS,
      canUseInspectorColumn: true,
      resolveLiveSideChat: (id) => (id === SIDE_A_ID ? approvalSideChat : null),
      onOpenInInspector: (target) => openedInInspector.push(target),
      onPushThread: (params) => pushedThreads.push(params),
    });

    expect(inspectorControl?.kind).toBe("action");
    if (inspectorControl?.kind !== "action") return;
    expect(inspectorControl.action).toEqual({
      id: SIDE_CHATS_CONTROL_ID,
      title: "Side chats",
      systemImage: "bubble.left.and.bubble.right",
      pinOutsideDuoMore: true,
      tintColor: COLORS.approval,
      accessibilityLabel: "Side chats, 1, Needs approval",
    });

    inspectorControl.onPress();
    expect(openedInInspector).toEqual([
      {
        type: "thread",
        environmentId: ENV_ID,
        threadId: SIDE_A_ID,
        title: "Approve migration",
      },
    ]);
    expect(pushedThreads).toEqual([]);

    const inputSideChat = makeSideChat({
      id: SIDE_B_ID,
      title: "Clarify schema",
      hasPendingUserInput: true,
    });
    const pushControl = buildSideChatsControl({
      sideChats: [inputSideChat],
      label: "Side chats",
      colors: COLORS,
      canUseInspectorColumn: false,
      resolveLiveSideChat: (id) => (id === SIDE_B_ID ? inputSideChat : null),
      onOpenInInspector: (target) => openedInInspector.push(target),
      onPushThread: (params) => pushedThreads.push(params),
    });

    expect(pushControl?.kind).toBe("action");
    if (pushControl?.kind !== "action") return;
    expect(pushControl.action).toEqual({
      id: SIDE_CHATS_CONTROL_ID,
      title: "Side chats",
      systemImage: "bubble.left.and.bubble.right",
      pinOutsideDuoMore: true,
      tintColor: COLORS.input,
      accessibilityLabel: "Side chats, 1, Needs your input",
    });

    pushControl.onPress();
    expect(pushedThreads).toEqual([
      {
        environmentId: ENV_ID,
        threadId: SIDE_B_ID,
        title: "Clarify schema",
        subtitle: "",
      },
    ]);
  });

  it("returns a pinned androidInline HeaderMenu for 2+ side chats with status subtitles, attention priority, and stale-entry guard", () => {
    const approvalChat = makeSideChat({
      id: SIDE_A_ID,
      title: "Run deploy",
      hasPendingApprovals: true,
    });
    const inputChat = makeSideChat({
      id: SIDE_B_ID,
      title: "Pick region",
      hasPendingUserInput: true,
    });
    const runningChat = makeSideChat({
      id: SIDE_C_ID,
      title: "Tail metrics",
      runtime: makeRuntime("running"),
    });
    const idleChat = makeSideChat({
      id: OTHER_ID,
      title: "Notes",
    });

    let liveChats: ReadonlyArray<SideChatControlThread> = [
      approvalChat,
      inputChat,
      runningChat,
      idleChat,
    ];
    const pushedThreads: Array<DetailRoutes["Thread"]> = [];

    const control = buildSideChatsControl({
      sideChats: liveChats,
      label: "Side chats",
      colors: COLORS,
      canUseInspectorColumn: false,
      resolveLiveSideChat: (id) => liveChats.find((chat) => chat.id === id) ?? null,
      onOpenInInspector: () => {},
      onPushThread: (params) => pushedThreads.push(params),
    });

    expect(control?.kind).toBe("menu");
    if (control?.kind !== "menu") return;
    expect(control.menu).toMatchObject({
      id: SIDE_CHATS_CONTROL_ID,
      title: "Side chats",
      icon: "bubble.left.and.bubble.right",
      androidInline: true,
      pinOutsideDuoMore: true,
      tintColor: COLORS.approval,
      accessibilityLabel: "Side chats, 4, Needs approval",
    });
    expect(
      control.menu.items.map(({ id, title, icon, subtitle }) => ({ id, title, icon, subtitle })),
    ).toEqual([
      {
        id: `side-chat:${SIDE_A_ID}`,
        title: "Run deploy",
        icon: "bubble.left",
        subtitle: "Needs approval",
      },
      {
        id: `side-chat:${SIDE_B_ID}`,
        title: "Pick region",
        icon: "bubble.left",
        subtitle: "Needs your input",
      },
      {
        id: `side-chat:${SIDE_C_ID}`,
        title: "Tail metrics",
        icon: "bubble.left",
        subtitle: "Working",
      },
      {
        id: `side-chat:${OTHER_ID}`,
        title: "Notes",
        icon: "bubble.left",
        subtitle: undefined,
      },
    ]);

    // Stale entry deleted while menu is open does not navigate.
    liveChats = [approvalChat, { ...runningChat, title: "Tail metrics (updated)" }, idleChat];
    control.menu.items[1]!.onPress();
    expect(pushedThreads).toEqual([]);

    // Live entry uses the latest live shell title.
    control.menu.items[2]!.onPress();
    expect(pushedThreads).toEqual([
      {
        environmentId: ENV_ID,
        threadId: SIDE_C_ID,
        title: "Tail metrics (updated)",
        subtitle: "",
      },
    ]);

    // Verifies NavigationBar encodes the 2+ menu inline in the pre-tool-group slot on Android too.
    const encodedAndroid = encodeNavigationBarItems({
      platformOs: "android",
      actions: [{ id: "files", title: "Files", systemImage: "folder" }],
      menus: [
        control.menu,
        {
          id: "git",
          title: "Git",
          icon: "point.topleft.down.curvedto.point.bottomright.up",
          items: [
            { id: "git:open", title: "Git", icon: "arrow.triangle.branch", onPress: () => {} },
          ],
        },
      ],
    });
    expect(encodedAndroid.effectiveActions.map((action) => action.id)).toEqual([
      "__menu__:side-chats",
      "files",
    ]);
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
