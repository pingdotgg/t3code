// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro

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
