import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_THREAD_CONTEXT_MENU_LAYOUT,
  MAX_QUICK_MENU_ITEMS,
  THREAD_CONTEXT_MENU_ITEMS,
  isDefaultThreadContextMenuLayout,
  moveThreadContextMenuItem,
  reorderThreadContextMenuItem,
  resolveThreadContextMenuLayout,
  storedThreadContextMenuLayout,
} from "./threadContextMenuLayout";

describe("threadContextMenuLayout", () => {
  it("resolves defaults, deduplicates, spills quick overflow, and appends newly added items", () => {
    expect(resolveThreadContextMenuLayout(undefined)).toEqual(DEFAULT_THREAD_CONTEXT_MENU_LAYOUT);
    expect(resolveThreadContextMenuLayout({})).toEqual(DEFAULT_THREAD_CONTEXT_MENU_LAYOUT);

    const resolved = resolveThreadContextMenuLayout({
      quick: ["pin", "rename", "copy-thread", "archive", "delete", "settle", "pin", "unknown-id"],
      primary: ["continue-elsewhere"],
      secondary: [],
      hidden: ["mark-unread"],
    });

    expect(resolved.quick).toHaveLength(MAX_QUICK_MENU_ITEMS);
    expect(resolved.quick).toEqual(["pin", "rename", "copy-thread", "archive", "delete"]);
    expect(resolved.primary[0]).toBe("settle");
    expect(resolved.primary).toContain("continue-elsewhere");
    expect(resolved.secondary).toContain("group");
    expect(resolved.hidden).toEqual(["mark-unread"]);
    const allIds = [
      ...resolved.quick,
      ...resolved.primary,
      ...resolved.secondary,
      ...resolved.hidden,
    ];
    expect(allIds.toSorted()).toEqual(THREAD_CONTEXT_MENU_ITEMS.map((item) => item.id).toSorted());
  });

  it("moves, reorders, enforces the quick-icon limit, and collapses back to empty when default", () => {
    // Quick starts full at 5 items, so moving a 6th item in is rejected.
    const rejected = moveThreadContextMenuItem(
      DEFAULT_THREAD_CONTEXT_MENU_LAYOUT,
      "settle",
      "quick",
    );
    expect(rejected).toBe(DEFAULT_THREAD_CONTEXT_MENU_LAYOUT);

    // Moving an item out of quick opens a slot.
    const freed = moveThreadContextMenuItem(
      DEFAULT_THREAD_CONTEXT_MENU_LAYOUT,
      "archive",
      "secondary",
    );
    expect(freed.quick).toHaveLength(4);
    expect(freed.secondary.at(-1)).toBe("archive");

    const promoted = moveThreadContextMenuItem(freed, "settle", "quick");
    expect(promoted.quick).toEqual(["pin", "rename", "copy-thread", "delete", "settle"]);
    expect(isDefaultThreadContextMenuLayout(promoted)).toBe(false);
    expect(storedThreadContextMenuLayout(promoted)).toEqual(promoted);

    const reordered = reorderThreadContextMenuItem(promoted, "settle", -1);
    expect(reordered.quick).toEqual(["pin", "rename", "copy-thread", "settle", "delete"]);

    expect(storedThreadContextMenuLayout(DEFAULT_THREAD_CONTEXT_MENU_LAYOUT)).toEqual({});
  });
});
