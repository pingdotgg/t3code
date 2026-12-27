// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsListWorktreesInput, VcsListWorktreesResult } from "@t3tools/contracts/git";
import type {
  HostStorageAnalyzeInput,
  HostStorageAnalysis,
} from "@t3tools/contracts/resourceTelemetry";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";
import {
  threadFollowsConnection,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "./state/models.ts";
import { worktreeRepositories } from "./worktreeManagement.ts";
import {
  STORAGE_RING_ORDER,
  storageTones,
  storageTone,
  type StorageWorktree,
} from "./storageGraph.logic.ts";

type StorageCommand<I, O> = AtomCommand<{ environmentId: EnvironmentId; input: I }, O, unknown>;
interface ScanState {
  readonly loading: boolean;
  readonly incomplete: boolean;
  readonly worktrees: readonly StorageWorktree[] | null;
}

function pathKey(path: string) {
  return /^[a-z]:[\\/]/i.test(path) ? path.replaceAll("\\", "/").toLowerCase() : path;
}

function contains(root: string, path: string) {
  const key = pathKey(root);
  const child = pathKey(path);
  return child !== key && child.startsWith(key.endsWith("/") ? key : key + "/");
}

// The host serializes disk scans. Queue only one at a time so cancellation also stops queued work.
export function createWorktreeScan(
  registry: AtomRegistry.AtomRegistry,
  list: StorageCommand<VcsListWorktreesInput, VcsListWorktreesResult>,
  analyze: StorageCommand<HostStorageAnalyzeInput, HostStorageAnalysis>,
) {
  let state: ScanState = { loading: false, incomplete: false, worktrees: null };
  let active: AbortController | null = null;
  const listeners = new Set<() => void>();
  const update = (next: ScanState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const cancel = () => {
    active?.abort();
    active = null;
    if (state.loading) update({ ...state, loading: false });
  };
  const start = async (
    environmentId: EnvironmentId,
    projects: readonly EnvironmentProject[],
    disks: readonly { mount: string }[],
    selectedMount?: string,
  ) => {
    cancel();
    active = new AbortController();
    const signal = active.signal;
    const options = { signal, reportFailure: false };
    update({ loading: true, incomplete: false, worktrees: null });
    let incomplete = false;
    const roots = disks.map((d) => d.mount).sort((a, b) => b.length - a.length);
    const seen = new Set<string>();
    const items: StorageWorktree[] = [];
    for (const repo of worktreeRepositories(
      projects.filter((project) => project.environmentId === environmentId),
    )) {
      const input = { projectId: repo.project.id, cwd: repo.cwd };
      const result = await runAtomCommand(registry, list, { environmentId, input }, options);
      if (signal.aborted) return;
      if (result._tag === "Failure") {
        incomplete = true;
        continue;
      }
      const { baseBranch, worktrees } = result.value;
      for (const entry of worktrees) {
        const path = entry.path;
        const key = pathKey(path);
        if (seen.has(key)) continue;
        seen.add(key);
        const mount = roots.find((root) => pathKey(root) === key || contains(root, path));
        if (selectedMount && mount !== selectedMount) continue;
        let bytes = null;
        if (mount && pathKey(mount) !== key && !entry.prunable) {
          const size = await runAtomCommand(
            registry,
            analyze,
            { environmentId, input: { mount, path } },
            options,
          );
          if (signal.aborted) return;
          if (size._tag === "Success") {
            bytes = size.value.totalBytes;
            incomplete ||= size.value.partial;
          }
        }
        if (bytes === null) incomplete = true;
        items.push({
          project: repo.name,
          workspaceRoot: repo.cwd,
          path,
          entry,
          bytes,
          input: baseBranch ? { ...input, baseBranch } : input,
        });
      }
    }
    update({ loading: false, incomplete, worktrees: exclusiveSizes(items) });
  };
  return {
    start,
    cancel,
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) cancel();
      };
    },
  };
}

// A nested checkout is already in its nearest measured parent's directory total.
export function exclusiveSizes(items: readonly StorageWorktree[]) {
  const deductions = new Map<string, number>();
  const measured = items
    .filter((item) => item.bytes !== null)
    .sort((a, b) => b.path.length - a.path.length);
  for (const item of measured) {
    const parent = measured.find((other) => contains(other.path, item.path));
    if (parent) deductions.set(parent.path, (deductions.get(parent.path) ?? 0) + item.bytes!);
  }
  return items.map((item) => ({
    ...item,
    bytes: item.bytes === null ? null : Math.max(0, item.bytes - (deductions.get(item.path) ?? 0)),
  }));
}

export function worktreeBreakdown(
  items: readonly StorageWorktree[],
  environmentId: EnvironmentId,
  threads: readonly EnvironmentThreadShell[],
) {
  const running = threads.filter(
    (t) => t.environmentId === environmentId && threadFollowsConnection(t),
  );
  const active = new Set(running.flatMap((t) => (t.worktreePath ? [pathKey(t.worktreePath)] : [])));
  const local = new Set(running.filter((t) => !t.worktreePath).map((t) => t.projectId));
  const runningPaths = new Set(
    items
      .filter(
        (item) =>
          active.has(pathKey(item.path)) ||
          (local.has(item.input.projectId) && pathKey(item.path) === pathKey(item.workspaceRoot)),
      )
      .map((item) => item.path),
  );
  const segments = STORAGE_RING_ORDER.map((tone) => {
    const group = items.filter((item) => storageTone(item, runningPaths) === tone);
    return {
      tone,
      ...storageTones[tone],
      count: group.length,
      measured: group.some((w) => w.bytes !== null),
      bytes: group.reduce((total, w) => total + (w.bytes ?? 0), 0),
    };
  }).filter((segment) => segment.count > 0);
  return { runningPaths, segments, total: segments.reduce((total, s) => total + s.bytes, 0) };
}
