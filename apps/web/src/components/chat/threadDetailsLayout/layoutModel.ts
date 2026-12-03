import { msg, type Msg } from "gt-react";

/**
 * Self-contained model for the Thread Details layout editor.
 *
 * Module ids mirror the ids in `../threadDetailsItems` (THREAD_DETAILS_BLOCKS) so an integration
 * can pass an existing `ThreadDetailsBlockId` order straight into `resolveLayout`. Nothing here
 * reads or writes client settings: the editor is controlled and persistence belongs to the caller.
 *
 * The stored form is sparse — only values that differ from the default are written, so a later
 * default change still reaches people who never touched that control.
 */

export const THREAD_DETAILS_MODULE_IDS = [
  "environment",
  "openIn",
  "scripts",
  "branch",
  "git",
  "repositories",
  "servers",
  "automations",
  "relationships",
  "tasks",
  "usage",
  "context",
  "machineLoad",
] as const;

export type ThreadDetailsModuleId = (typeof THREAD_DETAILS_MODULE_IDS)[number];

export const THREAD_DETAILS_GROUP_IDS = ["workspace", "versionControl"] as const;
export type ThreadDetailsGroupId = (typeof THREAD_DETAILS_GROUP_IDS)[number] | null;

export type ThreadDetailsDensity = "full" | "compact" | "essential";
export type ContextBarStyle = "filled" | "segmented" | "thin";
export type RowDensity = "comfortable" | "compact";
export type ScriptsDisplay = "chips" | "rows";
export type CollectionOverflow = "dropdown" | "scroll";
export type DisplayKind = "none" | "contextBar" | "rowDensity" | "scripts" | "collection";

export const MIN_VISIBLE_ITEMS = 1;
export const MAX_VISIBLE_ITEMS = 20;
export const DEFAULT_VISIBLE_ITEMS = 5;
export const DEFAULT_SHOW_THREAD_DETAILS_BY_DEFAULT = true;

export type ModuleDisplay =
  | { readonly kind: "none" }
  | { readonly kind: "contextBar"; readonly style: ContextBarStyle }
  | { readonly kind: "rowDensity"; readonly density: RowDensity }
  | { readonly kind: "scripts"; readonly display: ScriptsDisplay }
  | {
      readonly kind: "collection";
      readonly visibleItems: number;
      readonly overflow: CollectionOverflow;
    };

export interface ThreadDetailsModuleDefinition {
  readonly id: ThreadDetailsModuleId;
  readonly group: ThreadDetailsGroupId;
  readonly label: string | Msg;
  readonly defaultVisible: boolean;
  readonly defaultShowWhenCollapsed: boolean;
  readonly displayKind: DisplayKind;
}

export const THREAD_DETAILS_MODULES: readonly ThreadDetailsModuleDefinition[] = [
  {
    id: "environment",
    group: "workspace",
    label: msg("Environment and worktree"),
    defaultVisible: true,
    defaultShowWhenCollapsed: false,
    displayKind: "none",
  },
  {
    id: "openIn",
    group: "workspace",
    label: msg("Open in editor"),
    defaultVisible: true,
    defaultShowWhenCollapsed: false,
    displayKind: "none",
  },
  {
    id: "scripts",
    group: "workspace",
    label: msg("Project scripts"),
    defaultVisible: true,
    defaultShowWhenCollapsed: true,
    displayKind: "scripts",
  },
  {
    id: "branch",
    group: "versionControl",
    label: msg("Branch and pull request"),
    defaultVisible: true,
    defaultShowWhenCollapsed: true,
    displayKind: "rowDensity",
  },
  {
    id: "git",
    group: "versionControl",
    label: msg("Git actions"),
    defaultVisible: true,
    defaultShowWhenCollapsed: true,
    displayKind: "none",
  },
  {
    id: "repositories",
    group: "versionControl",
    label: msg("Repositories"),
    defaultVisible: true,
    defaultShowWhenCollapsed: false,
    displayKind: "collection",
  },
  {
    id: "servers",
    group: null,
    label: msg({ context: "thread details item: running dev servers" })`Servers`,
    defaultVisible: true,
    defaultShowWhenCollapsed: false,
    displayKind: "collection",
  },
  {
    id: "automations",
    group: null,
    label: msg("Automations"),
    defaultVisible: true,
    defaultShowWhenCollapsed: false,
    displayKind: "collection",
  },
  {
    id: "relationships",
    group: null,
    label: msg({ context: "thread details item: parent and child agents" })`Lineage`,
    defaultVisible: true,
    defaultShowWhenCollapsed: false,
    displayKind: "collection",
  },
  {
    id: "tasks",
    group: null,
    label: msg("Agent tasks"),
    defaultVisible: false,
    defaultShowWhenCollapsed: true,
    displayKind: "collection",
  },
  {
    id: "usage",
    group: null,
    label: msg("Usage limits"),
    defaultVisible: false,
    defaultShowWhenCollapsed: true,
    displayKind: "collection",
  },
  {
    id: "context",
    group: null,
    label: msg("Context window"),
    defaultVisible: false,
    defaultShowWhenCollapsed: true,
    displayKind: "contextBar",
  },
  {
    id: "machineLoad",
    group: null,
    label: msg({ context: "thread details item: CPU, memory and disk use" })`Machine load`,
    defaultVisible: false,
    defaultShowWhenCollapsed: true,
    displayKind: "none",
  },
];

