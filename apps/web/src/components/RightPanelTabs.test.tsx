import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { rightPanelSurfaceActions, surfaceShortcutActionForKey } from "./RightPanelTabs";

describe("right panel surface actions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const inputs = () => ({
    panels: {
      preview: { available: true, onOpen: () => undefined },
      diff: { available: true, onOpen: () => undefined },
      terminal: { available: true, onOpen: () => undefined },
      device: { available: true, onOpen: () => undefined },
      "pull-request": { available: true, onOpen: () => undefined },
      "pull-requests": { available: true, onOpen: () => undefined },
      files: { available: true, onOpen: () => undefined },
    },
  });

  it("keeps launcher order, letters and copy for registered and local surfaces", () => {
    const actions = rightPanelSurfaceActions(inputs());
    expect(actions.map((action) => [action.shortcut, action.label])).toEqual([
      ["B", "Browser"],
      ["T", "Terminal"],
      ["F", "Files"],
      ["D", "Diff"],
      ["P", "Pull request"],
      ["L", "Linked pull requests"],
      ["M", "Device"],
    ]);
    expect(actions.find((action) => action.id === "diff")).toMatchObject({
      unavailableHint: "Available for Git repositories.",
      unavailableReason: "Diff is only available for server threads in Git repositories.",
    });
  });

  it("lists offered plugin views after the panels, with no launcher letter", () => {
    const actions = rightPanelSurfaceActions({
      ...inputs(),
      pluginViews: [
        { surfaceId: "plugin-view:installation-1:board", title: "Board", onOpen: () => undefined },
      ],
    });
    expect(actions.at(-1)).toMatchObject({
      id: "plugin-view:installation-1:board",
      label: "Board",
      shortcut: "",
      available: true,
    });
    // The Mod+T menu and the empty launcher match letters; a plugin view never claims one.
    for (const key of ["b", "Board", ""]) {
      expect(surfaceShortcutActionForKey(actions, shortcutEvent(key))?.id).not.toBe(
        "plugin-view:installation-1:board",
      );
    }
  });
});

function shortcutEvent(
  key: string,
  overrides: Partial<Parameters<typeof surfaceShortcutActionForKey>[1]> = {},
): Parameters<typeof surfaceShortcutActionForKey>[1] {
  return {
    key,
    altKey: false,
    ctrlKey: false,
    defaultPrevented: false,
    isComposing: false,
    metaKey: false,
    ...overrides,
  };
}

describe("surface shortcuts", () => {
  const actions = [
    { shortcut: "B", available: true, label: "Browser" },
    { shortcut: "D", available: false, label: "Diff" },
    { shortcut: "T", available: true, label: "Terminal" },
    { shortcut: "M", available: true, label: "Device" },
  ] as const;

  it("falls back to the physical key when the layout types a non-Latin letter or mark", () => {
    // Ukrainian layout: the B key types "и".
    expect(surfaceShortcutActionForKey(actions, shortcutEvent("\u0438", { code: "KeyB" }))).toBe(
      actions[0],
    );
    // Greek layout: the B key types "β".
    expect(surfaceShortcutActionForKey(actions, shortcutEvent("\u03b2", { code: "KeyB" }))).toBe(
      actions[0],
    );
    // Thai layout: the B key types the vowel sign "\u0e34", a combining mark.
    expect(surfaceShortcutActionForKey(actions, shortcutEvent("\u0e34", { code: "KeyB" }))).toBe(
      actions[0],
    );
    // Arabic (101) layout: the B key types lam alef "\u0644\u0627", two code points.
    expect(
      surfaceShortcutActionForKey(actions, shortcutEvent("\u0644\u0627", { code: "KeyB" })),
    ).toBe(actions[0]);
    // Ukrainian layout: the D key types "\u0432", but the Diff surface is unavailable.
    expect(
      surfaceShortcutActionForKey(actions, shortcutEvent("\u0432", { code: "KeyD" })),
    ).toBeNull();
  });
});
