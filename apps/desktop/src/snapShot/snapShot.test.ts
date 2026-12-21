import { it as effectIt } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseKeybindingShortcut } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import {
  accessibleWindowElementTree,
  accessibleWindowText,
  compactAccessibilityTree,
  findAccessibleWindow,
  isWaylandSession,
  toElectronAccelerator,
} from "./snapShot.ts";

describe("accessibleWindowText", () => {
  it("caps large text without splitting a surrogate pair", () => {
    expect(
      accessibleWindowText(
        {
          value: "abc😀def",
          children: [],
        },
        5,
      ),
    ).toBe("abc😀");
  });

  it("stops traversing very large trees", () => {
    expect(
      accessibleWindowText(
        {
          children: [
            ...Array.from({ length: 10_000 }, () => ({ children: [] })),
            { value: "past node limit", children: [] },
          ],
        },
        100,
      ),
    ).not.toContain("past node limit");
  });
});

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

  it("uses null child bounds when a Wayland provider reports only the root origin", async () => {
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        children: async () => [
          {
            role: "button",
            name: "Save",
            bounds: { x: 0, y: 0, width: 100, height: 50 },
            children: async () => [],
          },
        ],
      },
      { x: 0, y: 0, width: 800, height: 600 },
      { width: 1_600, height: 1_200 },
      { locationsReliable: true, verifyDescendantLocations: true },
    );

    expect(tree?.root.bounds).toEqual({ x: 0, y: 0, width: 1_600, height: 1_200 });
    expect(tree?.root.children[0]?.bounds).toBeNull();
  });

  it("keeps Wayland child bounds after observing real position variation", async () => {
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        children: async () => [
          {
            role: "button",
            name: "Save",
            bounds: { x: 20, y: 30, width: 100, height: 50 },
            children: async () => [],
          },
        ],
      },
      { x: 0, y: 0, width: 800, height: 600 },
      { width: 1_600, height: 1_200 },
      { locationsReliable: true, verifyDescendantLocations: true },
    );

    expect(tree?.root.children[0]?.bounds).toEqual({ x: 40, y: 60, width: 200, height: 100 });
  });

  it("does not mistake a title-bar offset for varying descendant positions", async () => {
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        bounds: { x: 100, y: 229, width: 800, height: 571 },
        children: async () => [
          {
            role: "button",
            name: "Save",
            bounds: { x: 100, y: 229, width: 100, height: 50 },
            children: async () => [],
          },
        ],
      },
      { x: 100, y: 200, width: 800, height: 600 },
      { width: 1_600, height: 1_200 },
      { locationsReliable: true, verifyDescendantLocations: true },
    );
    expect(tree?.root.children[0]?.bounds).toBeNull();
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

  it("keeps thin frames that only match their own wrapper or sit apart on the same line", async () => {
    const window = { x: 170, y: 30, width: 1_100, height: 780 };
    const element = (
      role: string,
      name: string,
      bounds: { x: number; y: number; width: number; height: number },
      children: ReadonlyArray<object> = [],
    ) => ({ role, name, bounds, children: async () => children });
    const wrapped = (
      name: string,
      bounds: { x: number; y: number; width: number; height: number },
    ) => element("group", name, bounds, [element("separator", `${name} line`, bounds)]);
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        name: "T3 Code (Dev)",
        bounds: window,
        children: async () => [
          wrapped("Upload one", { x: 230, y: 300, width: 200, height: 1 }),
          wrapped("Upload two", { x: 530, y: 300, width: 200, height: 1 }),
          wrapped("Divider one", { x: 570, y: 130, width: 1, height: 200 }),
          wrapped("Divider two", { x: 570, y: 430, width: 1, height: 200 }),
        ],
      },
      window,
      { width: 2_200, height: 1_560 },
    );

    const expected = [
      { x: 120, y: 540, width: 400, height: 2 },
      { x: 720, y: 540, width: 400, height: 2 },
      { x: 800, y: 200, width: 2, height: 400 },
      { x: 800, y: 800, width: 2, height: 400 },
    ];
    expect(tree?.root.children.map((child) => child.bounds)).toEqual(expected);
    expect(tree?.root.children.map((child) => child.children[0]?.bounds)).toEqual(expected);
  });

  it("omits bounds for the narrower labels inside rows clipped to the same sliver", async () => {
    const window = { x: 170, y: 30, width: 1_100, height: 780 };
    const row = (name: string) => ({
      role: "button",
      name,
      bounds: { x: 219, y: 756, width: 223, height: 1 },
      children: async () => [
        {
          role: "text",
          name: `${name} label`,
          bounds: { x: 251, y: 756, width: 90, height: 1 },
          children: async () => [],
        },
      ],
    });
    const tree = await accessibleWindowElementTree(
      {
        role: "window",
        name: "T3 Code (Dev)",
        bounds: window,
        children: async () => [row("Labs"), row("About")],
      },
      window,
      { width: 2_200, height: 1_560 },
    );

    expect(
      tree?.root.children.flatMap((child) => [child.bounds, child.children[0]?.bounds]),
    ).toEqual([null, null, null, null]);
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

  it("stops descending a cyclic tree", async () => {
    const group = {
      role: "group",
      name: "Loop",
      bounds: null,
      children: async () => [group],
    };
    const tree = await accessibleWindowElementTree(
      { role: "window", name: "Inbox", bounds: null, children: async () => [group] },
      { x: 0, y: 0, width: 800, height: 600 },
      { width: 800, height: 600 },
    );

    expect(tree?.truncated).toBe(true);
    expect(tree?.root.name).toBe("Inbox");
  });
});