export interface ThreadDetailsModuleLayout {
  readonly id: ThreadDetailsModuleId;
  readonly group: ThreadDetailsGroupId;
  readonly label: string | Msg;
  readonly visible: boolean;
  readonly showWhenCollapsed: boolean;
  readonly display: ModuleDisplay;
}

export interface ThreadDetailsLayoutConfig {
  readonly version: 1;
  readonly order: readonly ThreadDetailsModuleId[];
  readonly modules: Readonly<Record<ThreadDetailsModuleId, ThreadDetailsModuleLayout>>;
  readonly showThreadDetailsByDefault: boolean;
}

export interface StoredModuleLayout {
  visible?: boolean;
  showWhenCollapsed?: boolean;
  display?: ModuleDisplay;
}

/** The persistence shape. Unknown keys survive a round trip only if they are known module ids. */
export interface StoredThreadDetailsLayout {
  version?: number;
  order?: string[];
  modules?: Readonly<Record<string, StoredModuleLayout>>;
  showThreadDetailsByDefault?: boolean;
}

export interface ModuleRun {
  readonly key: string;
  readonly group: ThreadDetailsGroupId;
  readonly ids: readonly ThreadDetailsModuleId[];
}

const DEFINITION_BY_ID = new Map(THREAD_DETAILS_MODULES.map((item) => [item.id, item]));
const DEFAULT_ORDER: readonly ThreadDetailsModuleId[] = THREAD_DETAILS_MODULES.map(
  (item) => item.id,
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function defaultDisplay(kind: DisplayKind): ModuleDisplay {
  switch (kind) {
    case "contextBar":
      return { kind: "contextBar", style: "filled" };
    case "rowDensity":
      return { kind: "rowDensity", density: "comfortable" };
    case "scripts":
      return { kind: "scripts", display: "rows" };
    case "collection":
      return { kind: "collection", visibleItems: DEFAULT_VISIBLE_ITEMS, overflow: "scroll" };
    case "none":
      return { kind: "none" };
  }
}

export function clampVisibleItems(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_VISIBLE_ITEMS;
  return Math.max(MIN_VISIBLE_ITEMS, Math.min(MAX_VISIBLE_ITEMS, Math.round(value)));
}

function resolveDisplay(kind: DisplayKind, value: unknown): ModuleDisplay {
  const fallback = defaultDisplay(kind);
  if (!isRecord(value)) return fallback;
  switch (kind) {
    case "contextBar": {
      const style = value.style;
      return style === "filled" || style === "segmented" || style === "thin"
        ? { kind: "contextBar", style }
        : fallback;
    }
    case "rowDensity":
      return value.density === "comfortable" || value.density === "compact"
        ? { kind: "rowDensity", density: value.density }
        : fallback;
    case "scripts":
      return value.display === "chips" || value.display === "rows"
        ? { kind: "scripts", display: value.display }
        : fallback;
    case "collection":
      return {
        kind: "collection",
        visibleItems:
          typeof value.visibleItems === "number"
            ? clampVisibleItems(value.visibleItems)
            : DEFAULT_VISIBLE_ITEMS,
        overflow: value.overflow === "dropdown" ? "dropdown" : "scroll",
      };
    case "none":
      return fallback;
  }
}

/** Saved order first; a module it never mentions keeps its default neighbor. */
export function resolveModuleOrder(value: unknown): readonly ThreadDetailsModuleId[] {
  const saved = Array.isArray(value)
    ? [...new Set(value.filter((id): id is ThreadDetailsModuleId => DEFINITION_BY_ID.has(id as ThreadDetailsModuleId)))]
    : [];
  DEFAULT_ORDER.forEach((id, index) => {
    if (saved.includes(id)) return;
    const previous = DEFAULT_ORDER[index - 1];
    saved.splice(previous === undefined ? 0 : saved.indexOf(previous) + 1, 0, id);
  });
  return saved;
}

function resolveModule(
  definition: ThreadDetailsModuleDefinition,
  value: unknown,
): ThreadDetailsModuleLayout {
  const base: ThreadDetailsModuleLayout = {
    id: definition.id,
    group: definition.group,
    label: definition.label,
    visible: definition.defaultVisible,
    showWhenCollapsed: definition.defaultShowWhenCollapsed,
    display: defaultDisplay(definition.displayKind),
  };
  if (!isRecord(value)) return base;
  return {
    ...base,
    ...(typeof value.visible === "boolean" ? { visible: value.visible } : {}),
    ...(typeof value.showWhenCollapsed === "boolean"
      ? { showWhenCollapsed: value.showWhenCollapsed }
      : {}),
    display: resolveDisplay(definition.displayKind, value.display),
  };
}

export function resolveLayout(value: unknown): ThreadDetailsLayoutConfig {
  const stored = isRecord(value) ? value : {};
  const storedModules = isRecord(stored.modules) ? stored.modules : {};
  return {
    version: 1,
    order: resolveModuleOrder(stored.order),
    modules: Object.fromEntries(
      THREAD_DETAILS_MODULES.map((definition) => [
        definition.id,
        resolveModule(definition, storedModules[definition.id]),
      ]),
    ) as Record<ThreadDetailsModuleId, ThreadDetailsModuleLayout>,
    showThreadDetailsByDefault:
      typeof stored.showThreadDetailsByDefault === "boolean"
        ? stored.showThreadDetailsByDefault
        : DEFAULT_SHOW_THREAD_DETAILS_BY_DEFAULT,
  };
}

function displaysEqual(a: ModuleDisplay, b: ModuleDisplay): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "none":
      return true;
    case "contextBar":
      return a.style === (b as typeof a).style;
    case "rowDensity":
      return a.density === (b as typeof a).density;
    case "scripts":
      return a.display === (b as typeof a).display;
    case "collection":
      return (
        a.visibleItems === (b as typeof a).visibleItems && a.overflow === (b as typeof a).overflow
      );
  }
}

