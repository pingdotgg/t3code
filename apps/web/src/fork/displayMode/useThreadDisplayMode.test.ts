import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { CHAT_REPLIES_DISPLAY_MODE, NORMAL_DISPLAY_MODE } from "@t3tools/shared/displayModes";
import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "../../components/threadActionMenu.logic";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import {
  closeModeSurfacesOutside,
  displayMenuItems,
  displayModeMenuItems,
  displayModePatch,
} from "./useThreadDisplayMode";

const threadRef = {
  environmentId: EnvironmentId.make("environment-without-config"),
  threadId: ThreadId.make("thread-a"),
};

const menuState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [],
  displayModeItems: [
    {
      id: "display-mode",
      label: "Display mode",
      icon: "message-square",
      children: [
        { id: "display-mode:normal", label: "Normal mode", checked: false },
        { id: "display-mode:chat-replies", label: "Chat mode", checked: true },
      ],
    },
  ],
};

describe("Display mode menu", () => {
  it("is hidden when the server has not said it can store a mode", () => {
    expect(displayModeMenuItems(threadRef)).toEqual([]);
  });

  it("is hidden on a Normal thread, so no thread switches into the legacy Chat mode", () => {
    expect(
      displayMenuItems({ modes: true, current: NORMAL_DISPLAY_MODE, disabled: false }),
    ).toEqual([]);
  });

  it("marks the active mode in the Display mode submenu", () => {
    const items = displayMenuItems({
      modes: true,
      current: CHAT_REPLIES_DISPLAY_MODE,
      disabled: false,
    });
    expect(items.map((item) => item.id)).toEqual(["display-mode"]);
    expect(items[0]?.children?.map((item) => item.checked)).toEqual([false, true]);
  });

  it.each([
    ["display-mode:chat-replies", "normal", { threadDisplayModes: { "thread-a": "chat-replies" } }],
    ["display-mode:normal", "chat-replies", { threadDisplayModes: { "thread-a": null } }],
    ["display-mode:chat-replies", "chat-replies", null],
    ["display-mode:normal", undefined, null],
    ["display-mode:normal", "normal", null],
    // An older server keeps removed modes, which this client shows as Normal.
    ["display-mode:normal", "messages-only", { threadDisplayModes: { "thread-a": null } }],
  ] as const)("writes only what %s sets, in a thread stored as %s", (action, stored, patch) => {
    expect(displayModePatch(threadRef, action, stored)).toEqual(patch);
  });

  it("closes the Replies tab when the saved mode does not have it", () => {
    const openTabs = () =>
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef)
        .surfaces.map((surface) => surface.kind)
        .filter((kind) => kind === "replies");
    useRightPanelStore.setState(useRightPanelStore.getInitialState());
    useRightPanelStore.getState().open(threadRef, "replies");
    closeModeSurfacesOutside(threadRef, CHAT_REPLIES_DISPLAY_MODE);
    expect(openTabs()).toEqual(["replies"]);
    closeModeSurfacesOutside(threadRef, NORMAL_DISPLAY_MODE);
    expect(openTabs()).toEqual([]);
  });

  it("sits after Auto-settle behavior and is disabled with the others without permission", () => {
    const ids = buildThreadActionMenuItems(menuState).map((item) => item.id);
    expect(ids.slice(ids.indexOf("auto-settle"), ids.indexOf("auto-settle") + 2)).toEqual([
      "auto-settle",
      "display-mode",
    ]);
    const readOnly = buildThreadActionMenuItems({ ...menuState, canOperate: false });
    expect(readOnly.find((item) => item.id === "display-mode")?.children).toMatchObject([
      { disabled: true },
      { disabled: true },
    ]);
  });
});
