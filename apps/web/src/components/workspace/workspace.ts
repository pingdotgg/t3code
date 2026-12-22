import * as Schema from "effect/Schema";
import { create } from "zustand";
import { useLocalStorage } from "~/hooks/useLocalStorage";

const Layout = Schema.Struct({
  tabs: Schema.Array(Schema.String),
  active: Schema.NullOr(Schema.String),
  secondary: Schema.NullOr(Schema.String),
  explorer: Schema.Boolean,
  agent: Schema.Boolean,
});
export type Layout = typeof Layout.Type;
const initial: Layout = { tabs: [], active: null, secondary: null, explorer: true, agent: false };

export function workspaceKey(environmentId: string, cwd: string) {
  return "sanu.workspace." + JSON.stringify([environmentId, cwd]);
}

export function openTab(layout: Layout, path: string): Layout {
  return {
    ...layout,
    tabs: layout.tabs.includes(path) ? layout.tabs : [...layout.tabs, path],
    secondary: path === layout.secondary ? layout.active : layout.secondary,
    active: path,
  };
}

export function closeTab(layout: Layout, path: string): Layout {
  const tabs = layout.tabs.filter((item) => item !== path);
  const active =
    layout.active === path
      ? (tabs.findLast((item) => item !== layout.secondary) ?? tabs[0] ?? null)
      : layout.active;
  return {
    ...layout,
    tabs,
    active,
    secondary: layout.secondary === path || layout.secondary === active ? null : layout.secondary,
  };
}

export const useWorkspaceMode = create<{
  enabled: boolean;
  mounted: {
    threadKey: string;
    open: (path: string, line: number | null) => void;
    exitFocus: (() => void) | null;
    explorerVisible: boolean;
    toggleExplorer: () => void;
    toggleAgent: () => void;
  } | null;
  reference: { key: string; file: File } | null;
}>(() => ({ enabled: false, mounted: null, reference: null }));

export function useWorkspaceLayout(key: string) {
  const [layout, update] = useLocalStorage(key, initial, Layout);
  return { layout, update };
}
