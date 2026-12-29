import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useLocation, useRouter } from "@tanstack/react-router";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";

import { useMediaQuery } from "../../hooks/useMediaQuery";
import { observeResize } from "../../lib/observeResize";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import {
  configureSplitViewPersistence,
  countSplitPanes,
  findPaneByTargetKey,
  findPaneLocation,
  fittingColumnCount,
  flattenSplitPanes,
  MIN_CODE_WITH_RIGHT_PANEL_WIDTH_PX,
  MIN_PANE_HEIGHT_PX,
  normalizeRatios,
  paneCurrentTarget,
  resizeRatios,
  selectFocusedPane,
  useSplitViewStore,
  type SplitColumn,
  type WorkspacePane,
} from "../../splitViewStore";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { isAppModalPage } from "../sidebar/mainAppLocation";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { SidebarInset } from "../ui/sidebar";
import { hrefToPaneTarget, paneTargetKey, paneTargetToHref, type PaneTarget } from "./paneTargets";
import { PaneSwitcherStrip } from "./PaneSwitcherStrip";
import { SplitDropOverlay } from "./SplitDropOverlay";
import { SplitPaneDivider } from "./SplitPaneDivider";
import { WorkspacePaneFrame } from "./WorkspacePaneFrame";

function buildRouteHref(pathname: string, searchStr: string): string {
  return searchStr ? `${pathname}${searchStr}` : pathname;
}

/**
 * Universal multi-pane workspace host mounted in `_chat.tsx`.
 * Renders columns x 1..2 stacked rows on wide viewports (>= 1024px), collapses to a single
 * >= 420px pane + PaneSwitcherStrip at intermediate widths (768-1023px), and hides split chrome
 * below 768px while preserving all open panes in `useSplitViewStore`.
 */
