import type { ThreadListStatusInput } from "@t3tools/client-runtime/state/thread-status";
import { EnvironmentId, ProviderInstanceId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { DetailRoutes } from "../../routes.ts";
import { encodeNavigationBarItems } from "../../ui/navigationBar.logic.ts";
import type { ThreadInspectorPreviewTarget } from "./threadInspectorContext.ts";
import {
  buildSideChatsControl,
  buildSideChatTitleMenu,
  DELETE_SIDE_CHAT_TITLE_MENU_ID,
  resolveDeletedSideChatExit,
  shouldClearPreviewedSideChat,
  shouldShowListedThreadTitleMenu,
  SIDE_CHATS_CONTROL_ID,
  type SideChatControlThread,
  threadHeaderTrailingButtonCount,
} from "./sideChatsControl.logic.ts";

const ENV_ID = EnvironmentId.make("env-1");
const PARENT_ID = ThreadId.make("thread-parent");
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

  it("omits tintColor and keeps count-only accessibility label when no side chat needs attention", () => {
    const runningSideChat = makeSideChat({
      runtime: makeRuntime("running"),
    });

    const control = buildSideChatsControl({
      sideChats: [runningSideChat],
      label: "Side chats",
      colors: COLORS,
      canUseInspectorColumn: false,
      resolveLiveSideChat: () => runningSideChat,
      onOpenInInspector: () => {},
      onPushThread: () => {},
    });

    expect(control?.kind).toBe("action");
    if (control?.kind !== "action") return;
    expect("tintColor" in control.action).toBe(false);
    expect(control.action.accessibilityLabel).toBe("Side chats, 1");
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

  it("still builds the Side chats control for departed or read-only parent threads whenever side chats exist", () => {
    const guestWaitingChat = makeSideChat({
      id: SIDE_A_ID,
      title: "Guest question",
      pendingGuestMessageCount: 1,
    });

    const control = buildSideChatsControl({
      sideChats: [guestWaitingChat],
      label: "Side chats",
      colors: COLORS,
      canUseInspectorColumn: true,
      resolveLiveSideChat: () => guestWaitingChat,
      onOpenInInspector: () => {},
      onPushThread: () => {},
    });

    expect(control?.kind).toBe("action");
    if (control?.kind !== "action") return;
    expect(control.action.tintColor).toBe(COLORS.input);
    expect(control.action.pinOutsideDuoMore).toBe(true);
    expect(control.action.accessibilityLabel).toBe("Side chats, 1, Needs your input");
  });
});

describe("threadHeaderTrailingButtonCount", () => {
  it("counts the Side chats button for both 1-tap action and 2+ menu layouts", () => {
    // 0 side chats: Files + Git + Terminal = 3
    expect(
      threadHeaderTrailingButtonCount({
        inspectorPreview: false,
        headerActionCount: 1,
        hasTerminalMenu: true,
        hasSideChatsMenu: false,
        hasInspectorMoreMenu: false,
      }),
    ).toBe(3);

    // 1 side chat (action included in headerActionCount): Side chats + Files + Git + Terminal = 4
    expect(
      threadHeaderTrailingButtonCount({
        inspectorPreview: false,
        headerActionCount: 2,
        hasTerminalMenu: true,
        hasSideChatsMenu: false,
        hasInspectorMoreMenu: false,
      }),
    ).toBe(4);

    // 2+ side chats (menu outside headerActionCount): Side chats menu + Files + Git + Terminal = 4
    expect(
      threadHeaderTrailingButtonCount({
        inspectorPreview: false,
        headerActionCount: 1,
        hasTerminalMenu: true,
        hasSideChatsMenu: true,
        hasInspectorMoreMenu: false,
      }),
    ).toBe(4);

    // Inspector preview: Expand + Close (+ optional More actions)
    expect(
      threadHeaderTrailingButtonCount({
        inspectorPreview: true,
        headerActionCount: 1,
        hasTerminalMenu: false,
        hasSideChatsMenu: false,
        hasInspectorMoreMenu: false,
      }),
    ).toBe(2);
    expect(
      threadHeaderTrailingButtonCount({
        inspectorPreview: true,
        headerActionCount: 1,
        hasTerminalMenu: false,
        hasSideChatsMenu: false,
        hasInspectorMoreMenu: true,
      }),
    ).toBe(3);
  });
});

describe("buildSideChatTitleMenu", () => {
  const sideChatThread = {
    lineage: {
      sideChat: true,
      parentThreadId: PARENT_ID,
      rootThreadId: PARENT_ID,
      relationshipToParent: "fork" as const,
    },
  };
  const listedThread = {
    lineage: {
      sideChat: false,
      parentThreadId: null,
      rootThreadId: PARENT_ID,
      relationshipToParent: null,
    },
  };

  it("returns destructive Delete side chat in both full-screen and inspectorPreview when canOperate is true", () => {
    let deleteCalls = 0;
    for (const inspectorPreview of [false, true]) {
      const menu = buildSideChatTitleMenu({
        thread: sideChatThread,
        canOperate: true,
        inspectorPreview,
        deleteTitle: "Delete side chat",
        onDelete: () => {
          deleteCalls += 1;
        },
      });
      expect(menu).toBeDefined();
      expect(menu?.items).toEqual([
        {
          id: DELETE_SIDE_CHAT_TITLE_MENU_ID,
          title: "Delete side chat",
          group: "danger",
          on: false,
          systemImage: "trash",
          destructive: true,
        },
      ]);
      menu?.onSelect("unrelated-id");
      expect(deleteCalls).toBe(inspectorPreview ? 1 : 0);
      menu?.onSelect(DELETE_SIDE_CHAT_TITLE_MENU_ID);
      expect(deleteCalls).toBe(inspectorPreview ? 2 : 1);
    }
  });

  it("returns undefined when read-only or for non-side-chats", () => {
    expect(
      buildSideChatTitleMenu({
        thread: sideChatThread,
        canOperate: false,
        inspectorPreview: false,
        deleteTitle: "Delete side chat",
        onDelete: () => {},
      }),
    ).toBeUndefined();

    expect(
      buildSideChatTitleMenu({
        thread: sideChatThread,
        canOperate: false,
        inspectorPreview: true,
        deleteTitle: "Delete side chat",
        onDelete: () => {},
      }),
    ).toBeUndefined();

    expect(
      buildSideChatTitleMenu({
        thread: listedThread,
        canOperate: true,
        inspectorPreview: true,
        deleteTitle: "Delete side chat",
        onDelete: () => {},
      }),
    ).toBeUndefined();

    expect(
      buildSideChatTitleMenu({
        thread: null,
        canOperate: true,
        inspectorPreview: false,
        deleteTitle: "Delete side chat",
        onDelete: () => {},
      }),
    ).toBeUndefined();

    expect(shouldShowListedThreadTitleMenu({ thread: listedThread, inspectorPreview: true })).toBe(
      false,
    );
    expect(shouldShowListedThreadTitleMenu({ thread: listedThread, inspectorPreview: false })).toBe(
      true,
    );
    expect(
      shouldShowListedThreadTitleMenu({ thread: sideChatThread, inspectorPreview: false }),
    ).toBe(false);
  });
});

describe("resolveDeletedSideChatExit", () => {
  it("pops when the parent thread is directly below on the stack", () => {
    expect(
      resolveDeletedSideChatExit({
        isSideChat: true,
        inspectorPreview: false,
        detailStatus: "deleted",
        environmentId: ENV_ID,
        parentThreadId: PARENT_ID,
        routes: [
          { name: "Chats" },
          { name: "Thread", params: { environmentId: ENV_ID, threadId: PARENT_ID } },
          { name: "Thread", params: { environmentId: ENV_ID, threadId: SIDE_A_ID } },
        ],
        index: 2,
        canGoBack: true,
      }),
    ).toEqual({ kind: "pop" });
  });

  it("replaces with the parent thread when cold-opened without the parent below", () => {
    // Split detail root (canGoBack: false)
    expect(
      resolveDeletedSideChatExit({
        isSideChat: true,
        inspectorPreview: false,
        detailStatus: "deleted",
        environmentId: ENV_ID,
        parentThreadId: PARENT_ID,
        routes: [{ name: "Thread", params: { environmentId: ENV_ID, threadId: SIDE_A_ID } }],
        index: 0,
        canGoBack: false,
      }),
    ).toEqual({
      kind: "replace-parent",
      parent: { environmentId: ENV_ID, threadId: PARENT_ID },
    });

    // Deep-linked from Chats list (parent is not below)
    expect(
      resolveDeletedSideChatExit({
        isSideChat: true,
        inspectorPreview: false,
        detailStatus: "deleted",
        environmentId: ENV_ID,
        parentThreadId: PARENT_ID,
        routes: [
          { name: "Chats" },
          { name: "Thread", params: { environmentId: ENV_ID, threadId: SIDE_A_ID } },
        ],
        index: 1,
        canGoBack: true,
      }),
    ).toEqual({
      kind: "replace-parent",
      parent: { environmentId: ENV_ID, threadId: PARENT_ID },
    });
  });

  it("stays open when not deleted, on error, inside inspectorPreview, or for non-side-chats", () => {
    for (const detailStatus of ["empty", "cached", "synchronizing", "live"] as const) {
      expect(
        resolveDeletedSideChatExit({
          isSideChat: true,
          inspectorPreview: false,
          detailStatus,
          environmentId: ENV_ID,
          parentThreadId: PARENT_ID,
          routes: [
            { name: "Thread", params: { environmentId: ENV_ID, threadId: PARENT_ID } },
            { name: "Thread", params: { environmentId: ENV_ID, threadId: SIDE_A_ID } },
          ],
          index: 1,
          canGoBack: true,
        }),
      ).toEqual({ kind: "none" });
    }

    expect(
      resolveDeletedSideChatExit({
        isSideChat: true,
        inspectorPreview: true,
        detailStatus: "deleted",
        environmentId: ENV_ID,
        parentThreadId: PARENT_ID,
        routes: [{ name: "Thread", params: { environmentId: ENV_ID, threadId: PARENT_ID } }],
        index: 0,
        canGoBack: false,
      }),
    ).toEqual({ kind: "none" });

    expect(
      resolveDeletedSideChatExit({
        isSideChat: false,
        inspectorPreview: false,
        detailStatus: "deleted",
        environmentId: ENV_ID,
        parentThreadId: null,
        routes: [
          { name: "Chats" },
          { name: "Thread", params: { environmentId: ENV_ID, threadId: OTHER_ID } },
        ],
        index: 1,
        canGoBack: true,
      }),
    ).toEqual({ kind: "none" });
  });
});

describe("shouldClearPreviewedSideChat", () => {
  const threadPreview: ThreadInspectorPreviewTarget = {
    type: "thread",
    environmentId: ENV_ID,
    threadId: SIDE_A_ID,
    title: "Side chat",
  };
  const sideChatShell = {
    lineage: {
      sideChat: true,
      parentThreadId: PARENT_ID,
      rootThreadId: PARENT_ID,
      relationshipToParent: "fork" as const,
    },
  };
  const subagentShell = {
    lineage: {
      sideChat: false,
      parentThreadId: PARENT_ID,
      rootThreadId: PARENT_ID,
      relationshipToParent: "subagent" as const,
    },
  };

  it("returns true when the previewed side chat becomes deleted or its shell vanishes while parent stays live", () => {
    expect(
      shouldClearPreviewedSideChat({
        previewTarget: threadPreview,
        previewedShell: sideChatShell,
        hadSideChatShell: true,
        previewedDetailStatus: "deleted",
        parentShellPresent: true,
      }),
    ).toBe(true);

    expect(
      shouldClearPreviewedSideChat({
        previewTarget: threadPreview,
        previewedShell: null,
        hadSideChatShell: true,
        previewedDetailStatus: "live",
        parentShellPresent: true,
      }),
    ).toBe(true);

    expect(
      shouldClearPreviewedSideChat({
        previewTarget: threadPreview,
        previewedShell: null,
        hadSideChatShell: true,
        previewedDetailStatus: "deleted",
        parentShellPresent: false,
      }),
    ).toBe(true);
  });

  it("returns false while live, for non-side-chat previews, or when parent snapshot disappears without deletion", () => {
    expect(
      shouldClearPreviewedSideChat({
        previewTarget: threadPreview,
        previewedShell: sideChatShell,
        hadSideChatShell: true,
        previewedDetailStatus: "live",
        parentShellPresent: true,
      }),
    ).toBe(false);

    expect(
      shouldClearPreviewedSideChat({
        previewTarget: threadPreview,
        previewedShell: null,
        hadSideChatShell: true,
        previewedDetailStatus: "cached",
        parentShellPresent: false,
      }),
    ).toBe(false);

    expect(
      shouldClearPreviewedSideChat({
        previewTarget: threadPreview,
        previewedShell: subagentShell,
        hadSideChatShell: false,
        previewedDetailStatus: "deleted",
        parentShellPresent: true,
      }),
    ).toBe(false);

    expect(
      shouldClearPreviewedSideChat({
        previewTarget: null,
        previewedShell: null,
        hadSideChatShell: true,
        previewedDetailStatus: "deleted",
        parentShellPresent: true,
      }),
    ).toBe(false);

    expect(
      shouldClearPreviewedSideChat({
        previewTarget: {
          type: "localPreview",
          environmentId: ENV_ID,
          url: "http://localhost:3000",
        },
        previewedShell: null,
        hadSideChatShell: true,
        previewedDetailStatus: "deleted",
        parentShellPresent: true,
      }),
    ).toBe(false);
  });
});
