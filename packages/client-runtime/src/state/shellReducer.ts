import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type {
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellPatch,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as DateTime from "effect/DateTime";
import { sameData } from "./sameData.ts";

export function sameThreadPullRequests(
  left: OrchestrationV2ThreadShell["pullRequests"],
  right: OrchestrationV2ThreadShell["pullRequests"],
): boolean {
  return left === right || sameData(left, right);
}

/**
 * Rows equal to the previous snapshot's keep their objects, so readers that compare by reference
 * skip them. With `keepPendingLinks`, links are compared apart from the rest of the row because a
 * deferred snapshot arrives without them; such a row keeps its links until they fill in.
 */
export function reuseUnchangedThreadShells(
  previous: OrchestrationV2ShellSnapshot | null,
  next: OrchestrationV2ShellSnapshot,
  options: { readonly keepPendingLinks: boolean } = { keepPendingLinks: true },
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous.threads.length === 0) return next;
  const previousById = new Map(previous.threads.map((thread) => [thread.id, thread] as const));
  let changed = false;
  const threads = next.threads.map((thread) => {
    const prior = previousById.get(thread.id);
    if (prior === undefined) return thread;
    const candidate =
      options.keepPendingLinks &&
      thread.pullRequests === undefined &&
      prior.pullRequests !== undefined
        ? { ...thread, pullRequests: prior.pullRequests }
        : thread;
    const retained = sameData(prior, candidate) ? prior : candidate;
    if (retained !== thread) changed = true;
    return retained;
  });
  if (!changed) return next;
  const sameRows =
    threads.length === previous.threads.length &&
    threads.every((thread, index) => thread === previous.threads[index]);
  return { ...next, threads: sameRows ? previous.threads : threads };
}

// Records an in-place single-element replacement on shell arrays so derived atoms can fast-path in O(1).
const shellArrayReplacements = new WeakMap<
  ReadonlyArray<unknown>,
  WeakMap<ReadonlyArray<unknown>, number>
>();

export function getShellArrayReplacementIndex<T>(
  previous: ReadonlyArray<T>,
  next: ReadonlyArray<T>,
): number | undefined {
  return shellArrayReplacements.get(previous)?.get(next);
}

function findIndexById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  id: unknown,
): number {
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.id === id) return i;
  }
  return -1;
}

function upsertById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  item: T,
): ReadonlyArray<T> {
  const index = findIndexById(items, item.id);
  if (index === -1) return [...items, item];
  return replaceShellArrayAt(items, index, item);
}

/** Copies `items` with `item` at `index` and records the replacement for derived atoms. */
export function replaceShellArrayAt<T>(
  items: ReadonlyArray<T>,
  index: number,
  item: T,
): ReadonlyArray<T> {
  const next = items.slice();
  next[index] = item;
  let transitions = shellArrayReplacements.get(items);
  if (transitions === undefined) {
    transitions = new WeakMap();
    shellArrayReplacements.set(items, transitions);
  }
  transitions.set(next, index);
  return next;
}

function removeById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  id: unknown,
): ReadonlyArray<T> {
  if (items.length === 0) return items;
  const index = findIndexById(items, id);
  if (index === -1) return items;
  if (items.length === 1) return [];
  const next = items.slice();
  next.splice(index, 1);
  return next;
}

function retainRepositoryIdentity(
  previous: OrchestrationProjectShell | undefined,
  next: OrchestrationProjectShell,
): OrchestrationProjectShell {
  if (
    next.repositoryIdentity == null &&
    previous?.repositoryIdentity != null &&
    previous.workspaceRoot === next.workspaceRoot
  ) {
    return { ...next, repositoryIdentity: previous.repositoryIdentity };
  }
  return next;
}

export interface MergeShellSnapshotOptions {
  /**
   * Metadata-only enrichment refresh: structure and sequence never change;
   * listed roots accept identity exactly (including null).
   * Omit this options object for authoritative HTTP/initial WebSocket snapshots.
   */
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}

