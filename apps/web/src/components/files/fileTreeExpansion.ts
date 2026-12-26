import type { FileTree } from "@pierre/trees";
import type { ProjectEntry } from "@t3tools/contracts/project";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "~/hooks/useLocalStorage";

export interface FileTreeExpansionModel {
  getItem(path: string): unknown;
}

type DirectoryHandle = {
  isDirectory(): boolean;
  isExpanded(): boolean;
  expand(): void;
  collapse(): void;
};

function asDirectoryHandle(item: unknown): DirectoryHandle | null {
  if (
    typeof item !== "object" ||
    item === null ||
    !("isDirectory" in item) ||
    typeof item.isDirectory !== "function" ||
    !item.isDirectory() ||
    !("isExpanded" in item) ||
    typeof item.isExpanded !== "function" ||
    !("expand" in item) ||
    typeof item.expand !== "function" ||
    !("collapse" in item) ||
    typeof item.collapse !== "function"
  ) {
    return null;
  }
  return item as DirectoryHandle;
}

/**
 * Calls `listener` once per task, however many events the model emitted in it. Expanding every
 * folder emits one event per folder, and a listener that rescans the folders is quadratic otherwise.
 */
export function subscribeOncePerTask(
  model: { subscribe(listener: () => void): () => void },
  listener: () => void,
): () => void {
  let queued = false;
  let subscribed = true;
  const unsubscribe = model.subscribe(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (subscribed) listener();
    });
  });
  return () => {
    subscribed = false;
    unsubscribe();
  };
}

export function areAllDirectoriesExpanded(
  model: FileTreeExpansionModel,
  directoryPaths: readonly string[],
): boolean {
  return (
    directoryPaths.length > 0 &&
    directoryPaths.every((path) => {
      const item = asDirectoryHandle(model.getItem(path));
      return item !== null && item.isExpanded();
    })
  );
}

/**
 * Runs expands and collapses as one change. Pierre otherwise rebuilds its visible rows and notifies
 * its listeners after each of them.
 */
export function batchDirectoryChanges(model: Pick<FileTree, "batch">, change: () => void): void {
  // Pierre's store also takes a callback here; its published types only list operation arrays.
  (model as unknown as { batch(run: () => void): void }).batch(change);
}

export function setAllDirectoriesExpanded(
  model: FileTreeExpansionModel & Pick<FileTree, "batch">,
  directoryPaths: readonly string[],
  expanded: boolean,
): void {
  const changing = directoryPaths
    .map((path) => asDirectoryHandle(model.getItem(path)))
    .filter((item) => item !== null)
    .filter((item) => item.isExpanded() !== expanded);
  if (changing.length === 0) return;
  batchDirectoryChanges(model, () => {
    for (const item of changing) {
      if (expanded) item.expand();
      else item.collapse();
    }
  });
}

/** Maps each listed parent path to its only child, or to null when it holds several entries. */
export function onlyChildren(
  entries: readonly ProjectEntry[],
): ReadonlyMap<string, ProjectEntry | null> {
  const result = new Map<string, ProjectEntry | null>();
  for (const entry of entries) {
    const parent = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/")));
    result.set(parent, result.has(parent) ? null : entry);
  }
  return result;
}

/** Calls made while `run` is running rerun it once it returns, instead of nesting. */
export function coalesceReentrantCalls(run: () => void): () => void {
  let running = false;
  let calledAgain = false;
  return () => {
    if (running) {
      calledAgain = true;
      return;
    }
    running = true;
    try {
      do {
        calledAgain = false;
        run();
      } while (calledAgain);
    } finally {
      running = false;
    }
  };
}

const EXPANDED_DIRECTORIES_STORAGE_KEY = "t3code.fileTreeExpandedDirectories";
// Roots are kept most recent first and capped so worktrees that come and go do not grow storage.
const MAX_STORED_ROOTS = 20;
// Every restored folder is listed when the panel mounts, so a root keeps the folders nearest it.
const MAX_STORED_PATHS_PER_ROOT = 100;
const StoredExpandedDirectories = Schema.Array(
  Schema.Struct({ root: Schema.String, paths: Schema.Array(Schema.String) }),
);

function readStoredExpandedDirectories() {
  try {
    return getLocalStorageItem(EXPANDED_DIRECTORIES_STORAGE_KEY, StoredExpandedDirectories) ?? [];
  } catch (error) {
    console.error(error);
    return [];
  }
}

function nearestToRoot(paths: readonly string[]): readonly string[] {
  if (paths.length <= MAX_STORED_PATHS_PER_ROOT) return paths;
  return paths
    .map((path) => ({ path, depth: path.split("/").length }))
    .sort((left, right) => left.depth - right.depth)
    .slice(0, MAX_STORED_PATHS_PER_ROOT)
    .map(({ path }) => path);
}

export function readExpandedDirectories(root: string): readonly string[] {
  return nearestToRoot(
    readStoredExpandedDirectories().find((entry) => entry.root === root)?.paths ?? [],
  );
}

export function writeExpandedDirectories(root: string, paths: readonly string[]): void {
  const others = readStoredExpandedDirectories().filter((entry) => entry.root !== root);
  const next = paths.length > 0 ? [{ root, paths: nearestToRoot(paths) }, ...others] : others;
  try {
    setLocalStorageItem(
      EXPANDED_DIRECTORIES_STORAGE_KEY,
      next.slice(0, MAX_STORED_ROOTS),
      StoredExpandedDirectories,
    );
  } catch (error) {
    console.error(error);
  }
}
