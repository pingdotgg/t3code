import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { scopedProjectKey } from "../../lib/scopedEntities";
import {
  clearBootSnapshot,
  readBootSnapshotSync,
  type BootSnapshotHomeFirstScreen,
  type BootSnapshotHomeRowPreview,
} from "../../persistence/boot-snapshot";
import type { ThreadListV2ListItem } from "../threads/threadListV2";

const MAX_CAPTURED_SHELLS = 20;

export interface HomeBootFirstScreenShelfCounts {
  readonly working: number;
  readonly snoozed: number;
  readonly settled: number;
}

export interface HydratedHomeBootFirstScreen {
  readonly filterKey: string;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly shelfCounts: HomeBootFirstScreenShelfCounts;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
}

/** Canonical filter key matching the active environment and project filter on Home. */
export function homeFirstScreenFilterKey(
  environmentId: string | null,
  projectKey: string | null,
): string {
  return `${environmentId ?? "all"}:${projectKey ?? "all"}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function compactThreadSource(thread: EnvironmentThreadShell): Record<string, unknown> {
  const raw = isRecord(thread.source) ? thread.source : null;
  const rawSettledAt = raw?.settledAt;
  const settledAt = DateTime.isDateTime(rawSettledAt)
    ? DateTime.formatIso(rawSettledAt)
    : typeof rawSettledAt === "string"
      ? rawSettledAt
      : null;
  return {
    id: typeof raw?.id === "string" ? raw.id : thread.id,
    projectId: typeof raw?.projectId === "string" ? raw.projectId : thread.projectId,
    lineage: isRecord(raw?.lineage) ? raw.lineage : { relationshipToParent: null },
    delegatedFrom: raw?.delegatedFrom ?? null,
    settledOverride: raw?.settledOverride ?? null,
    settledAt,
  };
}

function hydrateThreadSource(
  raw: unknown,
  fallbackId: string,
  fallbackProjectId: string,
): EnvironmentThreadShell["source"] {
  const record = isRecord(raw) ? raw : null;
  const rawSettledAt = record?.settledAt;
  const settledAt = DateTime.isDateTime(rawSettledAt)
    ? rawSettledAt
    : typeof rawSettledAt === "string"
      ? Option.getOrNull(DateTime.make(rawSettledAt))
      : null;
  return {
    id: typeof record?.id === "string" ? record.id : fallbackId,
    projectId: typeof record?.projectId === "string" ? record.projectId : fallbackProjectId,
    lineage: isRecord(record?.lineage) ? record.lineage : { relationshipToParent: null },
    delegatedFrom: record?.delegatedFrom ?? null,
    settledOverride: record?.settledOverride ?? null,
    settledAt,
  } as unknown as EnvironmentThreadShell["source"];
}

function compactThreadShell(thread: EnvironmentThreadShell): EnvironmentThreadShell {
  // Strip live connectionPhase (avoid stale "offline" on Frame 1) and heavy source payload,
  // keeping only the scalar OlderSettledRow fields needed by settled-shelf predicates.
  const { connectionPhase: _connectionPhase, source: _source, ...rest } = thread;
  return {
    ...rest,
    source: compactThreadSource(thread) as unknown as EnvironmentThreadShell["source"],
  };
}

function compactProject(project: EnvironmentProject): EnvironmentProject {
  return {
    ...project,
    scripts: [],
  };
}

function parseThreadShell(value: unknown): EnvironmentThreadShell | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.environmentId !== "string" ||
    typeof value.id !== "string" ||
    typeof value.projectId !== "string" ||
    typeof value.title !== "string" ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string" ||
    !isRecord(value.modelSelection)
  ) {
    return null;
  }
  return {
    ...(value as unknown as EnvironmentThreadShell),
    connectionPhase: undefined,
    pendingBackgroundTasks: Array.isArray(value.pendingBackgroundTasks)
      ? (value.pendingBackgroundTasks as EnvironmentThreadShell["pendingBackgroundTasks"])
      : [],
    providerInstanceHistory: Array.isArray(value.providerInstanceHistory)
      ? (value.providerInstanceHistory as EnvironmentThreadShell["providerInstanceHistory"])
      : [],
    pullRequests: Array.isArray(value.pullRequests)
      ? (value.pullRequests as EnvironmentThreadShell["pullRequests"])
      : [],
    source: hydrateThreadSource(value.source, value.id, value.projectId),
  };
}

function parseProject(value: unknown): EnvironmentProject | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.environmentId !== "string" ||
    typeof value.id !== "string" ||
    typeof value.title !== "string" ||
    typeof value.workspaceRoot !== "string"
  ) {
    return null;
  }
  return {
    ...(value as unknown as EnvironmentProject),
    scripts: Array.isArray(value.scripts) ? (value.scripts as EnvironmentProject["scripts"]) : [],
  };
}

function readShelfCount(
  counts: Readonly<Record<string, number>> | undefined,
  key: "working" | "snoozed" | "settled",
): number {
  const value = counts?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

/**
 * Captures the compact top-20 visible Home thread shells, referenced projects, and shelf counts
 * for persistence into `bootSnapshot.homeFirstScreen`.
 */
export function captureHomeFirstScreenSnapshot(input: {
  readonly filterKey: string;
  readonly items: ReadonlyArray<ThreadListV2ListItem>;
  readonly layout: {
    readonly workingCount: number;
    readonly snoozedCount: number;
    readonly settledCount: number;
  };
  readonly projectByKey: ReadonlyMap<string, EnvironmentProject>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
}): BootSnapshotHomeFirstScreen {
  const shells: EnvironmentThreadShell[] = [];
  const rows: BootSnapshotHomeRowPreview[] = [];
  const projects: EnvironmentProject[] = [];
  const seenProjectKeys = new Set<string>();
  const capturedEnvironmentIds = new Set<EnvironmentId>();

  for (const item of input.items) {
    if (item.type !== "v2-thread") continue;
    if (shells.length >= MAX_CAPTURED_SHELLS) break;
    const thread = item.item.thread;
    shells.push(compactThreadShell(thread));
    capturedEnvironmentIds.add(thread.environmentId);

    const projectKey = scopedProjectKey(thread.environmentId, thread.projectId);
    const project = input.projectByKey.get(projectKey);
    if (project && !seenProjectKeys.has(projectKey)) {
      seenProjectKeys.add(projectKey);
      projects.push(compactProject(project));
    }

    rows.push({
      environmentId: thread.environmentId,
      threadId: thread.id,
      projectId: thread.projectId,
      ...(project ? { projectLabel: project.title } : {}),
      title: thread.title,
      updatedAt: thread.updatedAt,
      ...(item.item.pinned ? { pinned: true } : {}),
      ...(thread.branch ? { branch: thread.branch } : {}),
    });
  }

  const settlementEnvironmentIds: string[] = [];
  for (const environmentId of capturedEnvironmentIds) {
    if (input.settlementEnvironmentIds.has(environmentId)) {
      settlementEnvironmentIds.push(environmentId);
    }
  }

  return {
    filterKey: input.filterKey,
    rows,
    shells,
    projects,
    settlementEnvironmentIds,
    shelfCounts: {
      working: input.layout.workingCount,
      snoozed: input.layout.snoozedCount,
      settled: input.layout.settledCount,
    },
  };
}

/** Stable lightweight signature used to skip redundant `updateBootSnapshot` writes. */
export function homeFirstScreenSignature(snapshot: BootSnapshotHomeFirstScreen): string {
  const counts = snapshot.shelfCounts;
  const shells = Array.isArray(snapshot.shells) ? snapshot.shells : [];
  const rowKeys = shells.map((raw) => {
    if (!isRecord(raw)) return "";
    const runtime = isRecord(raw.runtime) ? raw.runtime : null;
    const latestRun = isRecord(raw.latestRun) ? raw.latestRun : null;
    return [
      raw.environmentId,
      raw.id,
      raw.title,
      raw.updatedAt,
      raw.pinnedAt ?? "",
      raw.settledAt ?? "",
      raw.snoozedUntil ?? "",
      raw.branch ?? "",
      runtime?.status ?? "",
      latestRun?.status ?? "",
    ].join(":");
  });
  const projects = Array.isArray(snapshot.projects) ? snapshot.projects : [];
  const projectKeys = projects.map((raw) =>
    isRecord(raw) ? [raw.environmentId, raw.id, raw.title, raw.updatedAt].join(":") : "",
  );
  return [
    snapshot.filterKey ?? "all:all",
    counts?.working ?? 0,
    counts?.snoozed ?? 0,
    counts?.settled ?? 0,
    (snapshot.settlementEnvironmentIds ?? []).join(","),
    rowKeys.join("|"),
    projectKeys.join("|"),
  ].join("#");
}

let lastSnapshotRef: BootSnapshotHomeFirstScreen | undefined;
let lastFilterKey: string | null = null;
let lastHydrated: HydratedHomeBootFirstScreen | null = null;

/**
 * Synchronously hydrates the persisted top-20 Home rows from `bootSnapshot.homeFirstScreen`
 * when the saved `filterKey` matches and at least one valid thread shell is present.
 */
export function readHomeBootFirstScreenSync(filterKey: string): HydratedHomeBootFirstScreen | null {
  const snapshot = readBootSnapshotSync()?.homeFirstScreen;
  if (!snapshot) return null;
  if (snapshot === lastSnapshotRef && filterKey === lastFilterKey) {
    return lastHydrated;
  }

  let result: HydratedHomeBootFirstScreen | null = null;
  try {
    const snapshotFilterKey = snapshot.filterKey ?? "all:all";
    if (
      snapshotFilterKey === filterKey &&
      Array.isArray(snapshot.shells) &&
      snapshot.shells.length > 0
    ) {
      const threads: EnvironmentThreadShell[] = [];
      for (const raw of snapshot.shells) {
        const parsed = parseThreadShell(raw);
        if (parsed) threads.push(parsed);
      }
      if (threads.length > 0) {
        const projects: EnvironmentProject[] = [];
        if (Array.isArray(snapshot.projects)) {
          for (const raw of snapshot.projects) {
            const parsed = parseProject(raw);
            if (parsed) projects.push(parsed);
          }
        }
        const settlementEnvironmentIds = new Set<EnvironmentId>();
        if (Array.isArray(snapshot.settlementEnvironmentIds)) {
          for (const id of snapshot.settlementEnvironmentIds) {
            if (typeof id === "string" && id.length > 0) {
              settlementEnvironmentIds.add(id as EnvironmentId);
            }
          }
        }
        result = {
          filterKey: snapshotFilterKey,
          threads,
          projects,
          shelfCounts: {
            working: readShelfCount(snapshot.shelfCounts, "working"),
            snoozed: readShelfCount(snapshot.shelfCounts, "snoozed"),
            settled: readShelfCount(snapshot.shelfCounts, "settled"),
          },
          settlementEnvironmentIds,
        };
      }
    }
  } catch {
    // Discard a malformed snapshot so Frame 1 cannot crash-loop across launches.
    clearBootSnapshot();
    lastSnapshotRef = undefined;
    lastFilterKey = null;
    lastHydrated = null;
    return null;
  }

  lastSnapshotRef = snapshot;
  lastFilterKey = filterKey;
  lastHydrated = result;
  return result;
}

/**
 * Overlays persisted shelf totals onto Frame-1 boot-snapshot list items so collapsed shelves
 * (whose threads were not in the top-20 visible rows) still render with identical keys and counts.
 */
export function applyBootFirstScreenShelfCounts(
  items: ReadonlyArray<ThreadListV2ListItem>,
  shelfCounts: HomeBootFirstScreenShelfCounts,
  shelfPrefs: {
    readonly workingShelfEnabled: boolean;
    readonly workingShelfExpanded: boolean;
    readonly snoozedShelfExpanded: boolean;
    readonly settledShelfExpanded: boolean;
  },
): ReadonlyArray<ThreadListV2ListItem> {
  let hasWorking = false;
  let hasSnoozed = false;
  let hasSettled = false;
  let changed = false;

  const updated = items.map((item) => {
    if (item.type === "v2-working-shelf") {
      hasWorking = true;
      const count = Math.max(item.count, shelfCounts.working);
      if (count !== item.count) {
        changed = true;
        return { ...item, count };
      }
      return item;
    }
    if (item.type === "v2-snoozed-shelf") {
      hasSnoozed = true;
      const count = Math.max(item.count, shelfCounts.snoozed);
      if (count !== item.count) {
        changed = true;
        return { ...item, count };
      }
      return item;
    }
    if (item.type === "v2-settled-shelf") {
      hasSettled = true;
      const count = Math.max(item.count, shelfCounts.settled);
      if (count !== item.count) {
        changed = true;
        return { ...item, count };
      }
      return item;
    }
    return item;
  });

  const result = [...updated];
  let inserted = false;
  if (!hasWorking && shelfPrefs.workingShelfEnabled && shelfCounts.working > 0) {
    const workingHeader: ThreadListV2ListItem = {
      type: "v2-working-shelf",
      key: "v2-working-shelf",
      count: shelfCounts.working,
      expanded: shelfPrefs.workingShelfExpanded,
      disabled: false,
    };
    const insertAt = result.findIndex(
      (item) => item.type === "v2-snoozed-shelf" || item.type === "v2-settled-shelf",
    );
    if (insertAt < 0) result.push(workingHeader);
    else result.splice(insertAt, 0, workingHeader);
    inserted = true;
  }
  if (!hasSnoozed && shelfCounts.snoozed > 0) {
    const snoozedHeader: ThreadListV2ListItem = {
      type: "v2-snoozed-shelf",
      key: "v2-snoozed-shelf",
      count: shelfCounts.snoozed,
      expanded: shelfPrefs.snoozedShelfExpanded,
      disabled: false,
    };
    const insertAt = result.findIndex((item) => item.type === "v2-settled-shelf");
    if (insertAt < 0) result.push(snoozedHeader);
    else result.splice(insertAt, 0, snoozedHeader);
    inserted = true;
  }
  if (!hasSettled && shelfCounts.settled > 0) {
    result.push({
      type: "v2-settled-shelf",
      key: "v2-settled-shelf",
      count: shelfCounts.settled,
      expanded: shelfPrefs.settledShelfExpanded,
      disabled: false,
    });
    inserted = true;
  }

  if (!changed && !inserted) return items;
  if (!inserted) return updated;
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

/** Keeps only boot rows of environments the loaded catalog still lists; all rows while it loads. */
export function bootFirstScreenForEnvironments(
  screen: HydratedHomeBootFirstScreen | null,
  environmentIds: ReadonlySet<string>,
  catalogLoading: boolean,
): HydratedHomeBootFirstScreen | null {
  if (screen === null || catalogLoading) return screen;
  if (environmentIds.size === 0) return null;
  if (screen.threads.every((thread) => environmentIds.has(thread.environmentId))) return screen;
  const threads = screen.threads.filter((thread) => environmentIds.has(thread.environmentId));
  if (threads.length === 0) return null;
  return {
    ...screen,
    threads,
    projects: screen.projects.filter((project) => environmentIds.has(project.environmentId)),
  };
}

/** Merges persisted boot projects with partially hydrated live projects (live entries win). */
export function mergeBootFirstScreenProjects(
  bootProjects: ReadonlyArray<EnvironmentProject>,
  liveProjects: ReadonlyArray<EnvironmentProject>,
): ReadonlyArray<EnvironmentProject> {
  if (liveProjects.length === 0) return bootProjects;
  if (bootProjects.length === 0) return liveProjects;
  const merged = new Map<string, EnvironmentProject>();
  for (const project of bootProjects) {
    merged.set(scopedProjectKey(project.environmentId, project.id), project);
  }
  for (const project of liveProjects) {
    merged.set(scopedProjectKey(project.environmentId, project.id), project);
  }
  return [...merged.values()];
}

export function shouldSkipHomeBootSnapshotCapture(input: {
  readonly visible: boolean;
  readonly itemCount: number;
  readonly isLoadingConnections: boolean;
  readonly hasSyncingConnectedEnvironment: boolean;
  readonly hasConnections: boolean;
  readonly hasLoadedShellSnapshot: boolean;
  readonly existingBootFilterKey?: string | undefined;
  readonly existingBootRowCount: number;
  readonly activeFilterKey: string;
}): boolean {
  if (!input.visible) return true;
  // A disconnected environment that keeps retrying leaves its shell synchronizing for as long as
  // it is unreachable. Its cached rows are already listed, so only connected shells count here.
  const catalogIncomplete =
    input.isLoadingConnections ||
    input.hasSyncingConnectedEnvironment ||
    (input.hasConnections && !input.hasLoadedShellSnapshot);
  if (!catalogIncomplete) return false;
  if (input.itemCount === 0) return true;
  // Never replace an existing multi-environment boot snapshot with a partial list while another
  // environment is still loading its initial shell snapshot.
  return (
    input.existingBootRowCount > 0 &&
    (input.existingBootFilterKey === undefined ||
      input.existingBootFilterKey === input.activeFilterKey)
  );
}

export function resetHomeBootFirstScreenCacheForTests(): void {
  lastSnapshotRef = undefined;
  lastFilterKey = null;
  lastHydrated = null;
}