export function mergeShellSnapshotProjects(
  previous: OrchestrationV2ShellSnapshot | null | undefined,
  next: OrchestrationV2ShellSnapshot,
  options?: MergeShellSnapshotOptions,
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous === undefined) {
    return next;
  }

  const isEnrichment = options !== undefined;
  const resolvedRootSet = isEnrichment ? new Set(options.resolvedRepositoryIdentityRoots) : null;

  if (isEnrichment) {
    const nextById = new Map(next.projects.map((project) => [project.id, project] as const));
    const projects = previous.projects.map((project) => {
      const candidate = nextById.get(project.id);
      if (candidate === undefined || candidate.workspaceRoot !== project.workspaceRoot) {
        return project;
      }
      if (resolvedRootSet?.has(project.workspaceRoot) === true) {
        // Refreshes re-resolve every root; an unchanged identity keeps the project's identity
        // so every subscriber (each pull request row, the sidebar) skips re-rendering.
        if (sameData(project.repositoryIdentity, candidate.repositoryIdentity)) {
          return project;
        }
        return { ...project, repositoryIdentity: candidate.repositoryIdentity };
      }
      if (project.repositoryIdentity == null && candidate.repositoryIdentity != null) {
        return { ...project, repositoryIdentity: candidate.repositoryIdentity };
      }
      return project;
    });
    return projects.every((project, index) => project === previous.projects[index])
      ? previous
      : { ...previous, projects };
  }

  const previousById = new Map(previous.projects.map((project) => [project.id, project] as const));
  // Project atoms and shell persistence compare by reference, so unchanged projects keep their objects.
  const projects = next.projects.map((project) => {
    const prior = previousById.get(project.id);
    const merged = retainRepositoryIdentity(prior, project);
    return prior !== undefined && sameData(prior, merged) ? prior : merged;
  });
  const unchanged =
    projects.length === previous.projects.length &&
    projects.every((project, index) => project === previous.projects[index]);
  return { ...next, projects: unchanged ? previous.projects : projects };
}

export function applyShellStreamThreadPatch(
  existing: OrchestrationV2ThreadShell,
  patch: OrchestrationV2ThreadShellPatch,
): OrchestrationV2ThreadShell {
  const existingRecord = existing as Readonly<Record<string, unknown>>;
  const patchRecord = patch as Readonly<Record<string, unknown>>;
  let next: Record<string, unknown> | undefined;
  for (const key in patchRecord) {
    if (!Object.hasOwn(patchRecord, key)) continue;
    const value = patchRecord[key];
    if (value === undefined) continue;
    if (sameData(existingRecord[key], value)) continue;
    next ??= { ...existing };
    next[key] = value;
  }
  return next === undefined ? existing : (next as OrchestrationV2ThreadShell);
}

function applyActiveThreadPatch(
  snapshot: OrchestrationV2ShellSnapshot,
  event: Extract<ShellStreamEvent, { readonly kind: "thread.patched" }>,
): OrchestrationV2ShellSnapshot | null {
  const existingIndex = findIndexById(snapshot.threads, event.threadId);
  if (existingIndex === -1) return null;
  const existing = snapshot.threads[existingIndex]!;
  const patched = applyShellStreamThreadPatch(existing, event.patch);
  if (patched === existing) {
    return { ...snapshot, snapshotSequence: event.sequence };
  }
  return {
    ...snapshot,
    threads: replaceShellArrayAt(snapshot.threads, existingIndex, patched),
    archivedThreads: removeById(snapshot.archivedThreads, event.threadId),
    snapshotSequence: event.sequence,
  };
}

export function applyShellStreamEvent(
  snapshot: OrchestrationV2ShellSnapshot,
  event: ShellStreamEvent,
): OrchestrationV2ShellSnapshot {
  if (event.sequence <= snapshot.snapshotSequence) return snapshot;

  switch (event.kind) {
    case "cursor":
      return { ...snapshot, snapshotSequence: event.sequence };
    case "project.updated": {
      // Enrichment is async. A project mutation can land with null
      // repositoryIdentity while an earlier snapshot already resolved it.
      // Keep the prior identity for the same workspace root so multi-env
      // grouping does not split until a full snapshot refresh arrives.
      const previousIndex = findIndexById(snapshot.projects, event.project.id);
      const previous = previousIndex === -1 ? undefined : snapshot.projects[previousIndex];
      const project = retainRepositoryIdentity(previous, event.project);
      if (previous !== undefined && sameData(previous, project)) {
        return { ...snapshot, snapshotSequence: event.sequence };
      }
      return {
        ...snapshot,
        projects:
          previousIndex === -1
            ? [...snapshot.projects, project]
            : replaceShellArrayAt(snapshot.projects, previousIndex, project),
        snapshotSequence: event.sequence,
      };
    }
    case "project.removed":
      return {
        ...snapshot,
        projects: removeById(snapshot.projects, event.projectId),
        snapshotSequence: event.sequence,
      };
    case "thread.updated": {
      const existingIndex =
        event.location === "active" ? findIndexById(snapshot.threads, event.thread.id) : -1;
      const existing = existingIndex === -1 ? undefined : snapshot.threads[existingIndex];
      if (existing !== undefined && sameData(existing, event.thread)) {
        return { ...snapshot, snapshotSequence: event.sequence };
      }
      return {
        ...snapshot,
        threads:
          event.location === "active"
            ? existingIndex === -1
              ? [...snapshot.threads, event.thread]
              : replaceShellArrayAt(snapshot.threads, existingIndex, event.thread)
            : removeById(snapshot.threads, event.thread.id),
        // The archive has its own bounded query/subscription. Older servers may
        // still send archive-located deltas here; remove them from the normal
        // shell instead of growing its persisted cache again.
        archivedThreads: removeById(snapshot.archivedThreads, event.thread.id),
        snapshotSequence: event.sequence,
      };
    }
    case "thread.patched": {
      if (event.location !== "active") {
        return {
          ...snapshot,
          threads: removeById(snapshot.threads, event.threadId),
          archivedThreads: removeById(snapshot.archivedThreads, event.threadId),
          snapshotSequence: event.sequence,
        };
      }
      return applyActiveThreadPatch(snapshot, event) ?? snapshot;
    }
    case "thread.removed":
      return {
        ...snapshot,
        threads: removeById(snapshot.threads, event.threadId),
        archivedThreads: removeById(snapshot.archivedThreads, event.threadId),
        snapshotSequence: event.sequence,
      };
    default:
      return snapshot;
  }
}

