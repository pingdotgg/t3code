// Cache profiles inspired by npkill (https://github.com/voidcosmos/npkill) and
// flutterkill (https://github.com/akshaynexus/flutterkill), MIT, © 2025 Estefanía García Gallardo and Juan Torres Gómez.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BuildArtifactProfile } from "@t3tools/contracts/resourceTelemetry";
import type {
  HostBuildArtifactEntry,
  HostCleanBuildArtifactsInput,
  HostCleanBuildArtifactsResult,
  HostStorageReport,
  HostScanBuildArtifactsResult,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import { atomCommandFailureMessage, runAtomCommand } from "./state/runtime.ts";
import { isUnknownRequestTag, type createServerEnvironmentAtoms } from "./state/server.ts";

export const artifactProfiles = BuildArtifactProfile.literals;
export const artifactLabels = {
  node: msg("Node.js"),
  flutter: msg("Flutter"),
  rust: msg("Rust"),
  android: msg("Android"),
  aosp: msg("Android ROM · AOSP"),
  python: msg("Python"),
};
export const artifactTitle = msg("Build & dependency caches (npkill · flutterkill)");
export type ArtifactSort = "size" | "age" | "path" | "name";
const day = 86_400_000;

export function artifactRows(
  entries: readonly HostBuildArtifactEntry[],
  sort: ArtifactSort,
  filter: BuildArtifactProfile | "all" = "all",
) {
  return entries
    .filter((e) => filter === "all" || e.profile === filter)
    .sort((a, b) => {
      const order =
        sort === "size"
          ? b.sizeBytes - a.sizeBytes
          : sort === "age"
            ? a.lastModifiedAt - b.lastModifiedAt
            : sort === "name"
              ? a.projectName.localeCompare(b.projectName)
              : a.path.localeCompare(b.path);
      return order || a.path.localeCompare(b.path);
    });
}

export function olderArtifacts(entries: readonly HostBuildArtifactEntry[], now: number) {
  return entries.filter((e) => e.lastModifiedAt < now - 30 * day).map((e) => e.path);
}

export function artifactAge(entry: HostBuildArtifactEntry, now: number, m: M) {
  const days = Math.floor((now - entry.lastModifiedAt) / day);
  return days > 0 ? m(msg`${{ days }}d ago`) : m(msg("Today"));
}

export function artifactTarget(entry: HostBuildArtifactEntry) {
  return entry.path.slice(entry.projectPath.length).replaceAll("\\", "/").replace(/^\//, "");
}

interface State {
  profiles: readonly BuildArtifactProfile[];
  disk: boolean;
  scanning: boolean;
  cleaning: boolean;
  result: HostScanBuildArtifactsResult | null;
  selected: ReadonlySet<string>;
  error: string | null;
  measuredAt: number;
}

export function createArtifactCleaner(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  mount: string,
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "scanBuildArtifacts" | "cleanBuildArtifacts"
  >,
) {
  let state: State = {
    profiles: ["node", "flutter"],
    disk: false,
    scanning: false,
    cleaning: false,
    result: null,
    selected: new Set(),
    error: null,
    measuredAt: 0,
  };
  const listeners = new Set<() => void>();
  const update = (patch: Partial<State>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  let request: AbortController | null = null;
  function cancel() {
    request?.abort();
    request = null;
    if (state.scanning) update({ scanning: false });
  }
  async function scan(m: M) {
    if (
      state.scanning ||
      state.cleaning ||
      !state.profiles.length ||
      !registry.get(server.scanBuildArtifacts.permissionAtom(environmentId))
    )
      return;
    const controller = new AbortController();
    request = controller;
    update({ scanning: true, error: null, selected: new Set() });
    const result = await runAtomCommand(
      registry,
      server.scanBuildArtifacts,
      {
        environmentId,
        input: { profiles: state.profiles, ...(state.disk ? { roots: [mount] } : {}) },
      },
      { signal: controller.signal, reportFailure: false },
    );
    if (controller.signal.aborted) return;
    request = null;
    update(
      result._tag === "Success"
        ? // oxlint-disable-next-line effecttsgo/global-date -- Anchor all displayed project ages to the same client wall clock at scan completion.
          { scanning: false, result: result.value, measuredAt: Date.now() }
        : {
            scanning: false,
            result: null,
            error: isUnknownRequestTag(result.cause)
              ? m(
                  msg(
                    "Build cache scanning requires an AK Code server on this host. Update or migrate this host to AK Code to scan it.",
                  ),
                )
              : atomCommandFailureMessage(result, m),
          },
    );
  }
  function select(paths: readonly string[]) {
    if (state.cleaning || state.scanning || !state.result) return;
    const chosen = new Set(paths);
    update({
      selected: new Set(
        state.result.entries.filter((entry) => chosen.has(entry.path)).map((entry) => entry.path),
      ),
    });
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) cancel();
      };
    },
    restore(report: HostStorageReport | null, running: boolean) {
      if (state.cleaning) return;
      cancel();
      update({
        scanning: running,
        result: report?.builds ?? null,
        profiles: report?.profiles ?? state.profiles,
        disk: report?.disk ?? state.disk,
        measuredAt: report?.completedAt ?? 0,
        selected: new Set(),
        error: null,
      });
    },
    getSnapshot: () => state,
    cancel,
    scan,
    select,
    toggleProfile(profile: BuildArtifactProfile) {
      if (state.scanning || state.cleaning) return;
      const profiles = state.profiles.includes(profile)
        ? state.profiles.filter((p) => p !== profile)
        : [...state.profiles, profile];
      update({ profiles, result: null, selected: new Set(), error: null });
    },
    setDisk(disk: boolean) {
      if (state.disk !== disk && !state.scanning && !state.cleaning)
        update({ disk, result: null, selected: new Set(), error: null });
    },
    toggle(path: string) {
      select(
        state.selected.has(path)
          ? [...state.selected].filter((p) => p !== path)
          : [...state.selected, path],
      );
    },
    async clean(selection: ReadonlySet<string>, mode: HostCleanBuildArtifactsInput["mode"], m: M) {
      if (
        !listeners.size ||
        selection !== state.selected ||
        !selection.size ||
        state.scanning ||
        state.cleaning ||
        !registry.get(server.cleanBuildArtifacts.permissionAtom(environmentId))
      )
        return;
      update({ cleaning: true, error: null });
      const result = await runAtomCommand(
        registry,
        server.cleanBuildArtifacts,
        { environmentId, input: { paths: [...selection], mode: mode ?? "trash" } },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        update({ cleaning: false, error: atomCommandFailureMessage(result, m) });
        return;
      }
      update({ cleaning: false, result: null, selected: new Set() });
      if (listeners.size) void scan(m);
      return result.value;
    },
  };
}

