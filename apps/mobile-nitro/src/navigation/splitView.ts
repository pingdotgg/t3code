import { createContext, type ReactNode, useContext, useLayoutEffect } from "react";
import { type SplitView, SplitViewContext, useRoute } from "nitro-ui-navigation";

import type { SplitRole } from "./splitView.logic.ts";

export {
  autoRevealInspectorVisibility,
  clearTabSplitLayout,
  closeInspectorVisibility,
  EMPTY_INSPECTOR_VISIBILITY_STATE,
  EMPTY_MOUNTED_INSPECTOR_STATE,
  FILE_INSPECTOR_MIN_VIEWPORT_WIDTH,
  getTabSplitController,
  getTabSplitLayout,
  openInspectorVisibility,
  reconcileInspectorVisibility,
  reconcileMountedInspectorPanes,
  registerTabSplitController,
  reportTabSplitLayout,
  selectSplitDetail,
  shouldAutoRevealInspector,
  shouldHideComposeTabBar,
  subscribeTabSplitLayout,
  supportsInspectorColumn,
  unregisterTabSplitController,
  type InspectorVisibilityState,
  type MountedInspectorState,
  type SplitRole,
  type TabSplitController,
  type TabSplitLayoutState,
} from "./splitView.logic.ts";

export interface InspectorPaneSpec {
  readonly key: string;
  readonly title: string;
  /** Whether the inspector column's native navigation bar shows for this pane. Defaults to `true`. */
  readonly headerShown?: boolean;
  /** A new value draws the pane again after it failed. Defaults to the route's parameters. */
  readonly resetKey?: string;
  readonly render: () => ReactNode;
}

export interface SplitInspectorConfig {
  /** Active pane key (must match one of `panes`). */
  readonly active: string;
  readonly panes: ReadonlyArray<InspectorPaneSpec>;
  /**
   * Auto-opens the inspector the first time this key registers on an expanded split for this route
   * (e.g. Review changes or PR diff opening its changed-files pane once per route). Leaving the
   * route closes the inspector, even one that was already open when it was pushed.
   */
  readonly revealKey?: string;
  /**
   * Optional revision token bumped when the active pane's rendered closure props change while the
   * inspector is visible, so unrelated detail re-renders (e.g. streaming tokens) never re-render
   * the enclosing split navigator.
   */
  readonly revision?: string | number;
}

export interface SplitInspectorRegistry {
  readonly sync: (routeKey: string, config: SplitInspectorConfig | null) => void;
  readonly unregister: (routeKey: string) => void;
}

export interface InspectorPaneHandle {
  readonly active: boolean;
  readonly presentedInSheet: boolean;
  readonly close: () => void;
  /**
   * When presented in a bottom sheet, closes the sheet first and runs `then` on the next frame so
   * modal/card presentations never race sheet dismissal; when docked as a 3rd column, runs `then`
   * immediately while keeping the inspector open.
   */
  readonly closeAndRun: (then: () => void) => void;
}

export const SplitRoleContext = createContext<SplitRole | null>(null);
export const SplitInspectorRegistryContext = createContext<SplitInspectorRegistry | null>(null);
export const InspectorPaneContext = createContext<InspectorPaneHandle | null>(null);
export const InspectorColumnSupportedContext = createContext<boolean>(false);

/** Reads the enclosing split navigator's layout without throwing outside a split navigator. */
export function useOptionalSplitView(): SplitView | null {
  return useContext(SplitViewContext) ?? null;
}

/** Reads whether this screen is rendered in the sidebar, detail column, inspector, or sheet. */
export function useSplitRole(): SplitRole | null {
  return useContext(SplitRoleContext);
}

/** Whether the enclosing split navigator currently shows sidebar and detail side by side. */
export function useIsSplitExpanded(): boolean {
  const split = useOptionalSplitView();
  return split !== null && !split.isCollapsed;
}

/**
 * Whether this screen can open content in the split navigator's side-by-side 3rd Inspector column.
 * True on wide expanded viewports (>= 820pt: iPad, iPhone Duo unfolded landscape); false on compact
 * phones, narrow unfolded poses (e.g. Duo unfolded portrait), and inside sheets/inspectors.
 */
export function useCanUseSplitInspector(): boolean {
  const split = useOptionalSplitView();
  const role = useSplitRole();
  const columnSupported = useContext(InspectorColumnSupportedContext);
  if (split === null || role === "sheet" || role === "inspector" || role === "sidebar") {
    return false;
  }
  return columnSupported;
}

/**
 * Whether this screen can present inspector panes (either in the side-by-side 3rd column on wide
 * viewports or in a native bottom sheet on narrow/compact viewports, matching apps/mobile's
 * WorkspaceInspectorSheet).
 */
export function useCanUseInspectorSheet(): boolean {
  const split = useOptionalSplitView();
  const role = useSplitRole();
  if (split === null || role === "sheet" || role === "inspector" || role === "sidebar") {
    return false;
  }
  return true;
}

/** Reads the active inspector pane handle when rendered inside the native Inspector column. */
export function useInspectorPane(): InspectorPaneHandle | null {
  return useContext(InspectorPaneContext);
}

/**
 * Registers inspector panes for the enclosing detail route with the native split navigator.
 * Render only when `useCanUseSplitInspector()` is true so compact phones incur zero overhead.
 */
export function SplitInspector(props: { readonly config: SplitInspectorConfig | null }) {
  const registry = useContext(SplitInspectorRegistryContext);
  const route = useRoute();

  useLayoutEffect(() => {
    registry?.sync(route.key, props.config);
  });

  useLayoutEffect(
    () => () => {
      registry?.unregister(route.key);
    },
    [registry, route.key],
  );

  return null;
}