/** Index a collection lazily and materialize it only if a delta changes its rows. */
function batchRows<T extends { readonly id: unknown }>(rows: ReadonlyArray<T>) {
  let byId: Map<T["id"], T> | undefined;
  let changed = false;
  const index = () => {
    if (byId === undefined) {
      byId = new Map();
      for (const row of rows) byId.set(row.id, row);
    }
    return byId;
  };
  return {
    get: (id: T["id"]) => index().get(id),
    set: (row: T) => {
      index().set(row.id, row);
      changed = true;
    },
    remove: (id: T["id"]) => {
      if (index().delete(id)) changed = true;
    },
    finish: () => (changed ? Array.from(index().values()) : rows),
  };
}

export type ShellStreamEvent = Extract<
  OrchestrationV2ShellStreamItem,
  { readonly sequence: number }
>;

function hasSingleRowEvent(events: ReadonlyArray<ShellStreamEvent>) {
  const changesRow = (event: ShellStreamEvent) => event.kind !== "cursor";
  const first = events.findIndex(changesRow);
  return first !== -1 && first === events.findLastIndex(changesRow);
}

/** Apply ordered deltas and report if a patch arrived for a thread absent from the local snapshot. */
export function applyShellStreamEventsWithStatus(
  snapshot: OrchestrationV2ShellSnapshot,
  events: ReadonlyArray<ShellStreamEvent>,
): {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly missingPatchTarget: boolean;
} {
  if (events.length === 1 || hasSingleRowEvent(events)) {
    let current = snapshot;
    for (const event of events) {
      if (
        event.kind === "thread.patched" &&
        event.location === "active" &&
        event.sequence > current.snapshotSequence
      ) {
        const next = applyActiveThreadPatch(current, event);
        if (next === null) return { snapshot: current, missingPatchTarget: true };
        current = next;
      } else {
        current = applyShellStreamEvent(current, event);
      }
    }
    return { snapshot: current, missingPatchTarget: false };
  }
  const projects = batchRows(snapshot.projects);
  const threads = batchRows(snapshot.threads);
  const archivedThreads = batchRows(snapshot.archivedThreads);
  let sequence = snapshot.snapshotSequence;
  let missingPatchTarget = false;
  for (const event of events) {
    if (event.sequence <= sequence) continue;
    switch (event.kind) {
      case "cursor":
        break;
      case "project.updated":
        projects.set(retainRepositoryIdentity(projects.get(event.project.id), event.project));
        break;
      case "project.removed":
        projects.remove(event.projectId);
        break;
      case "thread.updated": {
        const id = event.thread.id;
        if (event.location === "active") {
          const previous = threads.get(id);
          if (previous !== undefined && sameData(previous, event.thread)) break;
          threads.set(event.thread);
        } else {
          threads.remove(id);
        }
        // Legacy archive deltas remove rows from the shell; the archive is queried separately.
        archivedThreads.remove(id);
        break;
      }
      case "thread.patched": {
        const id = event.threadId;
        if (event.location === "active") {
          const previous = threads.get(id);
          if (previous === undefined) {
            missingPatchTarget = true;
            break;
          }
          const patched = applyShellStreamThreadPatch(previous, event.patch);
          if (patched !== previous) threads.set(patched);
        } else {
          threads.remove(id);
        }
        archivedThreads.remove(id);
        break;
      }
      case "thread.removed":
        threads.remove(event.threadId);
        archivedThreads.remove(event.threadId);
        break;
      default:
        continue;
    }
    if (missingPatchTarget) break;
    sequence = event.sequence;
  }
  if (sequence === snapshot.snapshotSequence) {
    return { snapshot, missingPatchTarget };
  }
  return {
    snapshot: {
      ...snapshot,
      snapshotSequence: sequence,
      projects: projects.finish(),
      threads: threads.finish(),
      archivedThreads: archivedThreads.finish(),
    },
    missingPatchTarget,
  };
}

