// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VcsWorktreeEntry } from "@t3tools/contracts/git";
import { expect, it } from "vite-plus/test";
import { exclusiveSizes } from "./worktreeStorage.ts";
import { layoutStorageGraph, storageTone, type StorageWorktree } from "./storageGraph.logic.ts";
import { projectStep, worktreesInFocus } from "./storageFocus.logic.ts";
import { packStorageBubbles } from "./storagePack.logic.ts";

function tree(
  path: string,
  bytes: number,
  overrides: Partial<VcsWorktreeEntry> = {},
): StorageWorktree {
  const project = path.split("/")[1]!;
  return {
    project,
    workspaceRoot: "/" + project,
    path,
    bytes,
    input: { projectId: ProjectId.make(project), baseBranch: "main" },
    entry: {
      path,
      head: "abc",
      branch: "fix",
      merged: true,
      upstream: null,
      dirty: false,
      locked: false,
      prunable: false,
      main: false,
      threadCount: 0,
      blockedReason: null,
      ...overrides,
    },
  };
}
it("only offers cleanup for a verified clean, merged and unused checkout", () => {
  const tone = (overrides: Partial<VcsWorktreeEntry>) =>
    storageTone(tree("/app/fix", 1, overrides), new Set());
  expect(tone({})).toBe("safe");
  expect(tone({ dirty: true })).toBe("unsaved");
  for (const blocked of [
    { locked: true },
    { main: true },
    { merged: null },
    { merged: false },
    { dirty: null },
    { threadCount: 1 },
    { blockedReason: "project" as const },
    { head: null },
  ])
    expect(tone(blocked)).toBe("idle");
  expect(storageTone(tree("/app/fix", 1), new Set(["/app/fix"]))).toBe("running");
});
it("counts nested checkouts once and keeps neighbouring project prefixes distinct on zoom", () => {
  const worktrees = exclusiveSizes([
    tree("/app", 100),
    tree("/app/sub", 40),
    tree("/app/sub/fix", 10),
    tree("/app2", 25),
  ]);
  expect(worktrees.map((item) => item.bytes)).toEqual([60, 30, 10, 25]);
  const layout = layoutStorageGraph({
    width: 800,
    height: 540,
    worktrees,
    runningPaths: new Set(),
  });
  const hub = layout!.hubs.find((h) => h.id === "/app")!;
  expect(worktreesInFocus(worktrees, projectStep(hub).focus)).toEqual(worktrees.slice(0, 3));
});
it("packs crowded worktrees without overlap, loss or merging running and disposable entries", () => {
  const worktrees = Array.from({ length: 75 }, (_, i) =>
    tree(`/app/${i}`, i * 100, { dirty: i % 2 === 1 }),
  );
  const runningPaths = new Set(["/app/0", "/app/3"]);
  const result = packStorageBubbles({ width: 800, height: 540, worktrees, runningPaths })!;
  expect(result.bubbles.flatMap((b) => b.worktrees.map((w) => w.path)).sort()).toEqual(
    worktrees.map((w) => w.path).sort(),
  );
  for (const [index, bubble] of result.bubbles.entries()) {
    expect(bubble.worktrees.every((item) => storageTone(item, runningPaths) === bubble.tone)).toBe(
      true,
    );
    for (const other of [result.core, ...result.bubbles.slice(0, index)])
      expect(Math.hypot(bubble.x - other.x, bubble.y - other.y)).toBeGreaterThanOrEqual(
        bubble.radius + other.radius,
      );
  }
});