describe("compactAccessibilityTree", () => {
  it("keeps anonymous groups that organize multiple semantic children", () => {
    const compacted = compactAccessibilityTree({
      role: "window",
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      children: [
        {
          role: "group",
          bounds: { x: 0, y: 0, width: 800, height: 100 },
          children: [
            { role: "button", name: "Back", bounds: null, children: [] },
            { role: "button", name: "Forward", bounds: null, children: [] },
          ],
        },
      ],
    });

    expect(compacted.root.children[0]?.role).toBe("group");
    expect(compacted.root.children[0]?.children).toHaveLength(2);
  });
});

describe("findAccessibleWindow", () => {
  const captured = {
    title: "Editor",
    bounds: { x: 100, y: 200, width: 800, height: 600 },
  };

  const chromeCapture = {
    title: "Issues · pingdotgg/t3code",
    bounds: captured.bounds,
    platform: "darwin" as const,
    bundleId: "com.google.Chrome",
  };
  const chromeWindow = {
    name: `${chromeCapture.title} - Google Chrome – Profile`,
    bounds: chromeCapture.bounds,
    active: true,
  };

  it("uses a browser suffix only when no exact title matches", () => {
    const exact = { name: chromeCapture.title, bounds: chromeCapture.bounds };
    expect(findAccessibleWindow([chromeWindow, exact], chromeCapture)).toBe(exact);
    expect(findAccessibleWindow([chromeWindow], chromeCapture)).toBe(chromeWindow);
  });

  it("rejects browser suffix matches with wrong bounds, page titles, or ambiguous windows", () => {
    expect(
      findAccessibleWindow(
        [{ ...chromeWindow, bounds: { ...chromeWindow.bounds, x: 0 } }],
        chromeCapture,
      ),
    ).toBeUndefined();
    expect(
      findAccessibleWindow([chromeWindow, { ...chromeWindow, active: false }], chromeCapture),
    ).toBeUndefined();
    expect(
      findAccessibleWindow([chromeWindow], { ...chromeCapture, title: "Issues" }),
    ).toBeUndefined();
    expect(
      findAccessibleWindow([chromeWindow], {
        ...chromeCapture,
        title: `${chromeCapture.title} - Google Chrome`,
      }),
    ).toBeUndefined();
  });

  it("keeps strict titles outside macOS Chrome and Chromium", () => {
    for (const identity of [
      { platform: "linux" as const, bundleId: "com.google.Chrome" },
      { platform: "win32" as const, bundleId: "com.google.Chrome" },
      { platform: "darwin" as const, bundleId: "com.example.Editor" },
      { platform: "darwin" as const, bundleId: undefined },
    ]) {
      expect(
        findAccessibleWindow([chromeWindow], { ...chromeCapture, ...identity }),
      ).toBeUndefined();
    }
  });

  it("matches one window by its captured bounds", () => {
    const windows = [
      { name: "Private", bounds: { x: 0, y: 0, width: 400, height: 300 } },
      { name: "Editor", bounds: { x: 101, y: 199, width: 800, height: 601 } },
    ];

    expect(findAccessibleWindow(windows, captured)).toBe(windows[1]);
  });

  it("uses the captured source title when the active title changed", () => {
    const windows = [{ name: "Editor — saved", bounds: captured.bounds }];

    expect(
      findAccessibleWindow(windows, {
        ...captured,
        title: "Editor — saving",
        sourceTitle: "Editor — saved",
      }),
    ).toBe(windows[0]);
  });

  it("uses the active match to disambiguate equal windows", () => {
    const windows = [
      { name: "Editor", bounds: captured.bounds, active: false },
      { name: "Editor", bounds: captured.bounds, active: true },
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

  it("matches a Wayland window whose accessibility provider omits its screen position", () => {
    const captured = {
      title: "hello world (Draft) - Text Editor",
      bounds: { x: 479, y: 342, width: 700, height: 520 },
    };
    const windows = [{ name: captured.title, bounds: { x: 0, y: 0, width: 700, height: 520 } }];

    expect(findAccessibleWindow(windows, captured, "wayland")).toBe(windows[0]);
    expect(findAccessibleWindow(windows, captured)).toBeUndefined();
  });

  it("matches a decorated Wayland window by its verified client size", () => {
    const clientBounds = { x: 100, y: 229, width: 800, height: 571 };
    const windows = [{ name: captured.title, bounds: { ...clientBounds, x: 0, y: 0 } }];
    expect(findAccessibleWindow(windows, { ...captured, clientBounds }, "wayland")).toBe(
      windows[0],
    );
    expect(findAccessibleWindow(windows, { ...captured, clientBounds })).toBeUndefined();
    expect(findAccessibleWindow(windows, captured, "wayland")).toBeUndefined();
  });

  it("does not guess between client-size and frame-size matches", () => {
    const clientBounds = { x: 100, y: 229, width: 800, height: 571 };
    const windows = [
      { name: captured.title, bounds: clientBounds },
      { name: captured.title, bounds: captured.bounds },
    ];
    expect(findAccessibleWindow(windows, { ...captured, clientBounds }, "wayland")).toBeUndefined();
    expect(
      findAccessibleWindow(
        [
          { name: "Private", bounds: clientBounds },
          { name: captured.title, bounds: { ...clientBounds, height: 550 } },
        ],
        { ...captured, clientBounds },
        "wayland",
      ),
    ).toBeUndefined();
  });

  it("distinguishes same-title Wayland windows by size", () => {
    const windows = [
      { name: "Editor", bounds: { x: 0, y: 0, width: 400, height: 300 } },
      { name: "Editor", bounds: { x: 0, y: 0, width: 801, height: 599 } },
    ];

    expect(findAccessibleWindow(windows, captured, "wayland")).toBe(windows[1]);
  });

  it("does not match an untitled Wayland window by size alone", () => {
    const windows = [{ name: "", bounds: captured.bounds }];

    expect(findAccessibleWindow(windows, { ...captured, title: "" }, "wayland")).toBeUndefined();
  });

  it("accepts one PID-scoped untitled window whose bounds match", () => {
    const windows = [{ name: null, bounds: captured.bounds }];

    expect(
      findAccessibleWindow(windows, captured, "wayland", { allowUntitledUniqueBounds: true }),
    ).toBe(windows[0]);
    expect(findAccessibleWindow(windows, captured, "wayland")).toBeUndefined();
  });

  it("does not fall back to a differently titled PID-scoped window with matching bounds", () => {
    const windows = [{ name: "Preferences", bounds: captured.bounds }];

    expect(
      findAccessibleWindow(windows, captured, "wayland", { allowUntitledUniqueBounds: true }),
    ).toBeUndefined();
  });

  it("does not use unique bounds when a titled match is already ambiguous", () => {
    const windows = [
      { name: "Editor", bounds: captured.bounds },
      { name: "Editor", bounds: { ...captured.bounds, x: 0, y: 0 } },
    ];

    expect(
      findAccessibleWindow(windows, captured, "wayland", { allowUntitledUniqueBounds: true }),
    ).toBeUndefined();
  });

  it.each([
    ["⠋ t3code", "t3code"],
    ["t3code", "⠙ t3code"],
  ])("matches a Wayland spinner starting or stopping: %s → %s", (title, name) => {
    const windows = [{ name, bounds: captured.bounds }];

    expect(findAccessibleWindow(windows, { ...captured, title }, "wayland")).toBe(windows[0]);
  });

  it.each([
    ["⠋ t3code", "⠙ private"],
    ["t3code ⠋", "t3code ⠙"],
    ["⠋t3code", "⠙t3code"],
    ["⠁ t3code", "⠙ t3code"],
    ["⠋", "⠋"],
  ])("does not guess a Wayland title match: %s → %s", (title, name) => {
    expect(
      findAccessibleWindow([{ name, bounds: captured.bounds }], { ...captured, title }, "wayland"),
    ).toBeUndefined();
  });
});

describe("toElectronAccelerator", () => {
  // The settings recorder stores shortcuts through parseKeybindingShortcut, which lowercases keys.
  it.each([
    ["mod+shift+arrowup", "CommandOrControl+Shift+Up"],
    ["mod+shift+arrowdown", "CommandOrControl+Shift+Down"],
    ["ctrl+alt+arrowleft", "Control+Alt+Left"],
    ["ctrl+alt+arrowright", "Control+Alt+Right"],
    ["mod+shift+esc", "CommandOrControl+Shift+Esc"],
    ["mod+shift+space", "CommandOrControl+Shift+Space"],
    ["mod+shift+2", "CommandOrControl+Shift+2"],
  ])("maps a recorded %s to an Electron accelerator", (recorded, accelerator) => {
    expect(toElectronAccelerator(parseKeybindingShortcut(recorded)!)).toBe(accelerator);
  });
});

describe("isWaylandSession", () => {
  effectIt.effect(
    "falls back to a live runtime directory socket when session variables are stripped",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) !== "linux") return;
        yield* Effect.promise(async () => {
          const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
          const { createServer } = await import("node:net");
          const { tmpdir } = await import("node:os");
          const { join } = await import("node:path");
          const runtimeDirectory = await mkdtemp(join(tmpdir(), "t3-wayland-"));
          const socketPath = join(runtimeDirectory, "wayland-0");
          const server = createServer();
          try {
            expect(isWaylandSession("linux", { XDG_RUNTIME_DIR: runtimeDirectory })).toBe(false);
            await writeFile(socketPath, "");
            expect(isWaylandSession("linux", { XDG_RUNTIME_DIR: runtimeDirectory })).toBe(false);
            await rm(socketPath);
            await new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(socketPath, resolve);
            });
            expect(isWaylandSession("linux", { XDG_RUNTIME_DIR: runtimeDirectory })).toBe(true);
            expect(
              isWaylandSession("linux", {
                XDG_RUNTIME_DIR: runtimeDirectory,
                XDG_SESSION_TYPE: "x11",
              }),
            ).toBe(false);
            expect(isWaylandSession("linux", { XDG_RUNTIME_DIR: "/nonexistent-t3-test" })).toBe(
              false,
            );
          } finally {
            if (server.listening) {
              await new Promise<void>((resolve, reject) => {
                server.close((error) => (error ? reject(error) : resolve()));
              });
            }
            await rm(runtimeDirectory, { recursive: true, force: true });
          }
        });
      }),
  );
});