export function WorkspaceSplitHost({
  background = false,
  renderPaneBody,
}: {
  readonly background?: boolean;
  readonly renderPaneBody?: (target: PaneTarget, pane: WorkspacePane) => ReactNode | undefined;
}) {
  const router = useRouter();
  const location = useLocation();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const relayEnvironmentId = useTeamRelayChatEnvironmentId();
  const defaultEnvironmentId = relayEnvironmentId ?? primaryEnvironmentId;

  const isWide = useMediaQuery("lg");
  const isAtLeastTablet = useMediaQuery("md");
  const isIntermediate = !isWide && isAtLeastTablet;
  const isNarrow = !isAtLeastTablet;

  const columns = useSplitViewStore((state) => state.columns);
  const storedColumnRatios = useSplitViewStore((state) => state.columnRatios);
  const focusedPaneId = useSplitViewStore((state) => state.focusedPaneId);
  const maximizedPaneId = useSplitViewStore((state) => state.maximizedPaneId);

  const [hostElement, setHostElement] = useState<HTMLDivElement | null>(null);
  const [hostSize, setHostSize] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures workspace dimensions to clamp visible columns/rows without crushing panes
  useEffect(() => {
    if (hostElement === null) return;
    return observeResize(hostElement, (entries) => {
      const rect = entries.at(-1)?.contentRect;
      if (rect) {
        setHostSize((current) =>
          current !== null &&
          Math.abs(current.width - rect.width) < 1 &&
          Math.abs(current.height - rect.height) < 1
            ? current
            : { width: rect.width, height: rect.height },
        );
      }
    });
  }, [hostElement]);

  // Switch per-environment persistence scope only when the connected primary environment changes.
  const previousEnvScopeRef = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scopes split-view persistence per connected environment on environment switch
  useEffect(() => {
    if (primaryEnvironmentId === null) return;
    const scopeKey = `env:${primaryEnvironmentId}`;
    if (previousEnvScopeRef.current === null) {
      previousEnvScopeRef.current = scopeKey;
      // Only hydrate scoped storage if the store hasn't already been populated (e.g. cold boot).
      if (useSplitViewStore.getState().columns.length === 0) {
        const routeHref = buildRouteHref(location.pathname, location.searchStr);
        const primaryTarget = hrefToPaneTarget(routeHref, { defaultEnvironmentId });
        configureSplitViewPersistence({ environmentScopeKey: scopeKey, primaryTarget });
      }
      return;
    }
    if (previousEnvScopeRef.current !== scopeKey) {
      previousEnvScopeRef.current = scopeKey;
      configureSplitViewPersistence({ environmentScopeKey: scopeKey });
    }
  }, [defaultEnvironmentId, location.pathname, location.searchStr, primaryEnvironmentId]);

  const routeHref = buildRouteHref(location.pathname, location.searchStr);
  const lastSyncedHrefRef = useRef<string | null>(null);
  const selfNavigatingCountRef = useRef(0);

  // Direction 1: External router navigation -> focused pane (or focus existing pane).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes external router navigations into the focused split pane
  useEffect(() => {
    if (selfNavigatingCountRef.current > 0) return;
    const store = useSplitViewStore.getState();
    // Cold restart on `/` with stored panes restores the focused pane's canonical URL once.
    if (location.pathname === "/" && store.hydratedFromStorage && store.columns.length > 0) {
      const focused = selectFocusedPane(store);
      const focusedTarget = focused ? paneCurrentTarget(focused) : null;
      if (focusedTarget) {
        const targetHref = paneTargetToHref(focusedTarget);
        lastSyncedHrefRef.current = targetHref;
        useSplitViewStore.setState({ hydratedFromStorage: false });
        selfNavigatingCountRef.current += 1;
        void router.navigate({ href: targetHref, replace: true }).finally(() => {
          selfNavigatingCountRef.current = Math.max(0, selfNavigatingCountRef.current - 1);
        });
      }
      return;
    }

    const parsedTarget = hrefToPaneTarget(routeHref, { defaultEnvironmentId });
    if (parsedTarget === null) return;

    // Normal modal opens (Settings / Usage) leave the underlying split layout untouched unless
    // that target is explicitly mounted as a split pane.
    if (
      isAppModalPage(location.pathname) &&
      findPaneByTargetKey(store.columns, paneTargetKey(parsedTarget)) === null
    ) {
      return;
    }

    const canonicalRouteHref = paneTargetToHref(parsedTarget);
    if (canonicalRouteHref === lastSyncedHrefRef.current) return;

    const focused = selectFocusedPane(store);
    const focusedTarget = focused ? paneCurrentTarget(focused) : null;
    if (focusedTarget && paneTargetToHref(focusedTarget) === canonicalRouteHref) {
      lastSyncedHrefRef.current = canonicalRouteHref;
      return;
    }

    lastSyncedHrefRef.current = canonicalRouteHref;
    store.syncFromRoute(parsedTarget);
  }, [defaultEnvironmentId, location.pathname, routeHref, router]);

  const allPanes = flattenSplitPanes(columns);
  const totalPanes = countSplitPanes(columns);
  const focusedPane = selectFocusedPane({ columns, focusedPaneId });
  const focusedTarget = focusedPane ? paneCurrentTarget(focusedPane) : null;
  const focusedTargetHref = focusedTarget ? paneTargetToHref(focusedTarget) : null;

  // In single-pane mode, never render a stale prior-route target for one frame before the
  // route->store effect commits, or a stale missing draft/thread would mount and redirect to `/`.
  const parsedRouteTarget =
    location.pathname === "/" ? null : hrefToPaneTarget(routeHref, { defaultEnvironmentId });
  const isUnsplitModalRoute =
    parsedRouteTarget !== null &&
    isAppModalPage(location.pathname) &&
    findPaneByTargetKey(columns, paneTargetKey(parsedRouteTarget)) === null;
  const renderColumns: ReadonlyArray<SplitColumn> =
    totalPanes === 1 &&
    parsedRouteTarget !== null &&
    !isUnsplitModalRoute &&
    focusedTargetHref !== paneTargetToHref(parsedRouteTarget) &&
    columns[0]?.panes[0] !== undefined
      ? [
          {
            ...columns[0],
            panes: [
              {
                ...columns[0].panes[0],
                history: [{ target: parsedRouteTarget, visitedAt: 0 }],
                historyIndex: 0,
              },
            ],
          },
        ]
      : columns;

  // Direction 2: Focused pane change / per-pane navigation -> router URL (`replace: true`).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps browser URL synced to the focused pane's canonical route
  useEffect(() => {
    if (background || focusedTargetHref === null) return;
    // The address turns to Settings a commit before the page does. Over a page no pane shows, this
    // host first mounts in that commit, and would put its own pane's address back.
    if (isUnsplitModalRoute) return;
    // Direction 1 above may have just synced the route into the store during the same commit,
    // making the render-time `focusedTargetHref` stale; bail out if live store already moved.
    const liveFocused = selectFocusedPane(useSplitViewStore.getState());
    const liveFocusedTarget = liveFocused ? paneCurrentTarget(liveFocused) : null;
    const liveFocusedHref = liveFocusedTarget ? paneTargetToHref(liveFocusedTarget) : null;
    if (liveFocusedHref !== focusedTargetHref) return;
    if (focusedTargetHref === lastSyncedHrefRef.current) return;
    const currentParsed = hrefToPaneTarget(routeHref, { defaultEnvironmentId });
    const currentCanonical = currentParsed ? paneTargetToHref(currentParsed) : routeHref;
    if (focusedTargetHref === currentCanonical) {
      lastSyncedHrefRef.current = focusedTargetHref;
      return;
    }
    lastSyncedHrefRef.current = focusedTargetHref;
    selfNavigatingCountRef.current += 1;
    void router.navigate({ href: focusedTargetHref, replace: true }).finally(() => {
      selfNavigatingCountRef.current = Math.max(0, selfNavigatingCountRef.current - 1);
    });
  }, [background, defaultEnvironmentId, focusedTargetHref, isUnsplitModalRoute, routeHref, router]);

  // The first Code thread pane's right panel decides how many columns fit.
  const primaryCodePaneId =
    allPanes.find((pane) => paneCurrentTarget(pane)?.kind === "thread")?.id ?? null;

  const primaryCodeTarget =
    primaryCodePaneId === null
      ? null
      : paneCurrentTarget(allPanes.find((pane) => pane.id === primaryCodePaneId)!);
  const primaryCodeThreadRef =
    primaryCodeTarget?.kind === "thread"
      ? scopeThreadRef(primaryCodeTarget.environmentId, primaryCodeTarget.threadId)
      : null;
  const primaryRightPanelOpen = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, primaryCodeThreadRef).isOpen,
  );

  // Enforce right-panel width budget: collapse non-focused Code right panels when width < 2 * 760px.
  const byThreadKey = useRightPanelStore((state) => state.byThreadKey);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- enforces the single expanded Code right panel budget on constrained split widths
  useEffect(() => {
    if (
      !isWide ||
      totalPanes < 2 ||
      hostSize === null ||
      hostSize.width >= MIN_CODE_WITH_RIGHT_PANEL_WIDTH_PX * 2
    ) {
      return;
    }
    const openCodeThreadRefs = allPanes.flatMap((pane) => {
      const target = paneCurrentTarget(pane);
      if (target?.kind !== "thread") return [];
      const ref = scopeThreadRef(target.environmentId, target.threadId);
      const panel = selectThreadRightPanelState(byThreadKey, ref);
      return panel.isOpen ? [{ paneId: pane.id, ref }] : [];
    });
    if (openCodeThreadRefs.length <= 1) return;
    for (const entry of openCodeThreadRefs) {
      if (entry.paneId !== focusedPaneId) {
        useRightPanelStore.getState().close(entry.ref);
      }
    }
  }, [allPanes, byThreadKey, focusedPaneId, hostSize, isWide, totalPanes]);

  const columnDragStart = useRef<number[]>([]);
  const rowDragStart = useRef<Map<string, number[]>>(new Map());

  // Determine which columns & panes are visible for the current viewport and maximize state.
  let visibleColumns: ReadonlyArray<SplitColumn> = renderColumns;
  let overflowPanes: ReadonlyArray<WorkspacePane> = [];
  const activeMaximizedPane =
    isWide && maximizedPaneId !== null
      ? (findPaneLocation(renderColumns, maximizedPaneId)?.pane ?? null)
      : null;

  if (activeMaximizedPane !== null) {
    visibleColumns = [
      { id: `max:${activeMaximizedPane.id}`, panes: [activeMaximizedPane], rowRatios: [] },
    ];
    overflowPanes = [];
  } else if (isIntermediate || isNarrow) {
    const renderFocusedPane = selectFocusedPane({ columns: renderColumns, focusedPaneId });
    visibleColumns = renderFocusedPane
      ? [{ id: `single:${renderFocusedPane.id}`, panes: [renderFocusedPane], rowRatios: [] }]
      : [];
    overflowPanes = [];
  } else if (renderColumns.length > 1) {
    const maxCols = fittingColumnCount(
      hostSize?.width ?? null,
      renderColumns.length,
      primaryRightPanelOpen,
    );
    if (maxCols < renderColumns.length) {
      const focusedLoc = findPaneLocation(renderColumns, focusedPaneId);
      const focusedColIdx = focusedLoc?.columnIndex ?? 0;
      const start = Math.max(0, Math.min(focusedColIdx, renderColumns.length - maxCols));
      const end = start + maxCols;
      visibleColumns = renderColumns.slice(start, end);
      const hiddenCols = [...renderColumns.slice(0, start), ...renderColumns.slice(end)];
      overflowPanes = flattenSplitPanes(hiddenCols);
    }
  }

  const visiblePanes = flattenSplitPanes(visibleColumns);
  const canStackVertically = hostSize === null || hostSize.height >= MIN_PANE_HEIGHT_PX * 2;
  const splitRatios = normalizeRatios(storedColumnRatios, visibleColumns.length);
  const splitActive = isWide && visiblePanes.length > 1;
  const showPaneChrome = !isNarrow && (totalPanes > 1 || activeMaximizedPane !== null);

  return (
    <SidebarInset
      className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh"
      inert={background}
    >
      <div
        ref={setHostElement}
        data-workspace-split-host=""
        data-split-view-row={splitActive || undefined}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
      >
        {isIntermediate && totalPanes > 1 ? (
          <PaneSwitcherStrip
            panes={allPanes}
            focusedPaneId={focusedPane?.id ?? ""}
            onFocusPane={(paneId) =>
              useSplitViewStore.getState().focusPane(paneId, { announce: true })
            }
            onClosePane={(paneId) => useSplitViewStore.getState().closePane(paneId)}
          />
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {visibleColumns.map((column, colIndex) => {
            const columnPanes =
              column.panes.length > 1 && !canStackVertically
                ? [column.panes.find((pane) => pane.id === focusedPaneId) ?? column.panes[0]!]
                : column.panes;
            const rowRatios = normalizeRatios(column.rowRatios, columnPanes.length);
            const isLastColumn = colIndex === visibleColumns.length - 1;
            const realColumnIndex = columns.findIndex((candidate) => candidate.id === column.id);

            return (
              <Fragment key={column.id}>
                {colIndex > 0 ? (
                  <SplitPaneDivider
                    orientation="vertical"
                    valueNow={splitRatios.slice(0, colIndex).reduce((sum, ratio) => sum + ratio, 0)}
                    onResizeStart={() => {
                      columnDragStart.current = splitRatios;
                    }}
                    onResize={(delta) =>
                      useSplitViewStore
                        .getState()
                        .setColumnRatios(resizeRatios(columnDragStart.current, colIndex - 1, delta))
                    }
                    onStep={(delta) =>
                      useSplitViewStore
                        .getState()
                        .setColumnRatios(resizeRatios(splitRatios, colIndex - 1, delta))
                    }
                    onReset={() => useSplitViewStore.getState().setColumnRatios([])}
                  />
                ) : null}

                <div
                  data-split-column={column.id}
                  className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                  style={{
                    flex: visibleColumns.length > 1 ? `${splitRatios[colIndex]} 1 0px` : "1 1 0px",
                  }}
                >
                  {columnPanes.map((pane, rowIndex) => {
                    const target = paneCurrentTarget(pane);
                    const loc = findPaneLocation(columns, pane.id);
                    const paneIndex = loc?.paneIndex ?? colIndex;
                    const customBody =
                      target && renderPaneBody ? renderPaneBody(target, pane) : undefined;

                    return (
                      <Fragment key={pane.id}>
                        {rowIndex > 0 ? (
                          <SplitPaneDivider
                            orientation="horizontal"
                            valueNow={rowRatios
                              .slice(0, rowIndex)
                              .reduce((sum, ratio) => sum + ratio, 0)}
                            onResizeStart={() => {
                              rowDragStart.current.set(column.id, rowRatios);
                            }}
                            onResize={(delta) => {
                              const base = rowDragStart.current.get(column.id) ?? rowRatios;
                              useSplitViewStore
                                .getState()
                                .setRowRatios(column.id, resizeRatios(base, rowIndex - 1, delta));
                            }}
                            onStep={(delta) =>
                              useSplitViewStore
                                .getState()
                                .setRowRatios(
                                  column.id,
                                  resizeRatios(rowRatios, rowIndex - 1, delta),
                                )
                            }
                            onReset={() => useSplitViewStore.getState().setRowRatios(column.id, [])}
                          />
                        ) : null}

                        <div
                          className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                          style={{
                            flex:
                              columnPanes.length > 1 ? `${rowRatios[rowIndex]} 1 0px` : "1 1 0px",
                          }}
                        >
                          <WorkspacePaneFrame
                            pane={pane}
                            paneIndex={paneIndex}
                            totalPanes={totalPanes}
                            visiblePaneCount={visiblePanes.length}
                            isFocused={pane.id === (focusedPane?.id ?? "")}
                            isMaximized={activeMaximizedPane?.id === pane.id}
                            isPrimaryCodePane={pane.id === primaryCodePaneId}
                            showChrome={showPaneChrome && !isIntermediate}
                            lastColumn={isLastColumn}
                            canMoveLeft={realColumnIndex > 0}
                            canMoveRight={
                              realColumnIndex !== -1 && realColumnIndex < columns.length - 1
                            }
                            overflowPanes={rowIndex === 0 ? overflowPanes : []}
                            background={background}
                            customBody={customBody}
                            onFocus={() => useSplitViewStore.getState().focusPane(pane.id)}
                            onNavigateInPane={(nextTarget) =>
                              useSplitViewStore.getState().navigatePane(pane.id, nextTarget)
                            }
                            onGoBack={() => {
                              useSplitViewStore.getState().goBack(pane.id);
                            }}
                            onGoForward={() => {
                              useSplitViewStore.getState().goForward(pane.id);
                            }}
                            onClose={() => useSplitViewStore.getState().closePane(pane.id)}
                            onToggleMaximize={() =>
                              useSplitViewStore.getState().toggleMaximize(pane.id)
                            }
                            onSwapWithPrimary={() =>
                              useSplitViewStore.getState().swapWithPrimary(pane.id)
                            }
                            onMoveLeft={() => {
                              useSplitViewStore.getState().focusPane(pane.id);
                              useSplitViewStore.getState().shiftFocusedPane("left");
                            }}
                            onMoveRight={() => {
                              useSplitViewStore.getState().focusPane(pane.id);
                              useSplitViewStore.getState().shiftFocusedPane("right");
                            }}
                            onBalanceAll={() => useSplitViewStore.getState().balanceAll()}
                            onCloseOthers={() =>
                              useSplitViewStore.getState().closeOtherPanes(pane.id)
                            }
                            onSelectOverflowPane={(hiddenPaneId) =>
                              useSplitViewStore
                                .getState()
                                .focusPane(hiddenPaneId, { announce: true })
                            }
                          />
                        </div>
                      </Fragment>
                    );
                  })}
                </div>
              </Fragment>
            );
          })}
        </div>
        {isWide ? <SplitDropOverlay hostElement={hostElement} totalPanes={totalPanes} /> : null}
      </div>
    </SidebarInset>
  );
}
