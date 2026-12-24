import type { ComponentType, ReactNode } from "react";

export interface T4WorkspacePanelContext {
  readonly environmentId: string;
  readonly workspaceRoot: string | null;
  readonly threadId?: string;
  readonly workspaceMutationId?: number;
}

export interface T4WorkspacePanelSlot {
  readonly id: string;
  /** Unique panel kind key used by the workspace right panel. */
  readonly kind: string;
  readonly label: string;
  readonly order?: number;
  readonly icon?: ComponentType<{ className?: string }>;
  readonly isVisible?: (context: T4WorkspacePanelContext) => boolean;
  readonly render: (context: T4WorkspacePanelContext) => ReactNode;
}

export type T4SidebarPlacement = "header" | "above-projects" | "below-projects" | "footer";

export interface T4SidebarSectionContext {
  readonly isSearchingThreads: boolean;
  readonly isMobile: boolean;
  readonly pathname: string;
}

export interface T4SidebarSectionSlot {
  readonly id: string;
  readonly placement: T4SidebarPlacement;
  readonly label: string;
  readonly order?: number;
  readonly isVisible?: (context: T4SidebarSectionContext) => boolean;
  readonly render: (context: T4SidebarSectionContext) => ReactNode;
}

export type T4SettingsGroup = "workspace" | "integrations" | "security" | "advanced";

export interface T4SettingsTabSlot {
  readonly id: string;
  readonly path: `/settings/${string}`;
  readonly label: string;
  readonly group: T4SettingsGroup;
  readonly order?: number;
  readonly icon?: ComponentType<{ className?: string }>;
  readonly searchTerms?: ReadonlyArray<string>;
  readonly deviceOnly?: boolean;
  readonly isVisible?: () => boolean;
  readonly render: () => ReactNode;
}

export interface T4SlotEntryMap {
  readonly "workspace-panel": T4WorkspacePanelSlot;
  readonly "sidebar-section": T4SidebarSectionSlot;
  readonly "settings-tab": T4SettingsTabSlot;
}

export type T4SlotKind = keyof T4SlotEntryMap;

interface StoredEntry<T> {
  readonly entry: T;
  readonly sequence: number;
}

const DEFAULT_SLOT_ORDER = 100;

const sortEntries = <T extends { readonly order?: number }>(
  entries: Iterable<StoredEntry<T>>,
): ReadonlyArray<T> =>
  [...entries]
    .sort((a, b) => {
      const orderDiff =
        (a.entry.order ?? DEFAULT_SLOT_ORDER) - (b.entry.order ?? DEFAULT_SLOT_ORDER);
      return orderDiff !== 0 ? orderDiff : a.sequence - b.sequence;
    })
    .map((item) => item.entry);

export interface T4ExtensionSlotRegistry {
  readonly register: <K extends T4SlotKind>(kind: K, entry: T4SlotEntryMap[K]) => () => void;
  readonly get: <K extends T4SlotKind>(kind: K, id: string) => T4SlotEntryMap[K] | undefined;
  readonly list: <K extends T4SlotKind>(kind: K) => ReadonlyArray<T4SlotEntryMap[K]>;
  readonly listVisibleWorkspacePanels: (
    context: T4WorkspacePanelContext,
  ) => ReadonlyArray<T4WorkspacePanelSlot>;
  readonly findWorkspacePanelByKind: (panelKind: string) => T4WorkspacePanelSlot | undefined;
  readonly listSidebarSections: (
    placement: T4SidebarPlacement,
    context: T4SidebarSectionContext,
  ) => ReadonlyArray<T4SidebarSectionSlot>;
  readonly listSettingsTabs: (group?: T4SettingsGroup) => ReadonlyArray<T4SettingsTabSlot>;
  readonly findSettingsTabByPath: (path: string) => T4SettingsTabSlot | undefined;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getVersion: () => number;
}

export function createT4ExtensionSlotRegistry(): T4ExtensionSlotRegistry {
  const stores: { [K in T4SlotKind]: Map<string, StoredEntry<T4SlotEntryMap[K]>> } = {
    "workspace-panel": new Map(),
    "sidebar-section": new Map(),
    "settings-tab": new Map(),
  };
  const listeners = new Set<() => void>();
  let sequence = 0;
  let version = 0;

  const notify = () => {
    version += 1;
    for (const listener of listeners) {
      listener();
    }
  };

  const register = <K extends T4SlotKind>(kind: K, entry: T4SlotEntryMap[K]): (() => void) => {
    const store = stores[kind];
    if (store.has(entry.id)) {
      throw new Error(`Duplicate T4 ${kind} slot id '${entry.id}'.`);
    }
    if (kind === "workspace-panel") {
      const panel = entry as T4WorkspacePanelSlot;
      for (const existing of stores["workspace-panel"].values()) {
        if (existing.entry.kind === panel.kind) {
          throw new Error(
            `Duplicate T4 workspace-panel kind '${panel.kind}' (already owned by '${existing.entry.id}').`,
          );
        }
      }
    }
    if (kind === "settings-tab") {
      const tab = entry as T4SettingsTabSlot;
      for (const existing of stores["settings-tab"].values()) {
        if (existing.entry.path === tab.path) {
          throw new Error(
            `Duplicate T4 settings-tab path '${tab.path}' (already owned by '${existing.entry.id}').`,
          );
        }
      }
    }
    sequence += 1;
    store.set(entry.id, { entry, sequence });
    notify();

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (store.delete(entry.id)) {
        notify();
      }
    };
  };

  const get = <K extends T4SlotKind>(kind: K, id: string): T4SlotEntryMap[K] | undefined =>
    stores[kind].get(id)?.entry;

  const list = <K extends T4SlotKind>(kind: K): ReadonlyArray<T4SlotEntryMap[K]> =>
    sortEntries(stores[kind].values());

  return {
    register,
    get,
    list,
    listVisibleWorkspacePanels: (context) =>
      list("workspace-panel").filter((slot) => slot.isVisible?.(context) ?? true),
    findWorkspacePanelByKind: (panelKind) =>
      list("workspace-panel").find((slot) => slot.kind === panelKind),
    listSidebarSections: (placement, context) =>
      list("sidebar-section").filter(
        (slot) => slot.placement === placement && (slot.isVisible?.(context) ?? true),
      ),
    listSettingsTabs: (group) =>
      list("settings-tab").filter(
        (slot) => (group === undefined || slot.group === group) && (slot.isVisible?.() ?? true),
      ),
    findSettingsTabByPath: (path) => list("settings-tab").find((slot) => slot.path === path),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion: () => version,
  };
}

/** Shared registry for T4-only web workspace panels, sidebar sections, and settings tabs. */
export const t4ExtensionSlots = createT4ExtensionSlotRegistry();
