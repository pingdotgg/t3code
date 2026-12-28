// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  VcsCleanupWorktreeInput,
  VcsListWorktreesInput,
  VcsListWorktreesResult,
} from "@t3tools/contracts/git";
import {
  APP_STORAGE_PATH,
  type HostStorageAnalysis,
  type HostStorageReport,
} from "@t3tools/contracts/resourceTelemetry";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import { draftPacked } from "./storagePack.logic.ts";
import { executeAtomQuery, runAtomCommand } from "./state/runtime.ts";
import type { createServerEnvironmentAtoms } from "./state/server.ts";
import type { createVcsEnvironmentAtoms } from "./state/vcs.ts";
import {
  threadFollowsConnection,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "./state/models.ts";
import { worktreeCleanupInput, worktreeRepositories } from "./worktreeManagement.ts";
import {
  STORAGE_RING_ORDER,
  rankStorageWorktrees,
  storageTone,
  storageTones,
  type StorageWorktree,
} from "./storageGraph.logic.ts";

type Disks = readonly { mount: string; isT3Storage?: boolean }[];
type Size = Pick<StorageWorktree, "mount" | "bytes"> & { head: string | null; measuredAt: number };
type Sizes = ReadonlyMap<string, Size>;
const sizeLifetime = 5 * 60_000;
const recentSizes = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<Sizes>(new Map()).pipe(Atom.setIdleTTL(sizeLifetime)),
);
interface ScanState {
  readonly loading: boolean;
  readonly incomplete: boolean;
  readonly worktrees: readonly StorageWorktree[] | null;
  readonly appData: HostStorageAnalysis | null;
  readonly cleaning: number | null;
}

function pathKey(path: string) {
  return /^[a-z]:[\\/]/i.test(path) ? path.replaceAll("\\", "/").toLowerCase() : path;
}

function contains(root: string, path: string) {
  const key = pathKey(root);
  const child = pathKey(path);
  return child !== key && child.startsWith(key.endsWith("/") ? key : key + "/");
}

export function mountFor(path: string, disks: Disks) {
  const key = pathKey(path);
  let best: string | null = null;
  for (const { mount } of disks) {
    if ((!best || mount.length > best.length) && (pathKey(mount) === key || contains(mount, path)))
      best = mount;
  }
  return best;
}

function repositoryItems(
  input: VcsListWorktreesInput,
  data: VcsListWorktreesResult,
  project: string,
  sizes?: Sizes,
): StorageWorktree[] {
  const target = data.baseBranch ? { ...input, baseBranch: data.baseBranch } : input;
  return data.worktrees.map((entry) => {
    const cached = sizes?.get(pathKey(entry.path));
    return {
      project,
      workspaceRoot: data.cwd,
      input: target,
      entry,
      path: entry.path,
      mount: cached?.mount ?? null,
      bytes:
        cached &&
        cached.head === entry.head &&
        !entry.prunable &&
        performance.now() - cached.measuredAt < sizeLifetime
          ? cached.bytes
          : null,
    };
  });
}

export function repositoryStorage(
  input: VcsListWorktreesInput,
  data: VcsListWorktreesResult | null,
  sizes: Sizes | null,
  environmentId: EnvironmentId,
  threads: readonly EnvironmentThreadShell[],
) {
  const items = data ? repositoryItems(input, data, data.cwd, sizes ?? undefined) : [];
  const runningPaths = runningWorktreePaths(items, environmentId, threads);
  const total = items.reduce((sum, item) => sum + (item.bytes ?? 0), 0);
  return {
    total: items.some((item) => item.bytes !== null) ? total : null,
    partial: items.some((item) => item.bytes === null),
    sizes: new Map(items.map((item) => [item.path, item.bytes])),
    runningPaths,
    safe: safeCleanableWorktrees(items, runningPaths),
  };
}

