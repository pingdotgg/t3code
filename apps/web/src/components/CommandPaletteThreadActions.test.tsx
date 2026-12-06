import { EnvironmentId, ThreadId, type ContextMenuItem } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { ThreadActionMenuId } from "./threadActionMenu.logic";

const menu = vi.hoisted(() => ({
  items: [] as ReadonlyArray<unknown>,
  run: vi.fn(),
}));
vi.mock("../hooks/useThreadActionMenu", () => ({
  useThreadActionMenu: () => ({
    openMenu: () => {},
    closeMenu: () => {},
    readMenu: () => ({ items: menu.items, run: menu.run }),
  }),
}));

import { useCommandPaletteThreadActions } from "./CommandPaletteThreadActions";

const rows = () =>
  useCommandPaletteThreadActions({
    threadRef: { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread") },
    projectCwd: null,
  });

describe("palette rows for a pair's controls", () => {
  const items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>> = [
    { id: "pair-pause-supervision", label: "Pause supervision", icon: "pause" },
    { id: "pair-check-in", label: "Check in now", icon: "calendar-clock", disabled: true },
    { id: "pair-stop", label: "Stop pair", icon: "circle-stop" },
    {
      id: "pair-settle",
      label: "Settle pair",
      icon: "archive",
      disabled: true,
      detail: "After it stops",
    },
    { id: "archive", label: "Archive", icon: "archive" },
  ];

  it("keeps the menu's order and disabled state, and matches a search for pair", () => {
    menu.items = items;
    const found = rows();
    expect(found.map((row) => [row.value, row.disabled === true])).toEqual([
      ["thread-action:pair-pause-supervision", false],
      ["thread-action:pair-check-in", true],
      ["thread-action:pair-stop", false],
      ["thread-action:pair-settle", true],
      ["thread-action:archive", false],
    ]);
    expect(found.map((row) => row.searchTerms)).toEqual([
      ["pair"],
      ["pair"],
      ["pair"],
      ["pair"],
      [],
    ]);
    expect(found[3]).toMatchObject({ description: "After it stops" });
  });

  it("runs the chosen pair action through the menu's runner", () => {
    menu.items = items;
    menu.run.mockClear();
    const stop = rows().find((row) => row.value === "thread-action:pair-stop");
    if (stop?.kind !== "action") throw new Error("expected an action row");
    void stop.run();
    expect(menu.run).toHaveBeenCalledExactlyOnceWith("pair-stop");
  });
});