export function isDefaultOrder(order: readonly ThreadDetailsModuleId[]): boolean {
  return order.length === DEFAULT_ORDER.length && order.every((id, index) => id === DEFAULT_ORDER[index]);
}

function defaultModule(definition: ThreadDetailsModuleDefinition): ThreadDetailsModuleLayout {
  return {
    id: definition.id,
    group: definition.group,
    label: definition.label,
    visible: definition.defaultVisible,
    showWhenCollapsed: definition.defaultShowWhenCollapsed,
    display: defaultDisplay(definition.displayKind),
  };
}

export function isDefaultLayout(config: ThreadDetailsLayoutConfig): boolean {
  return (
    isDefaultOrder(config.order) &&
    config.showThreadDetailsByDefault === DEFAULT_SHOW_THREAD_DETAILS_BY_DEFAULT &&
    THREAD_DETAILS_MODULES.every((definition) => {
      const current = config.modules[definition.id];
      const fallback = defaultModule(definition);
      return (
        current.visible === fallback.visible &&
        current.showWhenCollapsed === fallback.showWhenCollapsed &&
        displaysEqual(current.display, fallback.display)
      );
    })
  );
}

/** Inverse of `resolveLayout`: writes only choices that differ from the default. */
export function toStoredLayout(config: ThreadDetailsLayoutConfig): StoredThreadDetailsLayout {
  const stored: StoredThreadDetailsLayout = {};
  if (!isDefaultOrder(config.order)) stored.order = [...config.order];
  const modules: Record<string, StoredModuleLayout> = {};
  for (const definition of THREAD_DETAILS_MODULES) {
    const current = config.modules[definition.id];
    const fallback = defaultModule(definition);
    const patch: StoredModuleLayout = {};
    if (current.visible !== fallback.visible) patch.visible = current.visible;
    if (current.showWhenCollapsed !== fallback.showWhenCollapsed)
      patch.showWhenCollapsed = current.showWhenCollapsed;
    if (!displaysEqual(current.display, fallback.display)) patch.display = current.display;
    if (Object.keys(patch).length > 0) modules[definition.id] = patch;
  }
  if (Object.keys(modules).length > 0) stored.modules = modules;
  if (config.showThreadDetailsByDefault !== DEFAULT_SHOW_THREAD_DETAILS_BY_DEFAULT)
    stored.showThreadDetailsByDefault = config.showThreadDetailsByDefault;
  return stored;
}

