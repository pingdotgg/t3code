import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts/ipc";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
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
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it("permits sandbox recovery without granting thread operations", () => {
    const state = {
      ...baseState,
      canOperate: false,
      disconnectedSandbox: { canWake: true, isWaking: false },
    };
    for (const items of [
      buildThreadActionMenuItems(state),
      buildSidebarThreadMenuItems({ ...state, confirmsDelete: true }),
    ]) {
      expect(items.filter((item) => !item.disabled).map((item) => item.id)).toEqual(
        expect.arrayContaining(["wake-sandbox", "manage-sandbox"]),
      );
      expect(items.find((item) => item.id === "rename")?.disabled).toBe(true);
    }
  });

  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canMoveToNewSandbox: true,
      canMoveToLocal: true,
      moveToLocalLabel: "Move to Local",
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "move-to-new-sandbox")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "move-to-local")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it("includes enabled quick move actions when available and idle", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      canMoveToNewSandbox: true,
      canMoveToLocal: true,
      moveToLocalLabel: "Move to MacBook Pro",
    });
    expect(items.find((item) => item.id === "move-to-new-sandbox")).toMatchObject({
      label: "Move to new sandbox",
      icon: "box",
      disabled: false,
    });
    expect(items.find((item) => item.id === "move-to-local")).toMatchObject({
      label: "Move to MacBook Pro",
      icon: "monitor-up",
      disabled: false,
    });
  });

  it("keeps archive (even while running) and delete enabled for deleted sandboxes without operate scope", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: false,
      isRunning: true,
      canLocalArchiveOrDelete: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(false);
    expect(items.find((item) => item.id === "delete")?.disabled).toBeFalsy();
    expect(items.find((item) => item.id === "pin")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "rename")?.disabled).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });
});
