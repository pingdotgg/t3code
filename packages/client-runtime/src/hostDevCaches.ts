import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostDevCacheEntry,
  HostDevCacheCategory,
  HostScanDevCachesResult,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import { atomCommandFailureMessage, runAtomCommand } from "./state/runtime.ts";
import { isUnknownRequestTag, type createServerEnvironmentAtoms } from "./state/server.ts";

export const devCacheTitle = msg("Host dev caches, Xcode & Docker");
export const devCacheFilters = [
  "all",
  "xcode",
  "simulators",
  "android",
  "flutter",
  "node",
  "languages",
  "ai-clis",
  "ai-tools",
  "docker",
] as const;
type Filter = HostDevCacheCategory | "all";
export const devCacheLabels = {
  all: msg("All"),
  xcode: msg("Xcode"),
  simulators: msg("Simulators"),
  android: msg("Android"),
  flutter: msg("Flutter"),
  node: msg("Node"),
  languages: msg("Languages"),
  "ai-tools": msg("CLI versions"),
  "ai-clis": msg("AI CLIs"),
  docker: msg("Docker"),
};
export function groupDevCaches(entries: readonly HostDevCacheEntry[], filter: Filter = "all") {
  return devCacheFilters.flatMap((category) => {
    if (category === "all" || (filter !== "all" && filter !== category)) return [];
    const rows = entries
      .filter((e) => e.category === category)
      .sort((a, b) => (b.sizeBytes ?? -1) - (a.sizeBytes ?? -1));
    return rows.length ? [{ category, rows }] : [];
  });
}
const dateFormat = new Intl.DateTimeFormat();
export function devCacheDate(entry: HostDevCacheEntry, m: M) {
  const ms = entry.lastUsedAt ?? entry.lastModifiedAt;
  if (ms === null) return null;
  const date = dateFormat.format(ms);
  return entry.lastUsedAt != null ? m(msg`Last used ${{ date }}`) : m(msg`Modified ${{ date }}`);
}

export function devCacheBytes(entries: readonly HostDevCacheEntry[]) {
  const prune = entries.some((e) => e.actionKind === "simctl-unavailable");
  return entries.reduce((sum, e) => sum + (prune && e.unavailable ? 0 : (e.sizeBytes ?? 0)), 0);
}
export function devCacheSize(entries: readonly HostDevCacheEntry[], m: M, format = formatBytes) {
  const size = format(devCacheBytes(entries));
  return entries.some((e) => e.sizeBytes === null) ? m(msg`At least ${{ size }}`) : size;
}

