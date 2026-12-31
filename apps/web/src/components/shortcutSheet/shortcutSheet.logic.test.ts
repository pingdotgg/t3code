import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createDoubleHoldGesture } from "./doubleHoldGesture";
import { buildShortcutSheet, type ShortcutSheetInput } from "./shortcutSheet.logic";

const LINUX = "Linux x86_64";

function placesOf(input: Partial<ShortcutSheetInput>) {
  const sheet = buildShortcutSheet(
    {
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      page: "chat",
      context: { composerFocus: true, editableFocus: true, isDesktop: true },
      ...input,
    },
    LINUX,
  );
  return new Map<string, string>([
    ...sheet.here.map((row) => [row.command, "here"] as const),
    ...sheet.elsewhere.flatMap(({ place, rows }) =>
      rows.map((row) => [row.command, place] as const),
    ),
  ]);
}

describe("buildShortcutSheet", () => {
  it("splits shortcuts by whether their key works from the current focus", () => {
    const composer = placesOf({});
    expect(composer.get("chat.new")).toBe("here");
    expect(composer.get("terminal.split")).toBe("terminal");
    expect(composer.get("modelPicker.nextProvider")).toBe("modelPicker");
    expect(composer.get("composer.sendAlternate")).toBe("turnRunning");
    expect(composer.get("thread.undo")).toBe("outsideText");

    // On Linux Ctrl+Enter sends the queue while the composer is empty, and the message otherwise.
    const empty = placesOf({
      context: { composerFocus: true, editableFocus: true, composerEmpty: true },
    });
    expect(empty.get("thread.steerQueuedMessage")).toBe("here");
    expect(empty.get("composer.sendAndNextThread")).toBe("composerText");

    const terminal = placesOf({
      context: { terminalFocus: true, editableFocus: true, isDesktop: true },
    });
    expect(terminal.get("terminal.split")).toBe("here");
    expect(terminal.get("chat.new")).toBe("outsideTerminal");
    expect(terminal.get("sidebar.toggle")).toBe("outsideTerminal");
    expect(terminal.get("thread.stop")).toBe("outsideTerminal");
  });

  it("does not claim chat shortcuts work on a page without a chat", () => {
    const settings = placesOf({ page: "modal", context: {} });
    expect(settings.get("composer.branch")).toBe("thread");
    expect(settings.get("chat.new")).toBe("thread");
    expect(settings.get("sidebar.toggle")).toBe("here");
  });

  it("leaves out unassigned shortcuts", () => {
    const keybindings = compileResolvedKeybindingsConfig([
      { key: "mod+b", command: "sidebar.toggle", when: "false" },
      { key: "mod+j", command: "terminal.toggle" },
    ]);
    expect([...placesOf({ keybindings }).keys()]).toEqual(["terminal.toggle"]);
  });
});

describe("createDoubleHoldGesture", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    let open = false;
    let now = 1000;
    const gesture = createDoubleHoldGesture({
      modifier: "ctrlKey",
      onHold: () => (open = true),
      onRelease: () => {
        open = false;
      },
    });
    const event = (key: string) => ({
      key,
      code: key,
      repeat: false,
      timeStamp: now,
      metaKey: false,
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
    });
    return {
      isOpen: () => open,
      wait: (ms: number) => {
        now += ms;
        vi.advanceTimersByTime(ms);
      },
      down: (key: string) => gesture.keyDown(event(key)),
      up: (key: string) => gesture.keyUp(event(key)),
    };
  }

  it("opens on tap then hold, and closes on release", () => {
    const keys = setup();
    keys.down("Control");
    keys.up("Control");
    keys.down("Control");
    keys.wait(250);
    expect(keys.isOpen()).toBe(true);
    keys.up("Control");
    expect(keys.isOpen()).toBe(false);
  });

  it("stays closed for a single hold and for shortcuts pressed in a row", () => {
    const keys = setup();
    keys.down("Control");
    keys.wait(1000);
    expect(keys.isOpen()).toBe(false);
    keys.down("c");
    keys.up("Control");
    keys.down("Control");
    keys.wait(1000);
    expect(keys.isOpen()).toBe(false);
  });
});
