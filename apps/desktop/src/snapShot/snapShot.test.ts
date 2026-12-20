import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import {
  accessibleWindowElementTree,
  findAccessibleWindow,
  toElectronAccelerator,
} from "./snapShot.ts";

describe("accessibleWindowElementTree", () => {
  it("reports truncated roles, action names and action lists", async () => {
    const bounds = { x: 0, y: 0, width: 320, height: 240 };
    const actions = Array.from({ length: 33 }, (_, i) => "choice " + i);
    for (const props of [{ role: "x".repeat(101) }, { actions: ["x".repeat(101)] }, { actions }]) {
      const tree = await accessibleWindowElementTree(
        { role: "window", ...props, bounds, children: async () => [] },
        bounds,
        bounds,
      );
      expect(tree?.truncated).toBe(true);
      expect(tree?.root.role.length).toBeLessThanOrEqual(100);
      expect(tree?.root.actions?.length ?? 0).toBeLessThanOrEqual(32);
    }
  });

  it("maps element bounds into captured-image pixels and keeps semantic state", async () => {
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        name: "Editor",
        bounds: { x: 100, y: 200, width: 800, height: 600 },
        active: true,
        children: async () => [
          {
            role: "button",
            name: "Save",
            description: "Save the document",
            bounds: { x: 300, y: 350, width: 100, height: 50 },
            focused: true,
            actions: ["press", "press"],
            children: async () => [],
          },
        ],
      },
      { x: 100, y: 200, width: 800, height: 600 },
      { width: 1_600, height: 1_200 },
    );

    expect(tree).toEqual({
      truncated: false,
      root: {
        role: "window",
        name: "Editor",
        bounds: { x: 0, y: 0, width: 1_600, height: 1_200 },
        state: { active: true },
        children: [
          {
            role: "button",
            name: "Save",
            description: "Save the document",
            bounds: { x: 400, y: 300, width: 200, height: 100 },
            state: { focused: true },
            actions: ["press"],
            children: [],
          },
        ],
      },
    });
  });

  it("omits bounds for elements Chromium reports as a 1 point sliver at a scroll edge", async () => {
    // Frames read from T3 Code's own Settings list on macOS: "Worktrees" is visible, the
    // rows below it are scrolled out of view and Chromium clamps each to a 1 point
    // rect on the list's bottom edge instead of omitting it.
    const window = { x: 170, y: 30, width: 1_100, height: 780 };
    const row = (
      name: string,
      bounds: { x: number; y: number; width: number; height: number },
    ) => ({
      role: "button",
      name,
      bounds,
      children: async () => [],
    });
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        name: "T3 Code (Dev)",
        bounds: window,
        children: async () => [
          row("Worktrees", { x: 219, y: 699, width: 223, height: 32 }),
          row("Environments", { x: 219, y: 756, width: 223, height: 1 }),
          row("Archive", { x: 219, y: 756, width: 223, height: 1 }),
        ],
      },
      window,
      { width: 2_200, height: 1_560 },
    );

    expect(tree?.root.children.map((child) => [child.name, child.bounds])).toEqual([
      ["Worktrees", { x: 98, y: 1_338, width: 446, height: 64 }],
      ["Environments", null],
      ["Archive", null],
    ]);
  });

  it("collapses anonymous wrapper chains and removes duplicate text fields", async () => {
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        name: "Editor",
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        children: async () => [
          {
            role: "group",
            bounds: { x: 0, y: 0, width: 800, height: 600 },
            children: async () => [
              {
                role: "group",
                bounds: { x: 0, y: 0, width: 800, height: 600 },
                children: async () => [
                  {
                    role: "button",
                    name: "Save",
                    value: "Save",
                    description: "Save",
                    bounds: { x: 20, y: 30, width: 80, height: 24 },
                    actions: ["press"],
                    children: async () => [],
                  },
                  {
                    role: "group",
                    bounds: null,
                    children: async () => [],
                  },
                ],
              },
            ],
          },
        ],
      },
      { x: 0, y: 0, width: 800, height: 600 },
      { width: 800, height: 600 },
    );

    expect(tree?.root.children).toEqual([
      {
        role: "button",
        name: "Save",
        bounds: { x: 20, y: 30, width: 80, height: 24 },
        actions: ["press"],
        children: [],
      },
    ]);
  });

  it("marks trees truncated before their serialized payload grows without bound", async () => {
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        children: async () =>
          Array.from({ length: 10 }, (_, index) => ({
            role: "text",
            value: `${index}${"x".repeat(8_000)}`,
            bounds: null,
            children: async () => [],
          })),
      },
      { x: 0, y: 0, width: 800, height: 600 },
      { width: 800, height: 600 },
    );

    expect(tree?.truncated).toBe(true);
    expect(tree?.root.children.length).toBeLessThan(10);
    expect(JSON.stringify(tree).length).toBeLessThanOrEqual(32_000);
  });
});

describe("findAccessibleWindow", () => {
  const captured = {
    title: "Editor",
    bounds: { x: 100, y: 200, width: 800, height: 600 },
  };

  it("matches one window by its captured bounds", () => {
    const windows = [
      { name: "Private", bounds: { x: 0, y: 0, width: 400, height: 300 } },
      { name: "Editor", bounds: { x: 101, y: 199, width: 800, height: 601 } },
    ];

    expect(findAccessibleWindow(windows, captured)).toBe(windows[1]);
  });

  it("does not match equal bounds with a different title", () => {
    expect(
      findAccessibleWindow(
        [{ name: "Private", bounds: { x: 100, y: 200, width: 800, height: 600 } }],
        captured,
      ),
    ).toBeUndefined();
  });
});

describe("toElectronAccelerator", () => {
  // The settings recorder stores shortcuts through parseKeybindingShortcut, which lowercases keys.
  it.each([
    ["mod+shift+arrowup", "CommandOrControl+Shift+Up"],
    ["mod+shift+2", "CommandOrControl+Shift+2"],
  ])("maps a recorded %s to an Electron accelerator", (recorded, accelerator) => {
    expect(toElectronAccelerator(parseKeybindingShortcut(recorded)!)).toBe(accelerator);
  });
});