export function resetLayout(): ThreadDetailsLayoutConfig {
  return resolveLayout({});
}

function patchModule(
  config: ThreadDetailsLayoutConfig,
  id: ThreadDetailsModuleId,
  patch: Partial<ThreadDetailsModuleLayout>,
): ThreadDetailsLayoutConfig {
  const current = config.modules[id];
  if (!current) return config;
  return {
    ...config,
    modules: { ...config.modules, [id]: { ...current, ...patch } },
  };
}

export function setModuleVisible(
  config: ThreadDetailsLayoutConfig,
  id: ThreadDetailsModuleId,
  visible: boolean,
): ThreadDetailsLayoutConfig {
  return patchModule(config, id, { visible });
}

export function setModuleShowWhenCollapsed(
  config: ThreadDetailsLayoutConfig,
  id: ThreadDetailsModuleId,
  showWhenCollapsed: boolean,
): ThreadDetailsLayoutConfig {
  return patchModule(config, id, { showWhenCollapsed });
}

export function setModuleDisplay(
  config: ThreadDetailsLayoutConfig,
  id: ThreadDetailsModuleId,
  display: ModuleDisplay,
): ThreadDetailsLayoutConfig {
  const definition = DEFINITION_BY_ID.get(id);
  if (!definition || display.kind !== definition.displayKind) return config;
  return patchModule(config, id, { display });
}

export function setShowThreadDetailsByDefault(
  config: ThreadDetailsLayoutConfig,
  showThreadDetailsByDefault: boolean,
): ThreadDetailsLayoutConfig {
  return { ...config, showThreadDetailsByDefault };
}

/** Moves `id` to `target`'s position; returns the same config when nothing changes. */
export function moveModule(
  config: ThreadDetailsLayoutConfig,
  id: ThreadDetailsModuleId,
  target: ThreadDetailsModuleId,
): ThreadDetailsLayoutConfig {
  const from = config.order.indexOf(id);
  const to = config.order.indexOf(target);
  if (from < 0 || to < 0 || from === to) return config;
  const order = [...config.order];
  order.splice(to, 0, ...order.splice(from, 1));
  return { ...config, order };
}

export function isCollapsedDensity(density: ThreadDetailsDensity): boolean {
  return density === "essential";
}

/** Module ids a card at `density` should render, in the saved order. */
export function visibleModulesForDensity(
  config: ThreadDetailsLayoutConfig,
  density: ThreadDetailsDensity,
): readonly ThreadDetailsModuleId[] {
  const collapsed = isCollapsedDensity(density);
  return config.order.filter((id) => {
    const module = config.modules[id];
    return module.visible && (!collapsed || module.showWhenCollapsed);
  });
}

export function visibleModulesWhenCollapsed(
  config: ThreadDetailsLayoutConfig,
): readonly ThreadDetailsModuleId[] {
  return visibleModulesForDensity(config, "essential");
}

/** Adjacent modules of one group share a heading; ungrouped modules stand alone. */
export function groupModuleRuns(config: ThreadDetailsLayoutConfig): readonly ModuleRun[] {
  const runs: ModuleRun[] = [];
  let groupIndex = 0;
  for (const id of config.order) {
    const group = config.modules[id].group;
    const lastIndex = runs.length - 1;
    const last = runs[lastIndex];
    if (last && group !== null && last.group === group) {
      runs[lastIndex] = { ...last, ids: [...last.ids, id] };
    } else {
      runs.push({
        key: group === null ? id : `${group}-${groupIndex++}`,
        group,
        ids: [id],
      });
    }
  }
  return runs;
}
