import { describe, expect, it } from "vite-plus/test";

import {
  hardwareShortcutSections,
  type HardwareShortcutOverrides,
  nativeHardwareShortcuts,
  readHardwareShortcutOverrides,
  recordedShortcut,
  removeHardwareShortcut,
  resetHardwareShortcut,
  setHardwareShortcut,
} from "./hardwareShortcuts.ts";

const commands = ["back", "files", "terminal"] as const;
const rowOf = (overrides: HardwareShortcutOverrides, command: string) =>
  hardwareShortcutSections({ commands, overrides, platform: "iPad", query: "" })
    .flatMap(({ rows }) => rows)
    .find((row) => row.command === command);

describe("hardware shortcuts", () => {
  it("warns both commands about a shared shortcut and runs the one changed last", () => {
    const shared = setHardwareShortcut({}, "terminal", "mod+[", "mod+shift+t");
    expect(rowOf(shared, "terminal")).toMatchObject({ conflicts: ["Back"], changed: true });
    expect(rowOf(shared, "back")?.conflicts).toEqual(["Open terminal"]);
    const running = (overrides: HardwareShortcutOverrides) =>
      nativeHardwareShortcuts(["back", "terminal"], overrides, "iPad")
        .filter(({ key }) => key === "[")
        .map(({ command }) => command);
    expect(running(shared)).toEqual(["terminal"]);
    // The order survives saving, and a command that is not available gives its shortcut up.
    const again = setHardwareShortcut(shared, "back", "mod+[", null);
    expect(running(readHardwareShortcutOverrides(JSON.parse(JSON.stringify(again))))).toEqual([
      "back",
    ]);
    expect(nativeHardwareShortcuts(["back"], shared, "iPad")).toMatchObject([
      { command: "back", key: "[", mod: true },
    ]);
  });

  it("adds, removes and resets shortcuts", () => {
    const two = setHardwareShortcut({}, "files", "mod+alt+f", null);
    expect(rowOf(two, "files")?.shortcuts.map(({ label }) => label)).toEqual(["⇧⌘F", "⌥⌘F"]);
    const none = removeHardwareShortcut(
      removeHardwareShortcut(two, "files", "mod+alt+f"),
      "files",
      "mod+shift+f",
    );
    expect(rowOf(none, "files")).toMatchObject({ shortcuts: [], changed: true });
    expect(nativeHardwareShortcuts(["files"], none, "iPad")).toEqual([]);
    expect(rowOf(resetHardwareShortcut(none, "files"), "files")).toMatchObject({ changed: false });
  });

  it("refuses keys that would stop typing or editing from working", () => {
    const press = (key: string, modifiers: Partial<Parameters<typeof recordedShortcut>[0]> = {}) =>
      recordedShortcut(
        { key, mod: false, ctrl: false, shift: false, alt: false, ...modifiers },
        "iPad",
      );
    expect(press("j", { mod: true, shift: true })).toEqual({ keys: "mod+shift+j" });
    expect(press("escape")).toEqual({ cancelled: true });
    expect(press("j", { shift: true })).toHaveProperty("problem");
    expect(press("c", { mod: true })).toHaveProperty("problem");
    expect(press("enter", { mod: true })).toHaveProperty("problem");
  });
});