export function artifactSelection(state: State) {
  const entries = state.result?.entries.filter((e) => state.selected.has(e.path)) ?? [];
  return { entries, bytes: entries.reduce((sum, e) => sum + e.sizeBytes, 0) };
}

export function mobileArtifactReview(state: State, host: string, permanent: boolean, m: M) {
  const { entries, bytes } = artifactSelection(state);
  const count = entries.length;
  const size = formatBytes(bytes);
  const paths = entries.slice(0, 5).map((entry) => entry.path);
  if (count > paths.length) paths.push(m(msg`and ${{ count: count - paths.length }} more`));
  const warning = permanent
    ? m(msg`Permanently delete ${{ size }} on ${{ host }}? This cannot be undone.`)
    : m(msg`Move ${{ size }} to Trash on ${{ host }}? Empty Trash on that machine to free space.`);
  return {
    label: m(msg`Clean selected (${{ count }} · ${{ size }})`),
    title: permanent ? m(msg("Delete permanently")) : m(msg("Move to Trash")),
    message: [warning, ...paths].join("\n"),
    summary: state.result
      ? m(msg`${{ size: formatBytes(state.result.totalBytes) }} reclaimable`)
      : undefined,
    problem:
      state.error ??
      (state.result && (state.result.truncated || state.result.skippedCount)
        ? m(msg("Partial results. Some items could not be scanned."))
        : undefined),
  };
}

export function artifactFeedback(
  result: HostCleanBuildArtifactsResult,
  permanent: boolean,
  m: M,
  format: (bytes: number) => string,
) {
  const size = format(result.reclaimedBytes);
  const title = permanent ? m(msg`Reclaimed ${{ size }}`) : m(msg`Moved ${{ size }} to Trash`);
  const problem = result.failed.length
    ? m(
        msg`Could not clean ${{ count: result.failed.length }} items. ${{ reason: result.failed[0]!.error }}`,
      )
    : null;
  return { title, problem };
}
