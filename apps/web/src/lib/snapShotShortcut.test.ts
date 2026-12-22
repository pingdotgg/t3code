import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  parseKeybindingShortcut,
} from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import {
  parseDesktopSnapShotShortcut,
  snapShotKeybindingConflict,
  snapShotShortcutKeyLabels,
} from "./snapShotShortcut";

describe("desktop-approved window capture shortcut labels", () => {
  it.each([
    ["Press <Shift><Control>2", ["Ctrl", "⇧", "2"]],
    ["Ctrl+Shift+8", ["Ctrl", "⇧", "8"]],
    ["Press <Control>equal", ["Ctrl", "="]],
    ["Press <Super>Print", ["Super", "Printscreen"]],
  ])("formats %s using the shared keycap labels", (label, expected) => {
    const shortcut = parseDesktopSnapShotShortcut(label);
    expect(shortcut).not.toBeNull();
    expect(snapShotShortcutKeyLabels(shortcut!, "Linux")).toEqual(expected);
  });
});

describe("snapShotKeybindingConflict", () => {
  it.each([
    ["disabled rule", "ctrl+alt+9", "ctrl+alt+9", "false", "Linux", null],
    [
      "!(isMac || focus) on macOS",
      "cmd+alt+9",
      "cmd+alt+9",
      "!(isMac || terminalFocus)",
      "MacIntel",
      null,
    ],
    [
      "false || focus",
      "ctrl+alt+9",
      "ctrl+alt+9",
      "false || terminalFocus",
      "Linux",
      "terminal.split",
    ],
    ["web-only rule", "ctrl+alt+9", "ctrl+alt+9", "isWeb && terminalFocus", "Linux", null],
    ["unknown !isWindows", "ctrl+alt+9", "ctrl+alt+9", "!isWindows", "Win32", "terminal.split"],
    ["desktop rule", "ctrl+1", "mod+1", "!modelPickerOpen && isDesktop", "Linux", "terminal.split"],
    ["unconditional rule", "ctrl+alt+9", "ctrl+alt+9", undefined, "Linux", "terminal.split"],
  ])("%s", (_label, candidateKey, ruleKey, when, platform, expected) => {
    const candidate = parseKeybindingShortcut(candidateKey)!;
    const keybindings = compileResolvedKeybindingsConfig([
      { key: ruleKey, command: "terminal.split", ...(when ? { when } : {}) },
    ]);
    expect(snapShotKeybindingConflict(candidate, keybindings, platform)).toBe(expected);
  });

  it("ignores other-platform default usage period shortcuts while keeping same-platform ones", () => {
    const ctrlAlt3 = parseKeybindingShortcut("ctrl+alt+3")!;
    const cmdShift3 = parseKeybindingShortcut("cmd+shift+3")!;
    const ctrlShift3 = parseKeybindingShortcut("ctrl+shift+3")!;
    const cmdAlt3 = parseKeybindingShortcut("cmd+alt+3")!;
    expect(snapShotKeybindingConflict(ctrlAlt3, DEFAULT_RESOLVED_KEYBINDINGS, "Linux")).toBeNull();
    expect(snapShotKeybindingConflict(ctrlAlt3, DEFAULT_RESOLVED_KEYBINDINGS, "Win32")).toBeNull();
    expect(
      snapShotKeybindingConflict(cmdShift3, DEFAULT_RESOLVED_KEYBINDINGS, "MacIntel"),
    ).toBeNull();
    expect(snapShotKeybindingConflict(ctrlShift3, DEFAULT_RESOLVED_KEYBINDINGS, "Linux")).toBe(
      "usage.period.month",
    );
    expect(snapShotKeybindingConflict(cmdAlt3, DEFAULT_RESOLVED_KEYBINDINGS, "MacIntel")).toBe(
      "usage.period.month",
    );
  });
});