interface State {
  result: HostScanDevCachesResult | null;
  filter: Filter;
  selected: ReadonlySet<string>;
  scanning: boolean;
  cleaning: boolean;
  error: string | null;
  feedback: string | null;
}
export function createDevCacheCleaner(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "scanHostDevCaches" | "cleanHostDevCaches"
  >,
) {
  let state: State = {
    result: null,
    filter: "all",
    selected: new Set(),
    scanning: false,
    cleaning: false,
    error: null,
    feedback: null,
  };
  const listeners = new Set<() => void>();
  function update(patch: Partial<State>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }
  let request: AbortController | null = null;
  function cancel() {
    request?.abort();
    request = null;
    if (state.scanning) update({ scanning: false });
  }
  async function scan(m: M, feedback: string | null = null) {
    if (
      state.scanning ||
      state.cleaning ||
      !registry.get(server.scanHostDevCaches.permissionAtom(environmentId))
    )
      return;
    const controller = new AbortController();
    request = controller;
    update({ scanning: true, error: null, feedback, selected: new Set() });
    const result = await runAtomCommand(
      registry,
      server.scanHostDevCaches,
      { environmentId, input: {} },
      { signal: controller.signal, reportFailure: false },
    );
    if (controller.signal.aborted) return;
    request = null;
    update(
      result._tag === "Success"
        ? { result: result.value, scanning: false }
        : {
            result: null,
            scanning: false,
            error: isUnknownRequestTag(result.cause)
              ? m(
                  msg(
                    "Host developer cache scanning requires an AK Code server on this host. Update or migrate this host to AK Code to scan it.",
                  ),
                )
              : atomCommandFailureMessage(result, m),
          },
    );
  }
  const visible = () =>
    state.result?.entries.filter((e) => state.filter === "all" || e.category === state.filter) ??
    [];
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) cancel();
      };
    },
    getSnapshot: () => state,
    cancel,
    scan,
    filter(filter: Filter) {
      if (!state.cleaning && state.filter !== filter) update({ filter, selected: new Set() });
    },
    selectSafe() {
      if (!state.scanning && !state.cleaning)
        update({
          selected: new Set(
            visible()
              .filter((e) => e.safety === "regenerable")
              .slice(0, 500)
              .map((e) => e.id),
          ),
        });
    },
    clear() {
      if (!state.cleaning) update({ selected: new Set() });
    },
    toggle(id: string) {
      if (state.scanning || state.cleaning) return;
      const rows = visible();
      const item = rows.find((e) => e.id === id);
      if (!item) return;
      const selected = new Set(state.selected);
      if (!selected.delete(id)) {
        if (item.unavailable) selected.delete("simctl:unavailable");
        if (item.actionKind === "simctl-unavailable")
          for (const row of rows) if (row.unavailable) selected.delete(row.id);
        if (selected.size >= 500) return;
        selected.add(id);
      }
      update({ selected });
    },
    async clean(selection: ReadonlySet<string>, permanent: boolean, m: M) {
      if (
        !listeners.size ||
        state.cleaning ||
        state.scanning ||
        selection !== state.selected ||
        !selection.size ||
        !registry.get(server.cleanHostDevCaches.permissionAtom(environmentId)) ||
        !registry.get(server.scanHostDevCaches.permissionAtom(environmentId))
      )
        return;
      update({ cleaning: true, error: null, feedback: null });
      const response = await runAtomCommand(
        registry,
        server.cleanHostDevCaches,
        { environmentId, input: { ids: [...selection], mode: permanent ? "permanent" : "trash" } },
        { reportFailure: false },
      );
      if (response._tag === "Failure") {
        update({ cleaning: false, error: atomCommandFailureMessage(response, m) });
        return;
      }
      const { failed, deletedIds } = response.value;
      const reviewed = new Map(visible().map((entry) => [entry.id, entry]));
      const feedback = failed.length
        ? (failed.length === 1
            ? m(msg("Could not clean one item."))
            : m(msg`Could not clean ${{ count: failed.length }} items.`)) +
          " " +
          failed
            .map(({ id, error }) => {
              const entry = reviewed.get(id);
              return entry
                ? [m(entry.label), entry.detail, m(error)].filter(Boolean).join(" · ")
                : m(error);
            })
            .join("\n")
        : deletedIds.length === 1
          ? m(msg("Cleaned one item."))
          : m(msg`Cleaned ${{ count: deletedIds.length }} items.`);
      update({ cleaning: false, result: null, selected: new Set(), feedback });
      if (listeners.size) await scan(m, feedback);
    },
  };
}

export function devCacheReview(
  state: State,
  host: string,
  permanent: boolean,
  m: M,
  format = formatBytes,
) {
  const groups = groupDevCaches(state.result?.entries ?? [], state.filter);
  const rows = groups.flatMap((group) => group.rows);
  const entries = rows.filter((e) => state.selected.has(e.id));
  const files = entries.some((e) => e.path !== null);
  const managed = entries.some((e) => e.path === null);
  const size = devCacheSize(entries, m, format);
  const label = m(msg`Clean selected (${{ count: entries.length }} · ${{ size }})`);
  const title = m(msg`Clean ${{ size }} on ${{ host }}?`);
  const warning = [
    files
      ? permanent
        ? m(msg("Selected files will be deleted permanently."))
        : m(msg("Files go to Trash. Empty Trash on the host to free space."))
      : null,
    managed
      ? m(
          msg(
            "Docker prune and simctl permanently delete managed items, even when files go to Trash.",
          ),
        )
      : null,
  ]
    .filter(Boolean)
    .join(" ");
  const message = [
    warning,
    ...entries.map((e) =>
      [
        e.path ?? m(e.label),
        e.path ? null : e.detail,
        e.safety === "review" ? m(e.explanation) : null,
      ]
        .filter(Boolean)
        .join(" · "),
    ),
  ].join("\n\n");
  const problem =
    state.error ??
    (state.result?.partial ? m(msg("Partial results. Some items could not be scanned.")) : null);
  return {
    groups,
    rows,
    entries,
    files,
    managed,
    size,
    label,
    title,
    warning,
    message,
    problem,
    summary: devCacheSize(rows, m, format),
  };
}
