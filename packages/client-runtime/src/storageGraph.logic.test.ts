// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsCleanupWorktreeInput, VcsWorktreeEntry } from "@t3tools/contracts/git";
import { expect, it } from "vite-plus/test";
import {
  exclusiveSizes,
  storageFootprint,
  storageOverview,
  mountFor,
  bulkCleanSafeWorktrees,
} from "./worktreeStorage.ts";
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
    mount: "/",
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
it("keeps the full project size when the host excluded its private .t3 checkout", () => {
  const checkout = tree("/app", 16_384, { main: true });
  const linked = tree("/app/.t3/worktrees/app/fix", 8_205);
  const items = exclusiveSizes([checkout, linked], new Set([linked.path]));
  expect(storageFootprint(items, new Set())).toMatchObject({
    projectCheckoutBytes: 16_384,
    worktreesBytes: 8_205,
  });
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

it("attributes projects and their linked worktrees to the longest matching mount across drives", () => {
  const disks = [{ mount: "/" }, { mount: "/mnt/ssd" }];
  const root = "/mnt/ssd/app";
  const checkout = tree(root, 100, { main: true });
  const linked = tree("/home/dev/.t3/worktrees/app/fix", 25);
  const active = tree("/mnt/ssd/app/wip", 15, { threadCount: 2 });
  const items = exclusiveSizes(
    [checkout, linked, active].map((item) => ({
      ...item,
      workspaceRoot: root,
      project: "App",
      input: checkout.input,
      mount: mountFor(item.path, disks),
    })),
  );
  const summary = storageFootprint(items, new Set());
  expect(summary.projects).toEqual([
    {
      id: checkout.input.projectId,
      name: "App",
      mounts: ["/mnt/ssd", "/"],
      projectCheckoutBytes: 85,
      worktreesBytes: 40,
      safeToCleanCount: 1,
      safeToCleanBytes: 25,
      totalWorktreeCount: 2,
      linkedThreadCount: 2,
    },
  ]);
  const filtered = storageOverview(
    { worktrees: items, appData: null, incomplete: false, loading: false, cleaning: null },
    EnvironmentId.make("host"),
    [],
    "/mnt/ssd",
  );
  expect(filtered.items?.map((item) => item.path)).toEqual([root, active.path]);
  expect(filtered.summary.safeToCleanBytes).toBe(25);
  expect(storageFootprint([{ ...linked, bytes: null }], new Set()).safeToCleanBytes).toBeNull();
  expect(mountFor("D:\\code\\web", [{ mount: "C:\\" }, { mount: "d:\\" }])).toBe("d:\\");
});

it("bulk cleanup never submits protected or running worktrees and continues after a failure", async () => {
  const items = [
    tree("/app", 1),
    tree("/app/primary", 1, { main: true }),
    tree("/app/dirty", 1, { dirty: true }),
    tree("/app/locked", 1, { locked: true }),
    tree("/app/open", 1, { threadCount: 1 }),
    tree("/app/running", 1),
    tree("/app/blocked", 1, { blockedReason: "active" }),
    tree("/app/unmerged", 1, { merged: false }),
    tree("/app/one", 1),
    tree("/app/two", 1),
  ];
  const submitted: VcsCleanupWorktreeInput[] = [];
  const progress: number[] = [];
  const failures = await bulkCleanSafeWorktrees(
    items,
    new Set(["/app/running"]),
    async (input) => {
      submitted.push(input);
      if (input.path === "/app/one") throw new Error("changed");
      return true;
    },
    (completed) => progress.push(completed),
    new AbortController().signal,
  );
  expect(submitted.map((input) => input.path)).toEqual(["/app/one", "/app/two"]);
  for (const input of submitted) {
    expect(input.allowUnmerged).toBeUndefined();
    expect(input.expectedHead).toBe("abc");
    expect(input.expectedBranch).toBe("fix");
  }
  expect(failures).toEqual(["/app/one"]);
  expect(progress).toEqual([0, 1, 2]);
});
