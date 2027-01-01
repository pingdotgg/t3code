import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostStorageAnalysis,
  HostStorageAnalysisState,
  HostStorageProgress,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import { createArtifactCleaner } from "./buildArtifacts.ts";
import { createDevCacheCleaner, devCacheBytes } from "./hostDevCaches.ts";
import type { HostStorageSummary } from "./hostStorage.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./state/models.ts";
import { atomCommandFailureMessage, runAtomCommand } from "./state/runtime.ts";
import type { createServerEnvironmentAtoms } from "./state/server.ts";
import type { createVcsEnvironmentAtoms } from "./state/vcs.ts";
import { createWorktreeScan, storageOverview } from "./worktreeStorage.ts";

export const storageTabs = [
  { value: "explorer", label: msg("Disk Explorer") },
  { value: "clean", label: msg("Quick Clean") },
  { value: "footprint", label: msg("Footprint") },
] as const;
export type StorageTab = (typeof storageTabs)[number]["value"];

export function storageBreadcrumbs(mount: string, path: string) {
  const sep = mount.startsWith("/") ? "/" : "\\";
  let current = mount;
  const crumbs = [{ path: mount, name: mount }];
  for (const name of path.slice(mount.length).split(sep)) {
    if (!name) continue;
    current += (current.endsWith(sep) ? "" : sep) + name;
    crumbs.push({ path: current, name });
  }
  return crumbs;
}

export const storageExplorerLabels = {
  scanAll: msg("Scan all disks"),
  search: msg("Search this disk"),
  largest: msg("Largest files"),
  previous: msg("Previous"),
  next: msg("Next"),
  clear: msg("Clear search"),
};

export function storageProgressText({ mount, entries, bytes }: HostStorageProgress, m: M) {
  if (!entries) return mount;
  const count = entries.toLocaleString();
  return [
    mount,
    entries === 1 ? m(msg("1 item")) : m(msg`${{ count }} items`),
    formatBytes(bytes),
  ].join(" · ");
}

interface Explorer {
  progress: HostStorageProgress | null;
  search: string | undefined;
  offset: number;
  folder: HostStorageAnalysis | null;
  error: string | null;
  opening: boolean;
  running: boolean;
  durationMs: number | null;
  startedAt: number | null;
  completedAt: number | null;
  loading: boolean;
}