/** Apply ordered deltas with one index and at most one new array per collection. */
export function applyShellStreamEvents(
  snapshot: OrchestrationV2ShellSnapshot,
  events: ReadonlyArray<ShellStreamEvent>,
): OrchestrationV2ShellSnapshot {
  return applyShellStreamEventsWithStatus(snapshot, events).snapshot;
}

export type LocalShellThreadMutation =
  | { readonly kind: "archive"; readonly threadId: ThreadId; readonly at: DateTime.Utc }
  | { readonly kind: "unarchive"; readonly threadId: ThreadId; readonly at: DateTime.Utc }
  | { readonly kind: "delete"; readonly threadId: ThreadId };

export interface LocalShellThreadMutationApplication {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly removedThreadIds: ReadonlyArray<ThreadId>;
  readonly changed: boolean;
}

/** Applies a local archive, unarchive, or cascade delete directly to a cached shell snapshot. */
export function applyLocalShellThreadMutation(
  snapshot: OrchestrationV2ShellSnapshot,
  mutation: LocalShellThreadMutation,
): LocalShellThreadMutationApplication {
  switch (mutation.kind) {
    case "archive": {
      const target = snapshot.threads.find((thread) => thread.id === mutation.threadId);
      if (target === undefined) {
        return { snapshot, removedThreadIds: [], changed: false };
      }
      const archived: OrchestrationV2ThreadShell = {
        ...target,
        archivedAt: mutation.at,
        updatedAt: mutation.at,
        pinnedAt: null,
        pinOrderKey: null,
        snoozedAt: null,
        snoozedUntil: null,
        activeOrderKey: null,
        activeOrderAt: null,
        pendingRuntimeRequest: null,
      };
      return {
        snapshot: {
          ...snapshot,
          threads: snapshot.threads.filter((thread) => thread.id !== mutation.threadId),
          archivedThreads: upsertById(snapshot.archivedThreads, archived),
        },
        removedThreadIds: [mutation.threadId],
        changed: true,
      };
    }
    case "unarchive": {
      const target = snapshot.archivedThreads.find((thread) => thread.id === mutation.threadId);
      if (target === undefined) {
        return { snapshot, removedThreadIds: [], changed: false };
      }
      const restored: OrchestrationV2ThreadShell = {
        ...target,
        archivedAt: null,
        updatedAt: mutation.at,
      };
      return {
        snapshot: {
          ...snapshot,
          threads: upsertById(snapshot.threads, restored),
          archivedThreads: snapshot.archivedThreads.filter(
            (thread) => thread.id !== mutation.threadId,
          ),
        },
        removedThreadIds: [],
        changed: true,
      };
    }
    case "delete": {
      const removed = new Set<ThreadId>([mutation.threadId]);
      const allThreads = [...snapshot.threads, ...snapshot.archivedThreads];
      let added = true;
      while (added) {
        added = false;
        for (const thread of allThreads) {
          if (removed.has(thread.id)) continue;
          const parentId = thread.lineage.parentThreadId;
          if (
            parentId !== null &&
            removed.has(parentId) &&
            (thread.lineage.sideChat === true || thread.lineage.relationshipToParent === "subagent")
          ) {
            removed.add(thread.id);
            added = true;
          }
        }
      }
      const threads = snapshot.threads.filter((thread) => !removed.has(thread.id));
      const archivedThreads = snapshot.archivedThreads.filter((thread) => !removed.has(thread.id));
      const changed =
        threads.length !== snapshot.threads.length ||
        archivedThreads.length !== snapshot.archivedThreads.length;
      return {
        snapshot: changed ? { ...snapshot, threads, archivedThreads } : snapshot,
        removedThreadIds: [...removed],
        changed,
      };
    }
  }
}
