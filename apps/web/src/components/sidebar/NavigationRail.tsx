import { useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";
import { memo, type MouseEvent } from "react";

import { isElectron } from "../../env";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { cn } from "../../lib/utils";
import { SidebarStageBackdrop, useSidebarStageBackdropVariant } from "../SidebarStageBackdrop";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
  useSidebarMobile,
} from "../ui/sidebar";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import {
  SidebarAttentionBadge,
  useSidebarAttention,
  useSidebarAttentionSummary,
} from "./SidebarAttentionBadge";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { useNavigationDestinations, type NavigationDestination } from "./useNavigationDestinations";

function RailDestination({ destination }: { readonly destination: NavigationDestination }) {
  return (
    <SidebarMenuItem>
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-current={destination.isActive ? "page" : undefined}
            aria-label={destination.label}
            isActive={destination.isActive}
            onClick={destination.open}
            size="icon"
          >
            {destination.icon}
          </SidebarMenuButton>
        }
        label={destination.label}
        side="right"
      />
    </SidebarMenuItem>
  );
}

/** Goes back to the chats from any other page; among them, it shows or hides their list. */
function RailThreads({ threadsHidden }: { readonly threadsHidden: boolean }) {
  const gt = useGT();
  const { open, toggleSidebar } = useSidebar();
  const navigateToMainApp = useNavigateToMainApp();
  const isActive = useLocation({ select: ({ pathname }) => !isSidebarUtilityPage(pathname) });
  const attention = useSidebarAttention();
  const summary = useSidebarAttentionSummary(attention);
  // In Settings the sidebar toggle carries the count.
  const showsAttention = !open && !threadsHidden;
  const label = gt`Threads`;
  const handleClick = (event: MouseEvent) => {
    if (isActive) toggleSidebar();
    else void navigateToMainApp({ fromKeyboard: event.detail === 0 });
  };
  return (
    <SidebarMenuItem>
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-current={isActive ? "page" : undefined}
            aria-label={showsAttention && summary ? `${label}. ${summary}` : label}
            isActive={isActive}
            onClick={handleClick}
            size="icon"
          >
            <MessagesSquareIcon />
          </SidebarMenuButton>
        }
        label={
          <>
            {label}
            {showsAttention && summary ? (
              <span className="block text-muted-foreground">{summary}</span>
            ) : null}
          </>
        }
        side="right"
      />
      {showsAttention ? <SidebarAttentionBadge attention={attention} surface="sidebar" /> : null}
    </SidebarMenuItem>
  );
}

/** The app's pages beside the sidebar, in view whether it is open or not. */
export const NavigationRail = memo(function NavigationRail(props: {
  /** Another list stands in the thread list's place. */
  readonly threadsHidden: boolean;
}) {
  // Phones keep these in the sidebar sheet's footer, whatever the setting.
  return useSidebarMobile().hasRail ? <NavigationRailContent {...props} /> : null;
});

function NavigationRailContent({ threadsHidden }: { readonly threadsHidden: boolean }) {
  const gt = useGT();
  const { open } = useSidebar();
  const { pages, settings } = useNavigationDestinations();
  const backdropVariant = useSidebarStageBackdropVariant(useEnvironmentIdentificationMode());
  return (
    <div
      {...workspaceAreaProps("navigation", 0, gt`Navigation`)}
      role="navigation"
      className={cn(
        // Above the sidebar, which slides out from under it. The clear border lets the page card's
        // outline show, and the padding keeps the icons centered.
        "relative z-20 hidden w-(--navigation-rail-width) shrink-0 flex-col items-center gap-4 border-r border-transparent bg-sidebar bg-clip-padding pl-px pb-4 text-sidebar-foreground surface-grain md:flex",
        // The hairline to the list, or to the page once the list is gone. It dissolves
        // toward the top, clear of the macOS buttons and the artwork. A page card has its own edge, so the line gives way to that.
        "after:pointer-events-none after:absolute after:top-0 after:-right-px after:bottom-0 after:w-px after:bg-border/60 after:mask-linear-180 after:mask-linear-from-transparent after:mask-linear-from-0 after:mask-linear-to-black after:mask-linear-to-24 [[data-window-buttons]_&]:after:top-(--window-titlebar-height)",
        backdropVariant && "after:top-(--window-titlebar-height)",
        !open && "[[data-page-style=inset]_&]:after:opacity-0",
        // Without a card the closed window is one sheet: the page's plain color, out to the page itself,
        // or the sidebar's would show through the clear border as a line across the macOS buttons.
        !open &&
          "[[data-page-style=flat]_&]:bg-background [[data-page-style=flat]_&]:bg-clip-border [[data-page-style=flat]_&]:bg-none [[data-page-style=flat]_&]:after:mask-linear-to-48",
        "[[data-panel-animations=true]_&]:transition-colors [[data-panel-animations=true]_&]:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:ease-slide [[data-panel-animations=true]_&]:after:transition-opacity [[data-panel-animations=true]_&]:after:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:after:ease-slide",
        isElectron && "drag-region",
      )}
      data-navigation-rail=""
    >
      {backdropVariant ? (
        <div
          className={cn(
            // Over the clear border too, so it runs on into the sidebar's.
            "absolute inset-y-0 left-0 -right-px [[data-panel-animations=true]_&]:transition-opacity [[data-panel-animations=true]_&]:duration-(--panel-animation-duration)",
            !open && "opacity-0",
          )}
        >
          <SidebarStageBackdrop variant={backdropVariant} />
        </div>
      ) : null}
      {/* The first tile is centered on the search row beside it. */}
      <SidebarMenu
        roomy
        className={cn(
          "relative mt-[calc(var(--workspace-topbar-height)+2*var(--workspace-inset)+var(--sidebar-content-inset))] w-8 [[data-window-buttons]_&]:-mb-1 [[data-window-buttons]_&]:-translate-y-1",
          // Clear of the artwork, by as much as SidebarChromeHeader moves the list.
          backdropVariant &&
            "mt-[calc(var(--workspace-topbar-height)+2*var(--workspace-inset)+var(--sidebar-content-inset)+0.75rem)]",
        )}
      >
        <RailThreads threadsHidden={threadsHidden} />
        {pages.map((page) => (
          <RailDestination key={page.path} destination={page} />
        ))}
      </SidebarMenu>
      {/* Whatever comes and goes stacks above Settings, so Settings never moves. */}
      <div className="relative mt-auto flex w-8 flex-col gap-1.5">
        <SidebarMenu fadeItems roomy className="*:mx-auto!">
          <SidebarThreadUndoNotice />
          <SidebarProviderUpdatePill />
          <SidebarUpdateArchitectureWarning />
          <SidebarHostPressureWarning />
          <SidebarUpdatePill />
        </SidebarMenu>
        <SidebarMenu>
          <RailDestination destination={settings} />
        </SidebarMenu>
      </div>
    </div>
  );
}
