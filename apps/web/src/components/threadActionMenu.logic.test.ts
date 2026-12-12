import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts";

import { ICON_PATHS } from "../contextMenuFallback";
import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuId,
  type ThreadActionMenuState,
  threadActionRequiresOperate,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  machineGone: false,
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

  it("keeps settle and delete for a thread whose machine is gone", () => {
    const enabled = (state: ThreadActionMenuState) =>
      buildThreadActionMenuItems(state)
        .filter((item) => !item.disabled)
        .map((item) => item.id);
    const gone = { ...baseState, canOperate: false, machineGone: true };
    expect(enabled(gone)).toEqual(["settle", "mark-unread", "copy", "project-settings", "delete"]);
    expect(enabled({ ...gone, isSettled: true })).toContain("unsettle");
  });

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });

  it.each([
    ["while the thread is running", { isRunning: true }],
    ["before any run has completed", { hasCompletedRun: false }],
  ])("omits mark unread %s", (_, overrides) => {
    const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
    expect(items.map((item) => item.id)).not.toContain("mark-unread");
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });

  it("lists groups to join and one removal per group already watching", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      homeGroups: {
        addTo: [{ id: "harness", name: "Harness changes" }],
        removeFrom: [{ id: "automations", name: "Automations" }],
      },
    });
    const add = items.find((item) => item.id === "add-to-group");
    expect(add?.label).toBe("Hand to Home group");
    expect(add?.children?.map((child) => [child.id, child.label])).toEqual([
      ["add-to-group:harness", "Harness changes"],
    ]);
    expect(items.find((item) => item.id === "remove-from-group:automations")?.label).toBe(
      "Remove from Home group Automations",
    );
  });

  it("has no group entries when no group applies, and disables them without permission", () => {
    expect(
      buildThreadActionMenuItems({ ...baseState, homeGroups: { addTo: [], removeFrom: [] } }).map(
        (item) => item.id,
      ),
    ).not.toContain("add-to-group");
    const readOnly = buildThreadActionMenuItems({
      ...baseState,
      canOperate: false,
      homeGroups: {
        addTo: [{ id: "harness", name: "Harness" }],
        removeFrom: [{ id: "automations", name: "Automations" }],
      },
    });
    const add = readOnly.find((item) => item.id === "add-to-group");
    expect(add?.disabled).toBe(true);
    expect(add?.children?.every((child) => child.disabled)).toBe(true);
    expect(readOnly.find((item) => item.id === "remove-from-group:automations")?.disabled).toBe(
      true,
    );
    for (const id of ["add-to-group", "add-to-group:harness", "remove-from-group:automations"]) {
      expect(threadActionRequiresOperate(id as ThreadActionMenuId)).toBe(true);
    }
  });

  it("gives every group entry an icon the context menu can draw", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      homeGroups: {
        addTo: [{ id: "harness", name: "Harness" }],
        removeFrom: [{ id: "automations", name: "Automations" }],
      },
    });
    for (const id of ["add-to-group", "remove-from-group:automations"]) {
      const icon = items.find((item) => item.id === id)?.icon;
      expect(icon).toBeDefined();
      expect(ICON_PATHS).toHaveProperty([icon!]);
    }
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
