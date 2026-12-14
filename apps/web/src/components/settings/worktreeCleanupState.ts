import type { EnvironmentId, ManagedWorktreeResult } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import type { useUiTranslation } from "../../hooks/useUiTranslation";
import { toastManager } from "../ui/toast";

type UiTranslate = ReturnType<typeof useUiTranslation>;
type CleanupKind = "managed" | "residual";

export interface WorktreeCleanupSnapshot {
  readonly active: boolean;
  readonly results: ReadonlyArray<ManagedWorktreeResult>;
}

const EMPTY_SNAPSHOT: WorktreeCleanupSnapshot = {
  active: false,
  results: [],
};

const snapshots = new Map<string, WorktreeCleanupSnapshot>();
const listeners = new Set<() => void>();

function keyOf(kind: CleanupKind, environmentId: EnvironmentId) {
  return `${kind}:${environmentId}`;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit() {
  for (const listener of listeners) listener();
}

function updateSnapshot(
  kind: CleanupKind,
  environmentId: EnvironmentId,
  updater: (current: WorktreeCleanupSnapshot) => WorktreeCleanupSnapshot,
) {
  const key = keyOf(kind, environmentId);
  const current = snapshots.get(key) ?? EMPTY_SNAPSHOT;
  const next = updater(current);
  if (next.active === current.active && next.results === current.results) return;
  if (!next.active && next.results.length === 0) {
    snapshots.delete(key);
  } else {
    snapshots.set(key, next);
  }
  emit();
}

export function setWorktreeCleanupActive(
  kind: CleanupKind,
  environmentId: EnvironmentId,
  active: boolean,
) {
  updateSnapshot(kind, environmentId, (current) => ({ ...current, active }));
}

export function setWorktreeCleanupResults(
  kind: CleanupKind,
  environmentId: EnvironmentId,
  results: ReadonlyArray<ManagedWorktreeResult>,
) {
  updateSnapshot(kind, environmentId, (current) => ({ ...current, results }));
}

export function filterWorktreeCleanupResults(
  kind: CleanupKind,
  environmentId: EnvironmentId,
  predicate: (entry: ManagedWorktreeResult) => boolean,
) {
  updateSnapshot(kind, environmentId, (current) => ({
    ...current,
    results: current.results.filter(predicate),
  }));
}

export function useWorktreeCleanupState(kind: CleanupKind, environmentId: EnvironmentId) {
  const key = keyOf(kind, environmentId);
  return useSyncExternalStore(
    subscribe,
    () => snapshots.get(key) ?? EMPTY_SNAPSHOT,
    () => EMPTY_SNAPSHOT,
  );
}

export function notifyWorktreeCleanupBackgrounded(t: UiTranslate) {
  toastManager.add({
    type: "info",
    title: t("Cleaning worktrees in the background"),
  });
}

export function notifyWorktreeCleanupFinished(
  results: ReadonlyArray<ManagedWorktreeResult>,
  t: UiTranslate,
) {
  const removedCount = results.filter((entry) => entry.outcome === "removed").length;
  const skippedCount = results.filter((entry) => entry.outcome === "skipped").length;
  const failedCount = results.filter((entry) => entry.outcome === "failed").length;
  const incompleteCount = skippedCount + failedCount;
  toastManager.add({
    type: incompleteCount > 0 ? "warning" : "success",
    title: t("Worktree cleanup finished"),
    description:
      incompleteCount > 0
        ? t("Shown results: {removed} removed, {kept} retained, {failed} failed", {
            removed: removedCount,
            kept: skippedCount,
            failed: failedCount,
          })
        : t("{count} items removed", { count: removedCount }),
  });
}
