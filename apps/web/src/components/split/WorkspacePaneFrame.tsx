import { T, useGT } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowLeftToLineIcon,
  ArrowRightIcon,
  EllipsisIcon,
  GripVerticalIcon,
  Maximize2Icon,
  Minimize2Icon,
  XIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import {
  canPaneGoBack,
  canPaneGoForward,
  paneCurrentTarget,
  isMainSplitLayout,
  type WorkspacePane,
} from "../../splitViewStore";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PaneContentRenderer } from "./PaneContentRenderer";
import { PaneTargetIcon, usePaneTargetTitle } from "./paneDisplay";
import type { PaneTarget } from "./paneTargets";
import { SplitViewButton } from "./SplitViewButton";
import { useSplitViewStoreApi, WorkspacePaneContext } from "./splitViewContext";
import { splitDragSourceProps } from "./useSplitDrag";

function OverflowPaneMenuItem({
  pane,
  onSelect,
}: {
  readonly pane: WorkspacePane;
  readonly onSelect: () => void;
}) {
  const target = paneCurrentTarget(pane);
  const title = usePaneTargetTitle(target ?? { kind: "settings", section: "general" });
  if (target === null) return null;
  return (
    <MenuItem onClick={onSelect}>
      <PaneTargetIcon target={target} />
      <span className="truncate">{title}</span>
    </MenuItem>
  );
}

/**
 * Hosts a single WorkspacePane with its unified header chrome (focus stripe, drag grip,
 * per-pane back/forward history, overflow chip, maximize/restore, pane actions menu, close),
 * workspace focus landmark, and PaneContentRenderer.
 */