export function createStorageManager(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  mount: string,
  server: ReturnType<typeof createServerEnvironmentAtoms>,
  vcs: ReturnType<typeof createVcsEnvironmentAtoms>,
) {
  const artifacts = createArtifactCleaner(registry, environmentId, mount, server);
  const caches = createDevCacheCleaner(registry, environmentId, server);
  const footprint = createWorktreeScan(registry, environmentId, vcs, server);
  const listeners = new Set<() => void>();
  let stop: (() => void)[] = [];
  let pending: AbortController | null = null;
  let restoring = false;
  let lastStatus: HostStorageAnalysisState | null = null;
  let starting: Promise<number | null> | null = null;
  let explorer: Explorer = {
    progress: null,
    search: undefined,
    offset: 0,
    folder: null,
    error: null,
    opening: false,
    running: false,
    durationMs: null,
    startedAt: null,
    completedAt: null,
    loading: true,
  };
  const snapshot = () => {
    const trees = footprint.getSnapshot();
    const builds = artifacts.getSnapshot();
    const dev = caches.getSnapshot();
    return {
      ...explorer,
      running: explorer.running || !!starting,
      trees,
      builds,
      dev,
      scanning:
        !!starting ||
        explorer.running ||
        explorer.opening ||
        trees.loading ||
        builds.scanning ||
        dev.scanning,
      cleaning: trees.cleaning !== null || builds.cleaning || dev.cleaning,
    };
  };
  let state = snapshot();
  function update(patch: Partial<Explorer> = {}) {
    if (restoring) return;
    explorer = { ...explorer, ...patch };
    state = snapshot();
    for (const notify of listeners) notify();
  }
  function stopOpening() {
    pending?.abort();
    pending = null;
  }
  async function cancel() {
    stopOpening();
    update({ opening: false });
    const startedAt = explorer.running ? explorer.startedAt : starting ? await starting : null;
    if (startedAt === null) {
      if (footprint.getSnapshot().loading) footprint.cancel();
      artifacts.cancel();
      caches.cancel();
      return;
    }
    const result = await runAtomCommand(
      registry,
      server.cancelStorageAnalysis,
      {
        environmentId,
        input: { mount, startedAt },
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure") update({ error: atomCommandFailureMessage(result) });
  }
  async function clear(m: M) {
    const { completedAt } = explorer;
    if (
      completedAt === null ||
      state.scanning ||
      state.cleaning ||
      !registry.get(server.clearStorageAnalysis.permissionAtom(environmentId))
    )
      return;
    const result = await runAtomCommand(
      registry,
      server.clearStorageAnalysis,
      {
        environmentId,
        input: { mount, completedAt },
      },
      { reportFailure: false },
    );
    if (result._tag === "Failure") update({ error: atomCommandFailureMessage(result, m) });
  }
  async function open(path: string | undefined, m: M, search?: string, offset = 0) {
    if (!registry.get(server.analyzeStorage.permissionAtom(environmentId))) return;
    pending?.abort();
    const request = new AbortController();
    pending = request;
    update({ opening: true, error: null });
    const response = await runAtomCommand(
      registry,
      server.analyzeStorage,
      {
        environmentId,
        input: {
          mount,
          ...(path === undefined ? {} : { path }),
          ...(search === undefined ? {} : { search }),
          ...(offset === 0 ? {} : { offset }),
        },
      },
      { signal: request.signal, reportFailure: false },
    );
    if (request.signal.aborted) return;
    pending = null;
    update(
      response._tag === "Success"
        ? { folder: response.value, opening: false, search, offset }
        : { error: atomCommandFailureMessage(response, m), opening: false },
    );
  }
  async function analyze(
    _projects: readonly EnvironmentProject[],
    _disks: HostStorageSummary["disks"],
    m: M,
    allDisks = false,
  ) {
    if (
      state.scanning ||
      state.cleaning ||
      state.loading ||
      !registry.get(server.startStorageAnalysis.permissionAtom(environmentId))
    )
      return;
    const { profiles, disk } = state.builds;
    const before = lastStatus;
    starting = runAtomCommand(
      registry,
      server.startStorageAnalysis,
      {
        environmentId,
        input: { mount, profiles, disk, ...(allDisks ? { allDisks } : {}) },
      },
      { reportFailure: false },
    ).then((result) => {
      starting = null;
      if (result._tag === "Failure") update({ error: atomCommandFailureMessage(result, m) });
      else if (lastStatus === before) update({ running: true, startedAt: result.value });
      else update();
      return result._tag === "Success" ? result.value : null;
    });
    update({ error: null });
    await starting;
  }
  function watch() {
    if (!registry.get(server.startStorageAnalysis.permissionAtom(environmentId))) {
      update({ loading: false });
      return () => {};
    }
    return registry.subscribe(
      server.storageAnalysis({ environmentId, input: { mount } }),
      (result) => {
        if (result._tag === "Initial") return;
        if (result._tag === "Failure") {
          update({ loading: false, error: atomCommandFailureMessage(result) });
          return;
        }
        lastStatus = result.value;
        const { report, startedAt, error, progress } = result.value;
        // Progress frames omit the previous report. Keep its listing and cleanup choices
        // until the host publishes a replacement or ends the scan.
        if (startedAt !== null && progress) {
          stopOpening();
          update({ progress, startedAt, running: true, opening: false, loading: false, error });
          return;
        }
        const completedAt = report?.completedAt ?? null;
        const changed = completedAt !== explorer.completedAt;
        const running = startedAt !== null;
        if (changed || running || explorer.running) {
          stopOpening();
          restoring = true;
          try {
            artifacts.restore(report, running);
            caches.restore(report, running);
            footprint.restore(report, running);
          } finally {
            restoring = false;
          }
        }
        update({
          ...(changed ? { folder: report?.folder ?? null, search: undefined, offset: 0 } : {}),
          opening: pending !== null,
          progress: null,
          error,
          loading: false,
          running,
          startedAt,
          completedAt,
          durationMs: report ? Math.max(0, report.completedAt - report.startedAt) : null,
        });
      },
      { immediate: true },
    );
  }
  return {
    artifacts,
    caches,
    footprint,
    analyze,
    clear,
    search: (value: string, m: M) => open(mount, m, value.trim().slice(0, 256)),
    page: (offset: number, m: M) => open(explorer.folder?.path, m, explorer.search, offset),
    open,
    cancel,
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      if (!listeners.size) {
        stop = [
          artifacts.subscribe(update),
          caches.subscribe(update),
          footprint.subscribe(update),
          watch(),
        ];
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stopOpening();
          for (const unsubscribe of stop) unsubscribe();
        }
      };
    },
  };
}
export type StorageManager = ReturnType<typeof createStorageManager>;

export function storageTotals(
  state: ReturnType<StorageManager["getSnapshot"]>,
  environmentId: EnvironmentId,
  threads: readonly EnvironmentThreadShell[],
) {
  const { summary, measured, partial } = storageOverview(state.trees, environmentId, threads);
  const builds = state.builds.result;
  const dev = state.dev.result;
  const safe = dev?.entries.filter((e) => e.safety === "regenerable") ?? [];
  const reclaimable =
    (summary.safeToCleanBytes ?? 0) + (builds?.totalBytes ?? 0) + devCacheBytes(safe);
  return {
    summary,
    measured,
    reclaimable,
    partial:
      partial ||
      !!state.error ||
      !!state.folder?.partial ||
      !!state.builds.error ||
      !!state.dev.error ||
      !!builds?.truncated ||
      !!builds?.skippedCount ||
      !!dev?.partial,
  };
}
