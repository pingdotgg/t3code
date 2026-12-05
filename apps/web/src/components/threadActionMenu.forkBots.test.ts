import { resolveSnoozePresets } from "@t3tools/client-runtime/state/thread-settled";
import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";
import { forkBotMenuAction } from "./threadActionMenu.forkBots";

const list = {
  directory: "/bots",
  bots: [
    { id: "needs-you", name: "Needs you", path: "/bots/needs-you.md" },
    { id: "coordinator", name: "Coordinator", path: "/bots/coordinator.md" },
  ],
};
const state: ThreadActionMenuState = {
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
  snoozePresets: resolveSnoozePresets(new Date("2026-11-23T12:00:00Z")),
  forkBots: { current: null, list },
};
const botItem = (overrides: Partial<ThreadActionMenuState>) =>
  buildThreadActionMenuItems({ ...state, ...overrides }).find((item) => item.id === "bot");

describe("Bot menu item", () => {
  it("lists every bot and, for a thread with no bot, offers to make it one", () => {
    expect(botItem({})?.children).toEqual([
      { id: "bot:set:needs-you", label: "Needs you" },
      { id: "bot:set:coordinator", label: "Coordinator" },
      { id: "bot:make", label: "Make this thread a bot…", separatorBefore: true },
    ]);
  });

  it("offers to make the first bot when the directory is empty", () => {
    expect(botItem({ forkBots: { current: null, list: { ...list, bots: [] } } })).toMatchObject({
      children: [{ id: "bot:make", separatorBefore: false }],
    });
  });

  it("on a bot thread, names its bot disabled and offers only No bot, so no click rebinds it", () => {
    expect(botItem({ forkBots: { current: "coordinator", list } })?.children).toEqual([
      { id: "bot:set:coordinator", label: "Coordinator", checked: true, disabled: true },
      { id: "bot:none", label: "No bot", separatorBefore: true },
    ]);
    // A bot whose file is gone still shows by its id.
    expect(botItem({ forkBots: { current: "retired", list } })?.children?.[0]).toMatchObject({
      label: "retired",
      disabled: true,
    });
  });

  it("is disabled with a hint while loading, or without a bots directory or permission", () => {
    expect(botItem({ forkBots: { current: null, list: null } })).toMatchObject({
      disabled: true,
      detail: "Loading bots…",
    });
    expect(
      botItem({ forkBots: { current: null, list: { directory: null, bots: [] } } }),
    ).toMatchObject({ disabled: true, detail: "Set a bots directory in Settings" });
    const readOnly = botItem({ canOperate: false });
    expect(readOnly?.disabled).toBe(true);
    expect(readOnly?.children?.every((child) => child.disabled)).toBe(true);
  });

  it("is absent when the caller supplies no bot state", () => {
    const { forkBots: _, ...withoutBots } = state;
    expect(
      buildThreadActionMenuItems(withoutBots).find((item) => item.id === "bot"),
    ).toBeUndefined();
  });
});

describe("forkBotMenuAction", () => {
  it("reads a bot, No bot, make a bot, or nothing", () => {
    expect(forkBotMenuAction("bot:set:needs-you", null)).toEqual({
      kind: "set",
      botId: "needs-you",
    });
    expect(forkBotMenuAction("bot:none", "ops-watch")).toEqual({ kind: "set", botId: null });
    expect(forkBotMenuAction("bot:make", null)).toEqual({ kind: "make" });
    expect(forkBotMenuAction("snooze:custom", null)).toBeUndefined();
  });

  it("never moves a bot thread onto another bot, even from a stale or stray pick", () => {
    expect(forkBotMenuAction("bot:set:scheduler", "ops-watch")).toEqual({ kind: "ignore" });
    expect(forkBotMenuAction("bot:set:ops-watch", "ops-watch")).toEqual({ kind: "ignore" });
  });
});

describe("Threads submenu", () => {
  const threadsItem = (overrides: Partial<ThreadActionMenuState>) =>
    buildThreadActionMenuItems({ ...state, ...overrides }).find(
      (item) => item.id === "bot-threads",
    );

  it("lists a bot thread's open owned threads, each opening its thread", () => {
    const owned = [
      { id: "thread:budget", title: "Close out the budget" },
      { id: "thread:venue", title: "Venue follow-up" },
    ];
    expect(threadsItem({ forkBots: { current: "cfo", list, owned } })?.children).toEqual([
      { id: "bot-thread:thread:budget", label: "Close out the budget" },
      { id: "bot-thread:thread:venue", label: "Venue follow-up" },
    ]);
    expect(forkBotMenuAction("bot-thread:thread:budget", "cfo")).toEqual({
      kind: "open",
      threadId: "thread:budget",
    });
  });

  it("is absent when the bot owns no open threads", () => {
    expect(threadsItem({ forkBots: { current: "cfo", list, owned: [] } })).toBeUndefined();
    expect(threadsItem({ forkBots: { current: "cfo", list } })).toBeUndefined();
  });
});