export function WorkspacePaneFrame({
  pane,
  paneIndex,
  totalPanes,
  visiblePaneCount,
  isFocused,
  isMaximized,
  isPrimaryCodePane,
  showChrome,
  lastColumn,
  canMoveLeft,
  canMoveRight,
  overflowPanes,
  background,
  customBody,
  onFocus,
  onNavigateInPane,
  onGoBack,
  onGoForward,
  onClose,
  onToggleMaximize,
  onSwapWithPrimary,
  onMoveLeft,
  onMoveRight,
  onBalanceAll,
  onCloseOthers,
  onSelectOverflowPane,
}: {
  readonly pane: WorkspacePane;
  readonly paneIndex: number;
  readonly totalPanes: number;
  readonly visiblePaneCount: number;
  readonly isFocused: boolean;
  readonly isMaximized: boolean;
  readonly isPrimaryCodePane: boolean;
  readonly showChrome: boolean;
  readonly lastColumn: boolean;
  readonly canMoveLeft: boolean;
  readonly canMoveRight: boolean;
  readonly overflowPanes: ReadonlyArray<WorkspacePane>;
  readonly background: boolean;
  readonly customBody?: ReactNode;
  readonly onFocus: () => void;
  readonly onNavigateInPane: (target: PaneTarget) => void;
  readonly onGoBack: () => void;
  readonly onGoForward: () => void;
  readonly onClose: () => void;
  readonly onToggleMaximize: () => void;
  readonly onSwapWithPrimary: () => void;
  readonly onMoveLeft: () => void;
  readonly onMoveRight: () => void;
  readonly onBalanceAll: () => void;
  readonly onCloseOthers: () => void;
  readonly onSelectOverflowPane: (paneId: string) => void;
}) {
  const gt = useGT();
  const target = paneCurrentTarget(pane);
  const title = usePaneTargetTitle(target ?? { kind: "settings", section: "general" });
  // Dragging measures and changes the main window's layout, so a thread pop-out's panes stay put.
  const draggable = isMainSplitLayout(useSplitViewStoreApi());
  if (target === null) return null;

  const isSplit = totalPanes > 1;
  const isSecondaryCodePane = target.kind === "thread" && !isPrimaryCodePane;
  const canBack = canPaneGoBack(pane);
  const canForward = canPaneGoForward(pane);
  const areaLabel =
    visiblePaneCount > 1
      ? gt`${{ title }} (Pane ${{ number: paneIndex + 1 }} of ${{ total: visiblePaneCount }})`
      : title;
  const areaProps = workspaceAreaProps(`pane-${pane.id}`, paneIndex + 1, areaLabel);

  const paneContext = {
    paneId: pane.id,
    isFocused,
    isSplit,
    isPrimaryPane: paneIndex === 0,
    onNavigateInPane,
    onClosePane: onClose,
    onGoBackInPane: onGoBack,
    canGoBackInPane: canBack,
  };

  return (
    <section
      {...areaProps}
      data-workspace-pane={pane.id}
      data-pane-focused={isFocused ? "true" : "false"}
      data-split-pane-unfocused={!isFocused && visiblePaneCount > 1 ? "true" : undefined}
      data-split-thread-pane={isSecondaryCodePane ? "" : undefined}
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background outline-none"
      onPointerDownCapture={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("[data-pane-no-focus]") !== null
        ) {
          return;
        }
        if (!isFocused) onFocus();
      }}
      onFocusCapture={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest("[data-pane-no-focus]") !== null
        ) {
          return;
        }
        if (!isFocused) onFocus();
      }}
    >
      {showChrome ? (
        <header
          data-workspace-pane-header=""
          className={cn(
            "relative flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1 border-b border-border/60 pr-2 pl-2",
            isElectron && "drag-region",
            isElectron && lastColumn && "wco:pr-(--workspace-native-controls-inset)",
          )}
        >
          {isFocused && visiblePaneCount > 1 ? (
            <span
              aria-hidden
              data-pane-focus-stripe=""
              className="pointer-events-none absolute inset-x-0 top-0 h-0.5 bg-ring"
            />
          ) : null}

          <div className="flex min-w-0 flex-1 items-center gap-1 [-webkit-app-region:no-drag]">
            {draggable ? (
              <span
                role="button"
                tabIndex={-1}
                aria-label={gt`Drag pane ${{ title }}`}
                data-pane-drag-handle=""
                data-pane-no-focus=""
                {...splitDragSourceProps(
                  { kind: "pane", paneId: pane.id, target, title },
                  { requireSidebarExit: false },
                )}
                className="inline-flex size-5 shrink-0 cursor-grab items-center justify-center text-muted-foreground/70 hover:text-foreground active:cursor-grabbing"
              >
                <GripVerticalIcon aria-hidden className="size-3.5" />
              </span>
            ) : null}

            <div className="flex shrink-0 items-center">
              <SharedTooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt`Pane back`}
                    disabled={!canBack}
                    onClick={onGoBack}
                  >
                    <ArrowLeftIcon />
                  </Button>
                }
                label={gt`Back`}
                side="bottom"
              />
              <SharedTooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={gt`Pane forward`}
                    disabled={!canForward}
                    onClick={onGoForward}
                  >
                    <ArrowRightIcon />
                  </Button>
                }
                label={gt`Forward`}
                side="bottom"
              />
            </div>

            <div className="flex min-w-0 flex-1 items-center gap-1.5 pl-0.5">
              <PaneTargetIcon target={target} />
              <h2
                className={cn(
                  "min-w-0 truncate text-sm font-medium",
                  isFocused ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {title}
              </h2>
            </div>

            {isMaximized ? (
              <Button size="xs" variant="secondary" onClick={onToggleMaximize}>
                {gt`${{ number: paneIndex + 1 }} of ${{ total: totalPanes }} panes · Restore`}
              </Button>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
            {lastColumn && overflowPanes.length > 0 ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="xs"
                      variant="secondary"
                      aria-label={gt`${{ count: overflowPanes.length }} hidden panes`}
                    />
                  }
                >
                  +{overflowPanes.length}
                </MenuTrigger>
                <MenuPopup align="end">
                  {overflowPanes.map((hiddenPane) => (
                    <OverflowPaneMenuItem
                      key={hiddenPane.id}
                      pane={hiddenPane}
                      onSelect={() => onSelectOverflowPane(hiddenPane.id)}
                    />
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}

            <SplitViewButton anchorPaneId={pane.id} />

            {paneIndex > 0 ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    data-pane-no-focus=""
                    aria-label={gt`Move to main view`}
                    onClick={onSwapWithPrimary}
                  >
                    <ArrowLeftToLineIcon />
                  </Button>
                }
                label={gt`Move to main view`}
                side="bottom"
              />
            ) : null}

            <SharedTooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={isMaximized ? gt`Restore split pane` : gt`Maximize split pane`}
                  onClick={onToggleMaximize}
                >
                  {isMaximized ? <Minimize2Icon /> : <Maximize2Icon />}
                </Button>
              }
              label={isMaximized ? gt`Restore split pane` : gt`Maximize split pane`}
              side="bottom"
            />

            <Menu>
              <MenuTrigger
                render={
                  <Button variant="ghost" size="icon-xs" aria-label={gt`Pane options`}>
                    <EllipsisIcon />
                  </Button>
                }
              />
              <MenuPopup align="end">
                <MenuItem disabled={!canMoveLeft} onClick={onMoveLeft}>
                  <T>Move left</T>
                </MenuItem>
                <MenuItem disabled={!canMoveRight} onClick={onMoveRight}>
                  <T>Move right</T>
                </MenuItem>
                {paneIndex > 0 ? (
                  <MenuItem onClick={onSwapWithPrimary}>
                    <T>Swap with primary</T>
                  </MenuItem>
                ) : null}
                <MenuSeparator />
                <MenuItem onClick={onBalanceAll}>
                  <T>Balance sizes</T>
                </MenuItem>
                <MenuItem onClick={onCloseOthers}>
                  <T>Close other panes</T>
                </MenuItem>
              </MenuPopup>
            </Menu>

            <SharedTooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  data-pane-no-focus=""
                  aria-label={gt`Close split pane`}
                  onClick={onClose}
                >
                  <XIcon />
                </Button>
              }
              label={gt`Close split pane`}
              side="bottom"
            />
          </div>
        </header>
      ) : null}

      <WorkspacePaneContext value={paneContext}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {customBody !== undefined ? (
            customBody
          ) : (
            <PaneContentRenderer
              target={target}
              isSplit={isSplit}
              background={background}
              onNavigateInPane={onNavigateInPane}
              onGoBack={onGoBack}
              canGoBack={canBack}
              onClose={onClose}
            />
          )}
        </div>
      </WorkspacePaneContext>
    </section>
  );
}
