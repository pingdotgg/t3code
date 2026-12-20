import { describe, expect, it } from "vite-plus/test";

import { parseDesktopSnapShotShortcut, snapShotShortcutKeyLabels } from "./snapShotShortcut";

describe("desktop-approved window capture shortcut labels", () => {
  it.each([
    ["Press <Shift><Control>2", ["Ctrl", "⇧", "2"]],
    ["Ctrl+Shift+8", ["Ctrl", "⇧", "8"]],
    ["Press <Control>equal", ["Ctrl", "="]],
    ["Press <Super>Print", ["Super", "Printscreen"]],
    ["Press <Shift><Control>exclam", ["Ctrl", "⇧", "!"]],
    ["Ctrl+Shift+<", ["Ctrl", "⇧", "<"]],
    ["Ctrl+Shift+PgUp", ["Ctrl", "⇧", "PageUp"]],
  ])("formats %s using the shared keycap labels", (label, expected) => {
    const shortcut = parseDesktopSnapShotShortcut(label);
    expect(shortcut).not.toBeNull();
    expect(snapShotShortcutKeyLabels(shortcut!, "Linux")).toEqual(expected);
  });
});
