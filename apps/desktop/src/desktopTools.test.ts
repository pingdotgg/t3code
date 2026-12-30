// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopNotchIslandSnapshot } from "@t3tools/contracts/ipc";
import { DEFAULT_QUICK_CHAT_SHORTCUT, quickChatShortcut } from "@t3tools/shared/quickChat";
import { expect, it, vi } from "vite-plus/test";
import { createKeepAwakeController } from "./keepAwake.ts";
import { createQuickChatController } from "./quickChatShortcut.ts";
import { parseIslandCommand } from "./notchIsland/protocol.ts";

it("drops stale native approvals and replies after the island changes chat or environment", () => {
  const approval =
    '{"type":"island-chat-approval","threadId":"local:1","requestId":"a","decision":"accept"}';
  expect(parseIslandCommand(approval, "local:1")).toEqual({
    type: "approval",
    threadId: "local:1",
    requestId: "a",
    decision: "accept",
  });
  expect(parseIslandCommand(approval, "remote:1")).toBeNull();
  expect(
    parseIslandCommand('{"type":"island-chat-send","threadId":"local:1","text":"retry"}', null),
  ).toBeNull();
  expect(parseIslandCommand(approval.replace("accept", "acceptAlways"), "local:1")).toBeNull();
});

it("accepts bounded option answers only from the docked chat", () => {
  const event = {
    type: "island-chat-answer",
    threadId: "remote:child",
    requestId: "q1",
    attemptId: "a1",
    selections: [{ questionId: "format", values: [" a ", "b"] }],
  };
  const line = JSON.stringify(event);
  expect(parseIslandCommand(line, event.threadId)).toEqual({ ...event, type: "answer" });
  expect(parseIslandCommand(line, "local:child")).toBeNull();
  expect(parseIslandCommand(line, null)).toBeNull();
  for (const selections of [
    [],
    [{ questionId: "format", values: [1] }],
    Array(9).fill(event.selections[0]),
  ]) {
    expect(parseIslandCommand(JSON.stringify({ ...event, selections }), event.threadId)).toBeNull();
  }
});

it("keeps manual Sony setup distinct from discovery and rejects stale or unauthorized commands", () => {
  const target = { environmentId: EnvironmentId.make("local"), expectedAddress: "10.0.0.2" };
  const sony = {
    ...target,
    title: "Sony",
    pinned: true,
    busy: false,
    refresh: "Refresh",
    status: null,
    error: null,
    playback: [{ action: "play", label: "Play" }],
    mute: null,
    levels: [],
    setup: {
      find: "Find",
      devices: [{ address: "10.0.0.3", name: "Soundbar" }],
      empty: null,
      field: "IPv4",
      hint: "Private network",
      invalid: "Invalid",
      enable: "Enable",
      disable: "Disable",
    },
  } satisfies NonNullable<DesktopNotchIslandSnapshot["sony"]>;
  const parse = (
    action: string,
    address?: string,
    snapshot: DesktopNotchIslandSnapshot["sony"] = sony,
  ) =>
    parseIslandCommand(
      JSON.stringify({ type: "sony", ...target, action, address }),
      null,
      snapshot,
    );
  expect(parse("select", "10.0.0.3")).toMatchObject({ action: "select" });
  expect(parse("select", "10.0.0.4")).toBeNull();
  expect(parse("manual", "10.0.0.4")).toMatchObject({ action: "manual", address: "10.0.0.4" });
  const first = { ...sony, expectedAddress: null, pinned: false };
  const manual = JSON.stringify({
    type: "sony",
    environmentId: first.environmentId,
    expectedAddress: null,
    action: "manual",
    address: "192.168.1.50",
  });
  expect(parseIslandCommand(manual, null, first)).toMatchObject({ action: "manual" });
  expect(parseIslandCommand(manual, null, sony)).toBeNull();
  expect(parseIslandCommand(manual, null)).toBeNull();
  for (const address of [undefined, "127.0.0.1", "8.8.8.8", "172.32.0.1", "10.01.0.2"]) {
    expect(parse("manual", address)).toBeNull();
  }
  expect(parse("disable")).toMatchObject({ action: "disable" });
  expect(parse("disable", "10.0.0.3")).toBeNull();
  for (const snapshot of [
    { ...sony, busy: true },
    { ...sony, expectedAddress: "10.0.0.5" },
    { ...sony, environmentId: EnvironmentId.make("remote") },
    { ...sony, setup: null },
  ]) {
    expect(parse("disable", undefined, snapshot)).toBeNull();
    expect(parse("discover", undefined, snapshot)).toBeNull();
    expect(parse("select", "10.0.0.3", snapshot)).toBeNull();
    expect(parse("manual", "10.0.0.4", snapshot)).toBeNull();
  }
  expect(parse("mac", undefined, { ...sony, busy: true })).toMatchObject({ action: "mac" });
  expect(parse("play", undefined, { ...sony, setup: null })).toMatchObject({ action: "play" });
  expect(parse("pause")).toBeNull();
});

it("releases one app blocker on battery, inactivity, disabling and quit", () => {
  const listeners = new Map<string, () => void>();
  let battery = false;
  const start = vi.fn(() => 0);
  const stop = vi.fn();
  const stopPolling = vi.fn();
  const pollPower = vi.fn((listener: () => void) => {
    listeners.set("poll", listener);
    return () => {
      listeners.delete("poll");
      stopPolling();
    };
  });
  const controller = createKeepAwakeController(
    {
      on: (event, fn) => listeners.set(event, fn),
      removeListener: (event) => listeners.delete(event),
      isOnBatteryPower: () => battery,
    },
    { start, stop },
    pollPower,
  );
  controller.setEnabled(true);
  expect(start).not.toHaveBeenCalled();
  expect(pollPower).not.toHaveBeenCalled();
  controller.setActivity(true);
  controller.setActivity(true);
  expect(start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension");
  battery = true;
  listeners.get("on-battery")?.();
  expect(stop).toHaveBeenCalledExactlyOnceWith(0);
  controller.setActivity(true);
  expect(start).toHaveBeenCalledTimes(1);
  battery = false;
  listeners.get("poll")?.();
  listeners.get("on-ac")?.();
  controller.setActivity(false);
  controller.setActivity(true);
  controller.setEnabled(false);
  controller.setEnabled(true);
  controller.dispose();
  expect(start).toHaveBeenCalledTimes(4);
  expect(stop).toHaveBeenCalledTimes(4);
  expect(listeners.size).toBe(0);
  expect(stopPolling).toHaveBeenCalledTimes(3);
});

it("reserves only safe chords and only unregisters shortcuts AK Code owns", () => {
  const unregister = vi.fn();
  const register = vi.fn((key: string) => key === DEFAULT_QUICK_CHAT_SHORTCUT);
  const controller = createQuickChatController({ register, unregister }, () => {});
  const space = { code: "Space", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true };
  expect(quickChatShortcut(space, false)).toBe(DEFAULT_QUICK_CHAT_SHORTCUT);
  expect(quickChatShortcut({ ...space, metaKey: true, ctrlKey: false }, true)).toBe(
    DEFAULT_QUICK_CHAT_SHORTCUT,
  );
  controller.setShortcut("CommandOrControl+C");
  expect(register).not.toHaveBeenCalled();
  expect(controller.setShortcut(DEFAULT_QUICK_CHAT_SHORTCUT).registered).toBe(true);
  expect(controller.setShortcut("CommandOrControl+Shift+J").registered).toBe(false);
  controller.dispose();
  expect(unregister).toHaveBeenCalledExactlyOnceWith(DEFAULT_QUICK_CHAT_SHORTCUT);
});
