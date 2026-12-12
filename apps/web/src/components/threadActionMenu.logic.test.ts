import { describe, expect, it } from "vite-plus/test";

import type { PairActionItem } from "./chat/pair/pairView.logic";
import {
  buildThreadActionMenuItems,
  pairActionOfMenuId,
  threadActionRequiresOperate,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  pair: null,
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

  it("keeps the pop-out action available alongside fork actions", () => {
    const actions = [
      {
        id: "stop",
        disabledReason: null,
      },
    ] satisfies PairActionItem[];
    const state = { ...baseState, pair: { slug: "initiative", actions } };
    const items = buildThreadActionMenuItems({ ...state, canPopout: true });
    expect(items[0]).toMatchObject({ id: "pair-stop", label: "Stop pair" });
    expect(items.find((item) => item.id === "popout")).toMatchObject({
      label: "Pop out into window",
    });
    expect(
      buildThreadActionMenuItems({ ...state, canPopout: true, isPoppedOut: true }).find(
        (item) => item.id === "popout",
      ),
    ).toMatchObject({ label: "Return to main window" });
    expect(buildThreadActionMenuItems(state).find((item) => item.id === "popout")).toBeUndefined();
  });

  it("offers Continue in terminal only for a Claude thread, and needs permission", () => {
    const continueItem = (state: Partial<ThreadActionMenuState>) =>
      buildThreadActionMenuItems({ ...baseState, ...state }).find(
        (item) => item.id === "continue-in-terminal",
      );
    const claude = { label: "Continue in terminal", disabled: false };
    expect(continueItem({ continueInTerminal: claude })).toMatchObject({
      label: "Continue in terminal",
    });
    expect(continueItem({ continueInTerminal: claude })?.disabled).toBeFalsy();
    expect(continueItem({ continueInTerminal: { ...claude, disabled: true } })?.disabled).toBe(
      true,
    );
    expect(continueItem({ continueInTerminal: null })).toBeUndefined();
    expect(continueItem({})).toBeUndefined();
    expect(continueItem({ continueInTerminal: claude, canOperate: false })?.disabled).toBe(true);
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
});

describe("pair items in the thread menu", () => {
  const running: ReadonlyArray<PairActionItem> = [
    { id: "pause-supervision", disabledReason: null },
    { id: "check-in", disabledReason: null },
    { id: "stop", disabledReason: null },
    { id: "settle", disabledReason: "after-it-stops" },
  ];
  const withPair = (
    actions: ReadonlyArray<PairActionItem>,
    state: Partial<ThreadActionMenuState> = {},
  ) => buildThreadActionMenuItems({ ...baseState, ...state, pair: { slug: "checkout", actions } });
  const without = buildThreadActionMenuItems(baseState);

  it("lists a running pair's actions first, in order, Settle disabled with its reason", () => {
    const items = withPair(running);
    expect(items.slice(0, 4).map((item) => [item.id, item.label])).toEqual([
      ["pair-pause-supervision", "Pause supervision"],
      ["pair-check-in", "Check in now"],
      ["pair-stop", "Stop pair"],
      ["pair-settle", "Settle pair"],
    ]);
    expect(items.slice(0, 3).map((item) => item.disabled)).toEqual([false, false, false]);
    expect(items[3]).toMatchObject({ disabled: true, detail: "After it stops" });
    expect(items.slice(0, 3).some((item) => item.detail !== undefined)).toBe(false);
  });

  it("separates the pair items from the existing menu and leaves that menu otherwise as before", () => {
    const items = withPair(running);
    const [firstOwn, ...restOwn] = items.slice(4);
    expect(firstOwn).toEqual({ ...without[0], separatorBefore: true });
    expect(restOwn).toEqual(without.slice(1));
    expect(items.slice(0, 4).some((item) => item.separatorBefore === true)).toBe(false);
  });

  it("offers only an enabled Settle for a stopped pair", () => {
    const items = withPair([{ id: "settle", disabledReason: null }]);
    expect(items[0]).toMatchObject({ id: "pair-settle", label: "Settle pair", disabled: false });
    expect(items[0]?.detail).toBeUndefined();
    expect(items).toHaveLength(without.length + 1);
  });

  it("offers Resume in place of Pause, and a Check in that is disabled with no reason text", () => {
    const items = withPair([
      { id: "resume-supervision", disabledReason: null },
      { id: "check-in", disabledReason: "supervision-paused" },
      { id: "stop", disabledReason: null },
      { id: "settle", disabledReason: "after-it-stops" },
    ]);
    expect(items.map((item) => item.id).slice(0, 4)).toEqual([
      "pair-resume-supervision",
      "pair-check-in",
      "pair-stop",
      "pair-settle",
    ]);
    expect(items[0]?.label).toBe("Resume supervision");
    expect(items[1]).toMatchObject({ disabled: true });
    expect(items[1]?.detail).toBeUndefined();
  });

  it("keeps the order it is given", () => {
    const items = withPair([
      { id: "stop", disabledReason: null },
      { id: "check-in", disabledReason: null },
    ]);
    expect(items.slice(0, 2).map((item) => item.id)).toEqual(["pair-stop", "pair-check-in"]);
  });

  it("shows the menu exactly as before without a pair, with no actions, or without operate", () => {
    expect(buildThreadActionMenuItems({ ...baseState, pair: null })).toEqual(without);
    expect(withPair([])).toEqual(without);
    const readOnly = { canOperate: false } as const;
    expect(withPair(running, readOnly)).toEqual(
      buildThreadActionMenuItems({ ...baseState, ...readOnly }),
    );
  });

  it("starts the existing menu with its separator only when pair items precede it", () => {
    expect(without[0]?.separatorBefore).toBeUndefined();
  });

  it.each([
    ["pair-pause-supervision", "pause-supervision"],
    ["pair-resume-supervision", "resume-supervision"],
    ["pair-check-in", "check-in"],
    ["pair-stop", "stop"],
    ["pair-settle", "settle"],
  ] as const)("%s runs the pair action %s and needs operate", (id, action) => {
    expect(pairActionOfMenuId(id)).toBe(action);
    expect(threadActionRequiresOperate(id)).toBe(true);
  });

  it.each(["settle", "archive", "pair-", "pair-bogus", "pair-toString", "stop"])(
    "%s is not a pair action",
    (id) => {
      expect(pairActionOfMenuId(id)).toBeNull();
    },
  );
});
