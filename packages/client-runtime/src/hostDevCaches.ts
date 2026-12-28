import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HostDevCacheEntry,
  HostDevCacheCategory,
  HostStorageReport,
  HostScanDevCachesResult,
} from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";
import { atomCommandFailureMessage, runAtomCommand } from "./state/runtime.ts";
import { isUnknownRequestTag, type createServerEnvironmentAtoms } from "./state/server.ts";

export const devCacheTitle = msg("Developer caches");
const devCacheFilters = [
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
const devCacheLabels = {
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
function devCacheDate(entry: HostDevCacheEntry, m: M) {
  const ms = entry.lastUsedAt ?? entry.lastModifiedAt;
  if (ms == null) return null;
  const date = dateFormat.format(ms);
  return entry.lastUsedAt != null ? m(msg`Last used ${{ date }}`) : m(msg`Modified ${{ date }}`);
}

export function devCacheBytes(entries: readonly HostDevCacheEntry[]) {
  const prune = entries.some((e) => e.actionKind === "simctl-unavailable");
  return entries.reduce((sum, e) => sum + (prune && e.unavailable ? 0 : (e.sizeBytes ?? 0)), 0);
}
export function devCacheSize(entries: readonly HostDevCacheEntry[], m: M, format = formatBytes) {
  if (entries.length && entries.every((e) => e.sizeBytes === null)) return m(msg("Unknown"));
  const size = format(devCacheBytes(entries));
  return entries.some((e) => e.sizeBytes === null) ? m(msg`At least ${{ size }}`) : size;
}

function compactDetail(entry: HostDevCacheEntry) {
  if (entry.path && entry.path === entry.detail)
    return entry.path.split(/[\\/]/).at(-1) || entry.path;
  if (entry.actionKind !== "simctl-runtime" && entry.actionKind !== "simctl-device")
    return entry.detail;
  const id = entry.id.split(":").at(-1);
  const parts = entry.detail.split(" · ");
  if (parts.at(-1) === id) parts.pop();
  const [name, version] = parts;
  const runtime = name?.match(
    /^com\.apple\.CoreSimulator\.SimRuntime\.([A-Za-z]+)-(\d+(?:-\d+)*)(?:-(.+))?$/,
  );
  if (runtime) {
    const model = runtime[3]?.replace(/(\d+)-(\d+)$/, "$1,$2");
    return [runtime[1] + " " + (version || runtime[2]?.replaceAll("-", ".")), model]
      .filter(Boolean)
      .join(" · ");
  }
  return (version && name?.endsWith(version) ? name : parts.join(" · ")) || entry.detail;
}

function cacheCount(rows: readonly HostDevCacheEntry[], selected: ReadonlySet<string>, m: M) {
  const count = rows.length;
  const checked = rows.filter((entry) => selected.has(entry.id)).length;
  return checked
    ? m(msg`${{ checked }} of ${{ count }} selected`)
    : count === 1
      ? m(msg("1 item"))
      : m(msg`${{ count }} items`);
}

function cacheBranches(
  rows: readonly HostDevCacheEntry[],
  selected: ReadonlySet<string>,
  m: M,
  format: typeof formatBytes,
) {
  const groups = new Map<string, HostDevCacheEntry[]>();
  for (const entry of rows) {
    const key = JSON.stringify([entry.label, entry.actionKind, entry.explanation, entry.safety]);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return Array.from(groups, ([key, items]) => {
    const first = items[0]!;
    const details = items.map(compactDetail);
    const seen = new Set<string>();
    const repeated = new Set<string>();
    for (const detail of details) {
      if (seen.has(detail)) repeated.add(detail);
      seen.add(detail);
    }
    const entries = items.map((entry, index) => {
      const detail = details[index]!;
      const name =
        items.length > 1 && (!detail || repeated.has(detail))
          ? entry.path || entry.detail || entry.id
          : detail;
      return {
        entry,
        name: items.length > 1 ? name : [m(entry.label), name].filter(Boolean).join(" · "),
        info: [
          entry.detail !== name && entry.detail !== entry.path ? entry.detail : "",
          entry.path === name ? "" : entry.path,
        ]
          .filter(Boolean)
          .join(" · "),
        size: entry.sizeBytes === null ? m(msg("Unknown")) : format(entry.sizeBytes),
        date: devCacheDate(entry, m),
      };
    });
    return {
      key,
      entries,
      label: m(first.label),
      warning: m(first.explanation),
      review: first.safety === "review",
      status: first.safety === "review" ? m(msg("Review")) : m(msg("Safe")),
      count: cacheCount(items, selected, m),
      size: devCacheSize(items, m, format),
      bytes: devCacheBytes(items),
    };
  }).sort((a, b) => b.bytes - a.bytes);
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
    restore(report: HostStorageReport | null, running: boolean) {
      if (state.cleaning) return;
      cancel();
      update({
        scanning: running,
        result: report?.dev ?? null,
        selected: new Set(),
        error: null,
        feedback: null,
      });
    },
    getSnapshot: () => state,
    cancel,
    scan,
    filter(filter: Filter) {
      if (!state.cleaning && state.filter !== filter) update({ filter, selected: new Set() });
    },
    selectSafe(category?: HostDevCacheCategory) {
      if (state.scanning || state.cleaning) return;
      const selected = new Set(category ? state.selected : []);
      for (const item of visible()) {
        if (selected.size === 500) break;
        if (item.safety === "regenerable" && (!category || category === item.category))
          selected.add(item.id);
      }
      update({ selected });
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
  const groups = groupDevCaches(state.result?.entries ?? [], state.filter)
    .map(({ category, rows }) => ({
      category,
      rows,
      count: cacheCount(rows, state.selected, m),
      canSelectSafe:
        rows.length > 1 &&
        rows.some((entry) => entry.safety === "regenerable" && !state.selected.has(entry.id)),
      label: m(devCacheLabels[category]),
      bytes: devCacheBytes(rows),
      size: devCacheSize(rows, m, format),
      branches: cacheBranches(rows, state.selected, m, format),
    }))
    .sort((a, b) => b.bytes - a.bytes);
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
  const confirmations = groups.flatMap(({ branches }) =>
    branches.flatMap((branch) => {
      const targets = branch.entries
        .filter(({ entry }) => state.selected.has(entry.id))
        .map(({ entry }) => ({ id: entry.id, target: entry.path ?? (entry.detail || entry.id) }));
      if (!targets.length) return [];
      return [{ label: branch.label, targets, warning: branch.review ? branch.warning : null }];
    }),
  );
  const message = [
    warning,
    ...confirmations.map((group) =>
      [group.label, ...group.targets.map((item) => item.target), group.warning]
        .filter(Boolean)
        .join("\n"),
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
    confirmations,
    problem,
    totalBytes: devCacheBytes(rows),
    summary: devCacheSize(rows, m, format),
  };
}
