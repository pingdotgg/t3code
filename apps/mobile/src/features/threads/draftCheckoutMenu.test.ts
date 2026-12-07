import { describe, expect, it, vi } from "vite-plus/test";

import { buildDraftCheckoutMenuItems } from "./draftCheckoutMenu";

describe("buildDraftCheckoutMenuItems", () => {
  it("returns no items when workspace selection is unavailable", () => {
    expect(
      buildDraftCheckoutMenuItems({
        canChooseWorkspace: false,
        workspaceMode: "local",
        worktreePath: null,
        disabled: false,
        onSelectWorkspaceMode: vi.fn(),
      }),
    ).toEqual([]);
  });

  it("builds an inline menu section for current checkout and new worktree", () => {
    const onSelectWorkspaceMode = vi.fn();
    const groups = buildDraftCheckoutMenuItems({
      canChooseWorkspace: true,
      workspaceMode: "local",
      worktreePath: null,
      disabled: false,
      onSelectWorkspaceMode,
    });

    expect(groups).toHaveLength(1);
    const group = groups[0];
    expect(group && "items" in group).toBe(true);
    if (!group || !("items" in group)) return;
    expect(group.inline).toBe(true);
    expect(group.items).toHaveLength(2);

    const [localItem, worktreeItem] = group.items;
    expect(localItem && !("items" in localItem)).toBe(true);
    expect(worktreeItem && !("items" in worktreeItem)).toBe(true);
    if (!localItem || "items" in localItem || !worktreeItem || "items" in worktreeItem) return;

    expect(localItem.title).toBe("Current checkout");
    expect(localItem.selected).toBe(true);
    expect(localItem.disabled).toBe(false);
    expect(worktreeItem.title).toBe("New worktree");
    expect(worktreeItem.selected).toBe(false);
    expect(worktreeItem.disabled).toBe(false);

    worktreeItem.onPress();
    localItem.onPress();
    expect(onSelectWorkspaceMode).toHaveBeenNthCalledWith(1, "worktree");
    expect(onSelectWorkspaceMode).toHaveBeenNthCalledWith(2, "local");
  });

  it("labels a branch worktree checkout and forwards disabled state", () => {
    const groups = buildDraftCheckoutMenuItems({
      canChooseWorkspace: true,
      workspaceMode: "worktree",
      worktreePath: "/repo/.worktrees/feature",
      disabled: true,
      onSelectWorkspaceMode: vi.fn(),
    });

    const group = groups[0];
    if (!group || !("items" in group)) throw new Error("expected inline group");
    const [localItem, worktreeItem] = group.items;
    if (!localItem || "items" in localItem || !worktreeItem || "items" in worktreeItem) {
      throw new Error("expected action items");
    }

    expect(localItem.title).toBe("Current worktree");
    expect(localItem.selected).toBe(false);
    expect(localItem.disabled).toBe(true);
    expect(worktreeItem.title).toBe("New worktree");
    expect(worktreeItem.selected).toBe(true);
    expect(worktreeItem.disabled).toBe(true);
  });
});
