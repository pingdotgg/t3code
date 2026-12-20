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

  it("omits bounds for elements macOS clips to a 1 px strip at a scroll container's edge", async () => {
    const window = { x: 170, y: 30, width: 1_100, height: 780 };
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        name: "T3 Code (Dev)",
        bounds: window,
        children: async () => [
          {
            role: "button",
            name: "Worktrees",
            bounds: { x: 219, y: 699, width: 223, height: 32 },
            children: async () => [],
          },
          {
            role: "button",
            name: "Environments",
            bounds: { x: 219, y: 756, width: 223, height: 1 },
            visible: true,
            children: async () => [],
          },
          {
            role: "button",
            name: "Archive",
            bounds: { x: 219, y: 756, width: 223, height: 1 },
            visible: true,
            children: async () => [],
          },
        ],
      },
      window,
      { width: window.width, height: window.height },
    );

    expect(tree?.root.children.map((child) => [child.name, child.bounds])).toEqual([
      ["Worktrees", { x: 49, y: 669, width: 223, height: 32 }],
      ["Environments", null],
      ["Archive", null],
    ]);
  });

  it("omits bounds for a lone element clipped to its scroll container's edge", async () => {
    const window = { x: 170, y: 30, width: 1_100, height: 780 };
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        bounds: window,
        children: async () => [
          {
            role: "group",
            name: "Sections",
            bounds: { x: 219, y: 600, width: 223, height: 157 },
            children: async () => [
              {
                role: "button",
                name: "About",
                bounds: { x: 219, y: 720, width: 223, height: 32 },
                children: async () => [],
              },
              {
                role: "separator",
                bounds: { x: 219, y: 756, width: 223, height: 1 },
                children: async () => [],
              },
              {
                role: "button",
                name: "Archive",
                bounds: { x: 219, y: 756, width: 223, height: 1 },
                visible: true,
                children: async () => [],
              },
            ],
          },
        ],
      },
      window,
      { width: window.width, height: window.height },
    );

    expect(tree?.root.children[0]?.children.map((child) => [child.role, child.bounds])).toEqual([
      ["button", { x: 49, y: 690, width: 223, height: 32 }],
      ["separator", { x: 49, y: 726, width: 223, height: 1 }],
      ["button", null],
    ]);
  });

  it("omits bounds for clipped text runs narrower than their clipped heading", async () => {
    const window = { x: 170, y: 30, width: 1_100, height: 780 };
    const heading = (name: string, textWidth: number) => ({
      role: "heading",
      name,
      bounds: { x: 219, y: 801, width: 223, height: 1 },
      children: async () => [
        {
          role: "static_text",
          value: name,
          bounds: { x: 227, y: 801, width: textWidth, height: 1 },
          children: async () => [],
        },
      ],
    });
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        bounds: window,
        children: async () => [heading("Connections", 70), heading("More", 32)],
      },
      window,
      { width: window.width, height: window.height },
    );

    const bounds = (node: { bounds: unknown; children: ReadonlyArray<{ bounds: unknown }> }) => [
      node.bounds,
      ...node.children.map((child) => child.bounds),
    ];
    expect(tree?.root.children.flatMap(bounds)).toEqual([null, null, null, null]);
  });

  it("keeps bounds for a lone thin element and a thin wrapper around it", async () => {
    const window = { x: 170, y: 30, width: 1_100, height: 780 };
    const separator = { x: 570, y: 130, width: 1, height: 400 };
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        bounds: window,
        children: async () => [
          {
            role: "group",
            name: "Divider",
            bounds: separator,
            children: async () => [
              { role: "separator", bounds: separator, children: async () => [] },
            ],
          },
        ],
      },
      window,
      { width: 2_200, height: 1_560 },
    );

    const divider = tree?.root.children[0];
    expect(divider?.bounds).toEqual({ x: 800, y: 200, width: 2, height: 800 });
    expect(divider?.children[0]?.bounds).toEqual({ x: 800, y: 200, width: 2, height: 800 });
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
