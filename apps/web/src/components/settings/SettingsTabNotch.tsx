import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import { isElectron } from "../../env";
import {
  closeLayoutTabOnMiddleClick,
  LAYOUT_TAB_ICON_CLASS,
  LAYOUT_TAB_SLOT_CLASS,
  LayoutPaneTab,
  LayoutNewTabButton,
  LayoutPaneTabStrip,
  LayoutTabCloseButton,
  showLayoutTabMenu,
  useLayoutPaneSiblingTabs,
} from "../../layout/PaneTabs";
import { beginLayoutTabDrag } from "../../layout/layoutDrag";
import { useLayoutPane } from "../../layout/layoutPaneContext";
import { handlePaneTabClick, useIsLayoutTabSelected } from "../../layout/paneTabSelection";
import { cn } from "../../lib/utils";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { PANE_TAB_CLASS, PaneNotch } from "../PaneNotch";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

/** Utility pages share this tab chrome. */
export function SettingsTabNotch({
  icon,
  children,
  title,
}: {
  icon: ReactNode;
  children: ReactNode;
  title?: string;
}) {
  const gt = useGT();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { tabId, paneId } = useLayoutPane();
  const selected = useIsLayoutTabSelected(paneId, tabId);
  const siblingTabs = useLayoutPaneSiblingTabs();
  return (
    <PaneNotch>
      <LayoutPaneTabStrip>
        {siblingTabs.before.map((tab) => (
          <LayoutPaneTab key={tab.id} tab={tab} />
        ))}
        <span className={LAYOUT_TAB_SLOT_CLASS}>
          {/* Uncapped, unlike a chat tab: its breadcrumb filters use the header's free room. */}
          <div
            className={cn(PANE_TAB_CLASS, "max-w-none cursor-pointer select-none")}
            data-layout-pane-tab={tabId ?? undefined}
            data-selected-tab={selected ? "" : undefined}
            data-layout-settings-tab=""
            onClick={(event) => {
              if (tabId !== null) handlePaneTabClick(event, tabId, { active: true });
            }}
            onPointerDown={tabId === null ? undefined : (event) => beginLayoutTabDrag(event, tabId)}
            onAuxClick={(event) => {
              if (tabId !== null) closeLayoutTabOnMiddleClick(event, tabId);
            }}
            onMouseDown={(event) => {
              // Keep the browser's middle-click autoscroll from starting.
              if (event.button === 1) event.preventDefault();
            }}
            onContextMenu={(event) => {
              if (tabId === null) return;
              event.preventDefault();
              void showLayoutTabMenu(
                tabId,
                { x: event.clientX, y: event.clientY },
                keybindings,
                undefined,
                contextMenuSourceOf(event),
              );
            }}
          >
            <span className={LAYOUT_TAB_ICON_CLASS}>{icon}</span>
            {children}
          </div>
          {tabId !== null ? (
            <LayoutTabCloseButton tabId={tabId} title={title ?? gt`Settings`} />
          ) : null}
        </span>
        {siblingTabs.after.map((tab) => (
          <LayoutPaneTab key={tab.id} tab={tab} />
        ))}
      </LayoutPaneTabStrip>
      <LayoutNewTabButton tabId={tabId} />
    </PaneNotch>
  );
}

/**
 * The Settings pane's header row, laid out like a chat pane's: only the pane
 * at the window's top-left makes room for the collapsed sidebar's controls,
 * and only the one at its top-right for the window's caption buttons, unless
 * `trailingEdge` says a panel beside the header holds that corner.
 */
export function SettingsPaneHeader({
  trailingEdge: trailingEdgeOverride,
  transparent = false,
  navLabel,
  className,
  children,
}: {
  trailingEdge?: boolean | undefined;
  transparent?: boolean;
  /** Names the row a navigation landmark, as main's page breadcrumbs were. */
  navLabel?: string | undefined;
  className?: string;
  children: ReactNode;
}) {
  const pane = useLayoutPane();
  const { leadingEdge } = pane;
  const trailingEdge = trailingEdgeOverride ?? pane.trailingEdge;
  return (
    <WorkspacePageHeader
      electron={isElectron}
      reserveNativeControls={isElectron && trailingEdge}
      collapsedSidebarInset={leadingEdge}
      className={cn("relative z-10 md:pl-0", className)}
      data-pane-header=""
      data-floating-pane-header={transparent ? undefined : ""}
    >
      {navLabel ? (
        <nav aria-label={navLabel} className="flex w-full min-w-0 items-center gap-3 self-stretch">
          {children}
        </nav>
      ) : (
        <div className="flex w-full min-w-0 items-center gap-3 self-stretch">{children}</div>
      )}
    </WorkspacePageHeader>
  );
}