// The host serializes disk scans. Queue only one at a time so cancellation also stops queued work.
export function createWorktreeScan(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  vcs: Pick<ReturnType<typeof createVcsEnvironmentAtoms>, "listWorktrees" | "cleanupWorktree">,
  server: Pick<ReturnType<typeof createServerEnvironmentAtoms>, "analyzeStorage" | "hostResources">,
) {
  const sizesAtom = recentSizes(environmentId);
  let state: ScanState = {
    loading: false,
    incomplete: false,
    worktrees: null,
    appData: null,
    cleaning: null,
  };
  let active: AbortController | null = null;
  const listeners = new Set<() => void>();
  const update = (next: Partial<ScanState>) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  const cancel = () => {
    active?.abort();
    active = null;
    if (state.loading) update({ loading: false });
  };
  const begin = () => {
    cancel();
    active = new AbortController();
    update({ loading: true, incomplete: false, worktrees: null, appData: null });
    return { signal: active.signal, reportFailure: false };
  };
  const measureItems = async (
    items: readonly StorageWorktree[],
    disks: Disks,
    signal: AbortSignal,
    incomplete: boolean,
    selectedMount?: string,
  ) => {
    const seen = new Set<string>();
    const measured: StorageWorktree[] = [];
    const privateCheckouts = new Set<string>();
    for (const item of items) {
      if (signal.aborted) return;
      const { path, entry } = item;
      const key = pathKey(path);
      if (seen.has(key)) continue;
      seen.add(key);
      const mount = mountFor(path, disks);
      if (selectedMount && mount !== selectedMount) continue;
      let bytes = null;
      if (mount && pathKey(mount) !== key && !entry.prunable) {
        const size = await runAtomCommand(
          registry,
          server.analyzeStorage,
          { environmentId, input: { mount, path } },
          { signal, reportFailure: false },
        );
        if (signal.aborted) return;
        if (size._tag === "Success" && !size.value.partial) {
          bytes = size.value.totalBytes;
          // Below a mount, only checkouts measured separately inside private storage have no parent.
          if (size.value.parent === null) privateCheckouts.add(path);
        }
      }
      if (bytes === null) incomplete = true;
      measured.push({ ...item, mount, bytes });
    }
    const worktrees = exclusiveSizes(measured, privateCheckouts);
    const measuredAt = performance.now();
    const sizes = new Map(
      [...registry.get(sizesAtom)].filter(
        ([, value]) => measuredAt - value.measuredAt < sizeLifetime,
      ),
    );
    for (const { path, entry, bytes, mount } of worktrees)
      sizes.set(pathKey(path), { head: entry.head, bytes, mount, measuredAt });
    registry.set(sizesAtom, sizes);
    update({ loading: false, incomplete, worktrees });
  };
  const start = async (
    projects: readonly EnvironmentProject[],
    disks: Disks,
    selectedMount?: string,
  ) => {
    const options = begin();
    const { signal } = options;
    const appDisks = disks.filter((d) => d.isT3Storage);
    for (const disk of selectedMount ? [] : appDisks.length ? appDisks : disks.slice(0, 1)) {
      const app = await runAtomCommand(
        registry,
        server.analyzeStorage,
        { environmentId, input: { mount: disk.mount, path: APP_STORAGE_PATH } },
        options,
      );
      if (signal.aborted) return;
      if (app._tag === "Success" && app.value.appData) {
        update({ appData: app.value });
        break;
      }
    }
    let incomplete = false;
    const items: StorageWorktree[] = [];
    for (const repo of worktreeRepositories(
      projects.filter((project) => project.environmentId === environmentId),
    )) {
      const input = { projectId: repo.project.id, cwd: repo.cwd };
      const result = await runAtomCommand(
        registry,
        vcs.listWorktrees,
        { environmentId, input },
        options,
      );
      if (signal.aborted) return;
      if (result._tag === "Failure" || !result.value.worktrees.length) {
        // A registered folder can be a project without being a Git repository.
        incomplete ||= result._tag === "Failure";
        items.push(
          ...repositoryItems(
            input,
            {
              cwd: repo.cwd,
              baseBranch: null,
              worktrees: [
                {
                  path: repo.cwd,
                  main: true,
                  head: null,
                  branch: null,
                  upstream: null,
                  dirty: null,
                  merged: null,
                  locked: false,
                  prunable: false,
                  threadCount: 0,
                  blockedReason: "project",
                },
              ],
            },
            repo.project.title,
          ),
        );
        continue;
      }
      items.push(...repositoryItems(input, result.value, repo.project.title));
    }
    await measureItems(items, disks, signal, incomplete, selectedMount);
  };
  const measure = async (input: VcsListWorktreesInput, data: VcsListWorktreesResult) => {
    const options = begin();
    const resources = await executeAtomQuery(
      registry,
      server.hostResources({ environmentId, input: { includeStorage: true } }),
      options,
    );
    if (options.signal.aborted) return;
    const disks = resources._tag === "Success" ? (resources.value.disks ?? []) : [];
    await measureItems(repositoryItems(input, data, data.cwd), disks, options.signal, false);
  };
  const clean = async ({ safe, runningPaths }: CleanupPlan) => {
    if (state.cleaning !== null || state.loading || !listeners.size) return null;
    const controller = new AbortController();
    active = controller;
    const failures = await bulkCleanSafeWorktrees(
      safe,
      runningPaths,
      async (input) => {
        if (!registry.get(vcs.cleanupWorktree.permissionAtom(environmentId))) return false;
        const result = await runAtomCommand(
          registry,
          vcs.cleanupWorktree,
          { environmentId, input },
          { reportFailure: false },
        );
        return result._tag === "Success";
      },
      (cleaning) => update({ cleaning }),
      controller.signal,
    );
    if (controller.signal.aborted) return null;
    update({ cleaning: null });
    return failures;
  };
  return {
    restore(report: HostStorageReport | null, running: boolean) {
      if (state.cleaning !== null) return;
      cancel();
      const items = report?.worktrees.map(({ project, mount, input, entry, bytes }) => ({
        project,
        mount,
        input,
        entry,
        bytes,
        path: entry.path,
        workspaceRoot: input.cwd ?? entry.path,
      }));
      const privateCheckouts = new Set(
        report?.worktrees.filter((item) => item.privateCheckout).map((item) => item.entry.path),
      );
      update({
        loading: running,
        appData: report?.appData ?? null,
        incomplete: report?.incomplete ?? false,
        worktrees: items ? exclusiveSizes(items, privateCheckouts) : null,
      });
    },
    start,
    measure,
    clean,
    sizesAtom,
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

export function safeCleanableWorktrees(
  items: readonly StorageWorktree[],
  runningPaths: ReadonlySet<string>,
) {
  return items.filter(
    (item) =>
      storageTone(item, runningPaths) === "safe" &&
      pathKey(item.path) !== pathKey(item.workspaceRoot) &&
      worktreeCleanupInput(item.input, item.entry) !== null,
  );
}

export async function bulkCleanSafeWorktrees(
  confirmed: readonly StorageWorktree[],
  runningPaths: ReadonlySet<string>,
  cleanup: (input: VcsCleanupWorktreeInput) => Promise<boolean>,
  onProgress: (completed: number) => void,
  signal: AbortSignal,
) {
  const failed: string[] = [];
  let completed = 0;
  onProgress(completed);
  for (const item of safeCleanableWorktrees(confirmed, runningPaths)) {
    if (signal.aborted) break;
    const input = worktreeCleanupInput(item.input, item.entry);
    if (!input || input.allowUnmerged) continue;
    try {
      if (!(await cleanup(input))) failed.push(item.path);
    } catch {
      failed.push(item.path);
    }
    if (!signal.aborted) onProgress(++completed);
  }
  return failed;
}

export function cleanupCopy(
  items: readonly StorageWorktree[],
  formatBytes: (bytes: number) => string,
) {
  const count = items.length;
  const size = formatBytes(items.reduce((sum, item) => sum + (item.bytes ?? 0), 0));
  const known = items.every((item) => item.bytes !== null);
  return {
    label: known
      ? msg`Clean safe worktrees (${{ count }} · ${{ size }})`
      : msg`Clean safe worktrees (${{ count }})`,
    message: known
      ? msg`Remove these merged worktrees and their ignored files to reclaim about ${{ size }}? Branches and chats will be kept.`
      : msg(
          "Remove these merged worktrees and their ignored files? Some sizes are unknown. Branches and chats will be kept.",
        ),
    paths: items.map((item) => item.path).join("\n"),
  };
}

export function repositorySizeLabel(
  storage: ReturnType<typeof repositoryStorage>,
  incomplete: boolean,
  formatBytes: (n: number) => string,
) {
  if (storage.total === null) return incomplete ? msg("Sizes unavailable") : msg("Worktree space");
  const size = formatBytes(storage.total);
  return storage.partial
    ? msg`Partial footprint · ${{ size }}`
    : msg`Total footprint · ${{ size }}`;
}

export function storageFootprint(
  items: readonly StorageWorktree[],
  runningPaths: ReadonlySet<string>,
) {
  const safe = safeCleanableWorktrees(items, runningPaths);
  const eligible = new Set(safe);
  const groups = new Map<string, StorageWorktree[]>();
  for (const item of items) {
    const key = item.input.projectId;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const totals = (group: readonly StorageWorktree[]) => {
    const checkouts = group.filter(
      (item) => item.entry.main || pathKey(item.path) === pathKey(item.workspaceRoot),
    );
    const checkoutSet = new Set(checkouts);
    const worktrees = group.filter((item) => !checkoutSet.has(item));
    const cleanable = group.filter((item) => eligible.has(item));
    const sum = (entries: readonly StorageWorktree[]) =>
      entries.some((item) => item.bytes === null)
        ? null
        : entries.reduce((total, item) => total + (item.bytes ?? 0), 0);
    return {
      projectCheckoutBytes: sum(checkouts),
      worktreesBytes: sum(worktrees),
      safeToCleanBytes: sum(cleanable),
      safeToCleanCount: cleanable.length,
      totalWorktreeCount: worktrees.length,
      linkedThreadCount: group.reduce((total, item) => total + item.entry.threadCount, 0),
    };
  };
  const projects = Array.from(groups, ([id, group]) => ({
    id,
    name: group[0]!.project,
    mounts: [...new Set(group.flatMap((item) => (item.mount ? [item.mount] : [])))],
    ...totals(group),
  })).sort(
    (a, b) =>
      (b.projectCheckoutBytes ?? 0) +
      (b.worktreesBytes ?? 0) -
      ((a.projectCheckoutBytes ?? 0) + (a.worktreesBytes ?? 0)),
  );
  return { ...totals(items), projects, safe, runningPaths };
}

// A nested checkout is already in its nearest measured parent's directory total.
export function exclusiveSizes(
  items: readonly StorageWorktree[],
  privateCheckouts: ReadonlySet<string> = new Set(),
) {
  const deductions = new Map<string, number>();
  const measured = items
    .filter((item) => item.bytes !== null)
    .sort((a, b) => b.path.length - a.path.length);
  for (const item of measured) {
    const parent = measured.find(
      (other) => other.mount === item.mount && contains(other.path, item.path),
    );
    if (parent && (!privateCheckouts.has(item.path) || privateCheckouts.has(parent.path)))
      deductions.set(parent.path, (deductions.get(parent.path) ?? 0) + item.bytes!);
  }
  return items.map((item) => ({
    ...item,
    bytes: item.bytes === null ? null : Math.max(0, item.bytes - (deductions.get(item.path) ?? 0)),
  }));
}

function runningWorktreePaths(
  items: readonly StorageWorktree[],
  environmentId: EnvironmentId,
  threads: readonly EnvironmentThreadShell[],
) {
  const running = threads.filter(
    (t) => t.environmentId === environmentId && threadFollowsConnection(t),
  );
  const active = new Set(running.flatMap((t) => (t.worktreePath ? [pathKey(t.worktreePath)] : [])));
  const local = new Set(running.filter((t) => !t.worktreePath).map((t) => t.projectId));
  return new Set(
    items
      .filter(
        (item) =>
          active.has(pathKey(item.path)) ||
          (local.has(item.input.projectId) && pathKey(item.path) === pathKey(item.workspaceRoot)),
      )
      .map((item) => item.path),
  );
}

export function worktreeBreakdown(
  items: readonly StorageWorktree[],
  runningPaths: ReadonlySet<string>,
) {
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
  return { segments, total: segments.reduce((total, s) => total + s.bytes, 0) };
}

export type WorktreeScan = ReturnType<typeof createWorktreeScan>;
export interface CleanupPlan {
  readonly safe: readonly StorageWorktree[];
  readonly runningPaths: ReadonlySet<string>;
}

export function appDataDetails(
  app: HostStorageAnalysis | null,
  databaseBytes: number | undefined,
  formatBytes: (n: number) => string,
) {
  const data = app?.appData;
  if (!data)
    return databaseBytes !== undefined
      ? [msg`Database ${{ size: formatBytes(databaseBytes) }}`]
      : [];
  return [
    msg`Database ${{ size: formatBytes(data.database) }}`,
    msg`Attachments ${{ size: formatBytes(data.attachments) }}`,
    msg`Logs ${{ size: formatBytes(data.logs) }}`,
    msg`Caches ${{ size: formatBytes(data.caches) }}`,
    msg`Other ${{ size: formatBytes(data.other) }}`,
  ];
}

export function storageSize(bytes: number | null, formatBytes: (n: number) => string, m: M) {
  return bytes === null ? m(msg("Unknown")) : formatBytes(bytes);
}

export function projectStorageDetails(
  project: ReturnType<typeof storageFootprint>["projects"][number],
  formatBytes: (n: number) => string,
  m: M,
) {
  return {
    sizes: m(
      msg`Checkout ${{ size: storageSize(project.projectCheckoutBytes, formatBytes, m) }} · Worktrees (${{ count: project.totalWorktreeCount }}) ${{ bytes: storageSize(project.worktreesBytes, formatBytes, m) }}`,
    ),
    reclaimable:
      project.safeToCleanBytes === null
        ? m(msg("Reclaimable size unknown"))
        : m(msg`${{ size: formatBytes(project.safeToCleanBytes) }} reclaimable`),
  };
}

export function storageOverview(
  state: ScanState,
  environmentId: EnvironmentId,
  threads: readonly EnvironmentThreadShell[],
  mount?: string,
) {
  const { worktrees, appData } = state;
  const runningPaths = runningWorktreePaths(worktrees ?? [], environmentId, threads);
  const summary = storageFootprint(worktrees ?? [], runningPaths);
  const items = mount ? worktrees?.filter((item) => item.mount === mount) : worktrees;
  return {
    summary,
    items,
    runningPaths,
    partial: state.incomplete || !!appData?.partial || !!(worktrees && !appData),
    measured:
      appData && worktrees
        ? appData.totalBytes + worktrees.reduce((sum, item) => sum + (item.bytes ?? 0), 0)
        : null,
  };
}

export function compactStorageBubbles(
  items: readonly StorageWorktree[],
  runningPaths: ReadonlySet<string>,
  m: M,
  formatBytes: (bytes: number) => string,
) {
  const drafts = draftPacked({ runningPaths }, rankStorageWorktrees(items, runningPaths), 8);
  const max = Math.max(1, ...drafts.map((draft) => draft.bytes));
  return drafts.map(({ id, worktrees, tone, bytes }) => {
    const size = worktrees.every((item) => item.bytes !== null)
      ? formatBytes(bytes)
      : m(msg("Unknown"));
    const first = worktrees[0]!;
    const label =
      worktrees.length === 1
        ? (first.entry.branch ?? first.project)
        : m(msg`${{ count: worktrees.length }} worktrees`);
    return {
      id,
      size,
      color: storageTones[tone].color,
      diameter: Math.max(54, Math.round(90 * Math.sqrt(bytes / max))),
      title: [label, m(storageTones[tone].label), size].join(" · "),
      paths: worktrees.map((item) => item.path).join("\n"),
    };
  });
}
