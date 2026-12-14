import { expect, it } from "vite-plus/test";

import { buildSidebarThreadMenuItems, type SidebarMenuItem } from "./sidebarMenus.ts";

const state = {
  branch: "main",
  isPinned: false,
  isSettled: false,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  canRename: true,
  snoozePresets: [],
  canShareWithGuest: true,
  canMoveWorkspace: true,
  canContinueElsewhere: true,
  canTurnIntoProject: true,
  confirmsDelete: true,
};

it("groups the sidebar's thread menu into 12 items, as apps/web", () => {
  const items = buildSidebarThreadMenuItems(state);
  expect(items.map((item) => item.id)).toEqual([
    "pin",
    "snooze",
    "settle",
    "mark-unread",
    "rename",
    "regenerate-title",
    "organize",
    "hand-off",
    "copy-thread",
    "copy",
    "archive",
    "delete",
  ]);
  expect(items.find((item) => item.id === "copy-thread")?.label).toBe("Copy link");
  expect(items.find((item) => item.id === "copy")?.label).toBe("Copy other");
  expect(items.filter((item) => item.separatorBefore).map((item) => item.id)).toEqual([
    "rename",
    "hand-off",
    "archive",
  ]);
  expect(items.find((item) => item.id === "delete")?.label).toBe("Delete…");
});

it("keeps copying and guest sharing open to a read-only session, as apps/web", () => {
  const disabled = (list: ReadonlyArray<SidebarMenuItem>): Array<string> =>
    list.flatMap((item) => [...(item.disabled ? [item.id] : []), ...disabled(item.children ?? [])]);
  const items = buildSidebarThreadMenuItems({ ...state, canOperate: false });
  expect(disabled(items)).not.toContain("hand-off");
  expect(disabled(items)).not.toContain("share-guest");
  expect(disabled(items)).not.toContain("copy");
  expect(disabled(items)).not.toContain("copy-thread");
  expect(disabled(items)).toContain("organize");
  expect(disabled(items)).toContain("delete");
});

it("puts group actions first under Organize while Thread groups is on, as apps/web", () => {
  const organize = (grouped: boolean | undefined) =>
    buildSidebarThreadMenuItems({ ...state, ...(grouped === undefined ? {} : { grouped }) })
      .find((item) => item.id === "organize")
      ?.children?.map((item) => item.id);
  expect(organize(undefined)).toEqual(["move-workspace", "turn-into-project"]);
  expect(organize(false)).toEqual(["group", "move-workspace", "turn-into-project"]);
  expect(organize(true)).toEqual(["group", "ungroup", "move-workspace", "turn-into-project"]);
});

it("offers a thread its own window before Hand off while pop-outs are on, as apps/web", () => {
  const ids = (items: ReadonlyArray<SidebarMenuItem>) => items.map((item) => item.id);
  expect(ids(buildSidebarThreadMenuItems(state))).not.toContain("popout");
  const items = buildSidebarThreadMenuItems({ ...state, canPopout: true });
  expect(ids(items).slice(ids(items).indexOf("popout"))).toEqual([
    "popout",
    "hand-off",
    "copy-thread",
    "copy",
    "archive",
    "delete",
  ]);
  expect(items.find((item) => item.id === "popout")).toMatchObject({
    label: "Pop out into window",
    separatorBefore: true,
  });
  const back = buildSidebarThreadMenuItems({
    ...state,
    canPopout: true,
    isPoppedOut: true,
    canOperate: false,
  }).find((item) => item.id === "popout");
  expect(back).toMatchObject({ label: "Return to main window" });
  expect(back?.disabled).toBeFalsy();
});
