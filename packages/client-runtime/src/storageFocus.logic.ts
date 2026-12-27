// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { StorageWorktree } from "./storageGraph.logic.ts";

import {
  layoutStorageGraph,
  type Point,
  type StorageGraphBubble,
  type StorageGraphHub,
  type StorageGraphInput,
  type StorageGraphLayout,
  type StorageTone,
} from "./storageGraph.logic.ts";
import { packStorageBubbles } from "./storagePack.logic.ts";

export type StorageFocus =
  | {
      readonly kind: "project";
      readonly id: string;
      readonly projects: ReadonlyArray<string>;
      readonly roots: ReadonlyArray<string>;
    }
  | {
      readonly kind: "group";
      readonly id: string;
      readonly tone: StorageTone;
      readonly paths: ReadonlySet<string>;
    };

export interface StorageZoomStep {
  readonly focus: StorageFocus;
  readonly origin: Point;
}

export const projectStep = (hub: StorageGraphHub): StorageZoomStep => ({
  focus: { kind: "project", id: hub.id, projects: hub.projects, roots: hub.roots },
  origin: { x: hub.x, y: hub.y },
});

export const groupStep = (bubble: StorageGraphBubble): StorageZoomStep => ({
  focus: {
    kind: "group",
    id: bubble.id,
    tone: bubble.tone,
    paths: new Set(bubble.worktrees.map((worktree) => worktree.path)),
  },
  origin: { x: bubble.x, y: bubble.y },
});

export function worktreesInFocus(
  worktrees: ReadonlyArray<StorageWorktree>,
  focus: StorageFocus | null,
): ReadonlyArray<StorageWorktree> {
  if (focus === null) return worktrees;
  switch (focus.kind) {
    case "project":
      return worktrees.filter((worktree) => focus.roots.includes(worktree.workspaceRoot));
    case "group":
      return worktrees.filter((worktree) => focus.paths.has(worktree.path));
  }
}

export function reachableSteps(
  steps: ReadonlyArray<StorageZoomStep>,
  worktrees: ReadonlyArray<StorageWorktree>,
): ReadonlyArray<StorageZoomStep> {
  const empty = steps.findIndex(({ focus }) => worktreesInFocus(worktrees, focus).length === 0);
  return empty === -1 ? steps : steps.slice(0, empty);
}

const STAR_LIMIT = 18;

export function layoutFocusedStorage(
  input: Omit<StorageGraphInput, "zoomed">,
  focus: StorageFocus,
): StorageGraphLayout | null {
  const zoomed = { ...input, zoomed: true };
  if (focus.kind === "project" && focus.roots.length > 1) return layoutStorageGraph(zoomed);
  if (input.worktrees.length <= STAR_LIMIT) {
    const star = layoutStorageGraph(zoomed);
    if (star?.bubbles.every((bubble) => bubble.worktrees.length === 1)) return star;
  }
  return packStorageBubbles(zoomed) ?? layoutStorageGraph(zoomed);
}
