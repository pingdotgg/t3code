import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useLocation, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  MessageSquareIcon,
  PanelLeftIcon,
  PlusIcon,
  SquarePenIcon,
  XIcon,
} from "lucide-react";
import { useEffect, type MouseEvent } from "react";

import { CAPY_PAGE_INFO, useCapyPageLabel } from "../../capy/capyPages";
import {
  parseWindowTabRoute,
  useWindowTabsStore,
  type WindowTab,
} from "../../capy/windowTabsStore";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { navigateHistory, useCanNavigateHistory } from "../../navigationHistory";
import { useThreadShell } from "../../state/entities";
import { useSidebar } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function useTabPresentation(href: string): { title: string; icon: typeof SquarePenIcon } {
  const gt = useGT();
  const pageLabel = useCapyPageLabel();
  const route = parseWindowTabRoute(href);
  const shell = useThreadShell(
    route.kind === "thread"
      ? scopeThreadRef(route.environmentId as EnvironmentId, route.threadId as ThreadId)
      : null,
  );
  if (route.kind === "thread") {
    return { title: shell?.title || gt`Thread`, icon: MessageSquareIcon };
  }
  if (route.kind === "draft") return { title: gt`New thread`, icon: SquarePenIcon };
  const info = CAPY_PAGE_INFO[route.page];
  return { title: pageLabel(route.page), icon: info.icon };
}

function WindowTabButton({
  tab,
  active,
  onActivate,
  onClose,
}: {
  tab: WindowTab;
  active: boolean;
  onActivate: () => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const { title, icon: Icon } = useTabPresentation(tab.href);
  const handleAuxClick = (event: MouseEvent) => {
    if (event.button === 1) {
      event.preventDefault();
      onClose();
    }
  };
  return (
    <div
      role="tab"
      aria-selected={active}
      data-capy-tab=""
      data-active={active ? "true" : "false"}
      tabIndex={0}
      onClick={onActivate}
      onAuxClick={handleAuxClick}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onActivate();
        }
      }}
      className={cn(
        "group/tab relative flex h-7 w-56 min-w-16 shrink cursor-pointer items-center gap-2 overflow-hidden rounded-lg pr-1 pl-2.5 text-ui font-medium select-none [-webkit-app-region:no-drag]",
        "outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        active
          ? "bg-capy-tab-active text-foreground shadow-capy-card"
          : "bg-capy-tab text-capy-tab-foreground hover:text-capy-tab-hover-foreground",
      )}
    >
      <Icon className="size-3.5 shrink-0 opacity-80" />
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <button
        type="button"
        aria-label={gt`Close tab`}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
          active ? "opacity-100" : "opacity-0 group-hover/tab:opacity-100",
        )}
      >
        <XIcon className="size-3" />
      </button>
    </div>
  );
}

function StripIconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground [-webkit-app-region:no-drag] hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
        />
      }
      label={label}
      side="bottom"
    >
      {children}
    </SharedTooltipTrigger>
  );
}

/**
 * The Capy window strip: sidebar and history controls over the sidebar, then one tab per open
 * view. A tab follows the route it shows, so tabs work like browser tabs over the app's routes.
 */
export function CapyWindowTabs() {
  const gt = useGT();
  const router = useRouter();
  const href = useLocation({ select: (location) => location.href });
  const tabs = useWindowTabsStore((state) => state.tabs);
  const activeId = useWindowTabsStore((state) => state.activeId);
  const { toggleSidebar, state: sidebarState, isMobile } = useSidebar();
  const canGoBack = useCanNavigateHistory("back");
  const canGoForward = useCanNavigateHistory("forward");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the active tab mirrors the router location
  useEffect(() => {
    useWindowTabsStore.getState().syncActive(href);
  }, [href]);

  const go = (next: string | null) => {
    if (next !== null) void router.navigate({ href: next });
  };
  const sidebarOpen = sidebarState === "expanded" && !isMobile;

  return (
    <div
      data-capy-window-strip=""
      className={cn(
        "fixed inset-x-0 top-0 z-40 flex h-(--capy-strip-height) items-center bg-capy-chrome",
        isElectron && "drag-region",
      )}
    >
      <div
        className={cn(
          "flex h-full shrink-0 items-center justify-end gap-0.5 pr-5.5",
          "[[data-panel-animations=true]_&]:transition-[width] [[data-panel-animations=true]_&]:duration-(--panel-animation-duration)",
        )}
        style={{
          width: sidebarOpen ? "var(--sidebar-width)" : undefined,
          paddingLeft: "var(--workspace-controls-left)",
        }}
      >
        <StripIconButton label={gt`Toggle sidebar`} onClick={toggleSidebar}>
          <PanelLeftIcon className="size-3.5" />
        </StripIconButton>
        <StripIconButton
          label={gt`Go back`}
          disabled={!canGoBack}
          onClick={() => navigateHistory("back")}
        >
          <ChevronLeftIcon className="size-4" />
        </StripIconButton>
        <StripIconButton
          label={gt`Go forward`}
          disabled={!canGoForward}
          onClick={() => navigateHistory("forward")}
        >
          <ChevronRightIcon className="size-4" />
        </StripIconButton>
      </div>
      <div
        role="tablist"
        aria-label={gt`Open tabs`}
        className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
        style={{ paddingRight: "var(--workspace-native-controls-inset)" }}
      >
        {tabs.map((tab) => (
          <WindowTabButton
            key={tab.id}
            tab={tab}
            active={tab.id === activeId}
            onActivate={() => go(useWindowTabsStore.getState().activate(tab.id))}
            onClose={() => go(useWindowTabsStore.getState().closeTab(tab.id))}
          />
        ))}
        <StripIconButton
          label={gt`New tab`}
          onClick={() => go(useWindowTabsStore.getState().openTab("/"))}
        >
          <PlusIcon className="size-4" />
        </StripIconButton>
      </div>
    </div>
  );
}
