import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostStorageAnalysis } from "@t3tools/contracts/resourceTelemetry";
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
  { value: "clean", label: msg("Quick Clean") },
  { value: "explorer", label: msg("Disk Explorer") },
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

interface Explorer {
  folder: HostStorageAnalysis | null;
  error: string | null;
  opening: boolean;
  running: boolean;
  durationMs: number | null;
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
  let generation = 0;
  let explorer: Explorer = {
    folder: null,
    error: null,
    opening: false,
    running: false,
    durationMs: null,
  };
  const snapshot = () => {
    const trees = footprint.getSnapshot();
    const builds = artifacts.getSnapshot();
    const dev = caches.getSnapshot();
    return {
      ...explorer,
      trees,
      builds,
      dev,
      scanning:
        explorer.running || explorer.opening || trees.loading || builds.scanning || dev.scanning,
      cleaning: trees.cleaning !== null || builds.cleaning || dev.cleaning,
    };
  };
  let state = snapshot();
  function update(patch: Partial<Explorer> = {}) {
    explorer = { ...explorer, ...patch };
    state = snapshot();
    for (const notify of listeners) notify();
  }
  function cancel() {
    generation++;
    pending?.abort();
    pending = null;
    if (footprint.getSnapshot().loading) footprint.cancel();
    artifacts.cancel();
    caches.cancel();
    update({ opening: false, running: false });
  }
  async function open(path: string | undefined, m: M) {
    if (!registry.get(server.analyzeStorage.permissionAtom(environmentId))) return;
    pending?.abort();
    const request = new AbortController();
    pending = request;
    update({ opening: true, error: null });
    const response = await runAtomCommand(
      registry,
      server.analyzeStorage,
      { environmentId, input: path === undefined ? { mount } : { mount, path } },
      { signal: request.signal, reportFailure: false },
    );
    if (request.signal.aborted) return;
    pending = null;
    update(
      response._tag === "Success"
        ? { folder: response.value, opening: false }
        : { error: atomCommandFailureMessage(response, m), opening: false },
    );
  }
  async function analyze(
    projects: readonly EnvironmentProject[],
    disks: HostStorageSummary["disks"],
    m: M,
  ) {
    if (
      state.scanning ||
      state.cleaning ||
      !registry.get(server.analyzeStorage.permissionAtom(environmentId))
    )
      return;
    const version = ++generation;
    const start = performance.now();
    update({ running: true, durationMs: null, folder: null });
    await Promise.all([
      open(undefined, m),
      registry.get(vcs.listWorktrees.permissionAtom(environmentId))
        ? footprint.start(projects, disks)
        : undefined,
      artifacts.scan(m),
      caches.scan(m),
    ]);
    if (version === generation)
      update({ running: false, durationMs: Math.round(performance.now() - start) });
  }
  return {
    artifacts,
    caches,
    footprint,
    analyze,
    open,
    cancel,
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      if (!listeners.size) {
        stop = [artifacts.subscribe(update), caches.subscribe(update), footprint.subscribe(update)];
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          cancel();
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
