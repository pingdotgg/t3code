import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChartNoAxesColumnIcon,
  CheckIcon,
  ChevronDownIcon,
  MessagesSquareIcon,
  SettingsIcon,
  WorkflowIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { T, useGT } from "gt-react";
import { memo } from "react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";

import { useAtomValue } from "@effect/atom-react";
import { useEnvironmentIdentificationMode } from "../../hooks/useSettings";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { shortcutLabelForCommand } from "../../keybindings";
import {
  navigateHistory,
  useCanNavigateHistory,
  type HistoryDirection,
} from "../../navigationHistory";
import { hasMcpFailuresAtom } from "../../state/presentation";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { cn } from "../../lib/utils";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { T3Wordmark } from "../T3Wordmark";
import {
  resolveEnvironmentIdentificationPillLabel,
  resolveSidebarStageBackdropVariant,
  SidebarStageBackdrop,
  useEnvironmentStageLabel,
} from "../SidebarStageBackdrop";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarTrigger,
  useSidebarMobile,
} from "../ui/sidebar";
import { readPullRequestListPreferences } from "../pullRequest/pullRequestListPreferences";
import { readIssueListPreferences } from "../issue/issueListPreferences";
import { IssueGlyph } from "../issue/issuePresentation";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
  trailing,
  ownTrigger = true,
}: {
  isElectron: boolean;
  /** Actions at the row's end, over the backdrop. */
  trailing?: ReactNode;
  /** False where the layout's floating trigger already toggles the sidebar on narrow screens. */
  ownTrigger?: boolean;
}) {
  const stageLabel = useEnvironmentStageLabel();
  const environmentIdentificationMode = useEnvironmentIdentificationMode();
  const gt = useGT();
  const backdropVariant = resolveSidebarStageBackdropVariant(
    stageLabel,
    environmentIdentificationMode,
  );
  const pillLabel =
    environmentIdentificationMode === "pill"
      ? resolveEnvironmentIdentificationPillLabel(stageLabel)
      : null;

  return (
    <div
      className={cn(
        "relative flex h-[var(--workspace-topbar-height)] shrink-0 flex-row items-center gap-2 pr-3",
        isElectron && "drag-region",
      )}
    >
      {backdropVariant ? <SidebarStageBackdrop variant={backdropVariant} /> : null}
      {ownTrigger ? (
        <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
          <SidebarTrigger
            variant={backdropVariant ? "media-navigation" : "ghost"}
            className="relative top-auto translate-y-0"
            aria-label={gt`Toggle main sidebar`}
          />
        </div>
      ) : null}
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        <div className="flex min-w-0 items-center gap-1">
          <SidebarBrand onBackdrop={backdropVariant !== null} />
          {isElectron ? (
            <div className="hidden shrink-0 items-center md:flex">
              <HistoryNavigationButton direction="back" onBackdrop={backdropVariant !== null} />
              <HistoryNavigationButton direction="forward" onBackdrop={backdropVariant !== null} />
            </div>
          ) : null}
        </div>
        {pillLabel ? (
          <div className="ml-1 flex h-7 items-center">
            <Badge data-environment-identification="pill" size="sm" variant="secondary">
              {pillLabel}
            </Badge>
          </div>
        ) : null}
      </div>
      {trailing === undefined ? null : (
        <div className="relative z-10 flex shrink-0 items-center [-webkit-app-region:no-drag]">
          {trailing}
        </div>
      )}
    </div>
  );
});

export function SidebarBrandWidthProbe({
  isElectron,
  onWidthChange,
}: {
  isElectron: boolean;
  onWidthChange: (width: number) => void;
}) {
  const workflowsEnabled = useWorkflowEnvironmentIds().length > 0;
  const observeWidth = (probe: HTMLDivElement) => {
    return observeResize(probe, ([entry]) => {
      if (entry) onWidthChange(entry.borderBoxSize[0]?.inlineSize ?? probe.offsetWidth);
    });
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none invisible fixed top-0 left-0 flex w-max border-r border-transparent pr-3"
      ref={observeWidth}
    >
      <div className="ml-[var(--workspace-titlebar-content-left)] flex items-center gap-1">
        {workflowsEnabled ? (
          <span className="-ml-1.5 inline-flex items-center gap-1.5 px-1.5">
            <SidebarBrandMark
              onBackdrop={false}
              scopeIcon={<WorkflowIcon className="size-3.5 shrink-0" />}
            />
            <ChevronDownIcon className="size-3 shrink-0" />
          </span>
        ) : (
          <SidebarBrandMark onBackdrop={false} />
        )}
        {isElectron ? <div className="w-[calc(2*var(--workspace-titlebar-control-size))]" /> : null}
      </div>
    </div>
  );
}

function HistoryNavigationButton({
  direction,
  onBackdrop,
}: {
  direction: HistoryDirection;
  onBackdrop: boolean;
}) {
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const enabled = useCanNavigateHistory(direction);
  const gt = useGT();
  const label = direction === "back" ? gt`Go back` : gt`Go forward`;
  const shortcutLabel = shortcutLabelForCommand(
    keybindings,
    direction === "back" ? "navigation.back" : "navigation.forward",
  );
  const Icon = direction === "back" ? ArrowLeftIcon : ArrowRightIcon;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          className={cn(
            "[-webkit-app-region:no-drag]",
            onBackdrop && "relative top-auto translate-y-0",
          )}
          disabled={!enabled}
          onClick={() => navigateHistory(direction)}
          size="icon-sm"
          variant={onBackdrop ? "media-navigation" : "ghost"}
        />
      }
      label={
        <>
          {label}
          {shortcutLabel ? ` (${shortcutLabel})` : ""}
        </>
      }
      side="bottom"
    >
      <Icon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

function SidebarBrand({ onBackdrop }: { onBackdrop: boolean }) {
  const gt = useGT();
  const enabled = useWorkflowEnvironmentIds().length > 0;
  if (enabled) {
    return <SidebarModeSwitch onBackdrop={onBackdrop} />;
  }
  return (
    <Link
      aria-label={gt`T3 Code home`}
      className={cn(
        "relative z-10 ml-[var(--workspace-titlebar-content-left)] hidden h-7 w-fit min-w-0 shrink-0 items-center overflow-hidden rounded-md outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset md:flex",
        onBackdrop ? "text-white" : "text-foreground",
      )}
      to="/"
    >
      <SidebarBrandMark onBackdrop={onBackdrop} />
    </Link>
  );
}

function SidebarBrandMark({
  onBackdrop,
  scopeIcon,
}: {
  onBackdrop: boolean;
  scopeIcon?: ReactNode;
}) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium tracking-tight">
      <span className="inline-flex shrink-0 items-center gap-1">
        <T3Wordmark aria-label="T3" className="h-[1cap] w-auto shrink-0" />
        <span
          className={cn(
            "shrink-0 leading-none [text-box:trim-both_cap_alphabetic]",
            onBackdrop ? "text-white/70" : "text-muted-foreground",
          )}
        >
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
          Code
        </span>
      </span>
      {scopeIcon === undefined ? null : (
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5",
            onBackdrop ? "text-white/80" : "text-muted-foreground",
          )}
        >
          <span
            aria-hidden
            className={cn("h-3 w-px shrink-0", onBackdrop ? "bg-white/25" : "bg-border")}
          />
          {scopeIcon}
        </span>
      )}
    </span>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton aria-label={label} onClick={onClick} size="icon">
            {icon}
          </SidebarMenuButton>
        }
        label={label}
      />
    </SidebarMenuItem>
  );
}

/**
 * Quiet top-left workspace dropdown in the `T3 Code` brand slot. Keeps `T3 Code` intact and shows
 * the active workspace's icon beside a subtle divider so Threads, Workflows, and future workspaces
 * share one constant compact footprint across web and macOS Electron.
 */
export function SidebarModeSwitch({ onBackdrop = false }: { readonly onBackdrop?: boolean }) {
  const gt = useGT();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const enabled = useWorkflowEnvironmentIds().length > 0;
  const onWorkflows = useLocation({ select: (loc) => loc.pathname === "/workflows" });
  if (!enabled) return null;
  const activeMode = onWorkflows ? "workflows" : "threads";
  const scopeIcon = onWorkflows ? (
    <WorkflowIcon aria-hidden data-workspace-scope-icon="workflows" className="size-3.5 shrink-0" />
  ) : (
    <MessagesSquareIcon
      aria-hidden
      data-workspace-scope-icon="threads"
      className="size-3.5 shrink-0"
    />
  );
  const choose = (mode: "threads" | "workflows") => {
    if (mode === activeMode) return;
    if (mode === "workflows") void navigate({ to: "/workflows" });
    else void navigateToMainApp();
  };
  return (
    <Menu>
      <MenuTrigger
        render={
          <button
            type="button"
            data-sidebar-mode-switch=""
            aria-label={onWorkflows ? gt`Workspace: Workflows` : gt`Workspace: Threads`}
            className={cn(
              "group/brand relative z-10 ml-1 flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 outline-hidden ring-ring transition-colors [-webkit-app-region:no-drag] focus-visible:ring-2 focus-visible:ring-inset md:ml-[calc(var(--workspace-titlebar-content-left)-6px)]",
              onBackdrop
                ? "text-white hover:bg-white/10 data-popup-open:bg-white/10"
                : "text-foreground hover:bg-sidebar-row-hover data-popup-open:bg-sidebar-row-hover",
            )}
          />
        }
      >
        <SidebarBrandMark onBackdrop={onBackdrop} scopeIcon={scopeIcon} />
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 opacity-50 transition-opacity group-hover/brand:opacity-80 group-focus-visible/brand:opacity-80 group-data-popup-open/brand:opacity-90",
            onBackdrop ? "text-white/80" : "text-muted-foreground",
          )}
        />
      </MenuTrigger>
      <MenuPopup align="start" side="bottom" sideOffset={4}>
        <MenuItem onClick={() => choose("threads")}>
          <span className="flex min-w-36 items-center gap-2">
            <MessagesSquareIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <T>Threads</T>
            </span>
            {activeMode === "threads" ? (
              <CheckIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            ) : null}
          </span>
        </MenuItem>
        <MenuItem onClick={() => choose("workflows")}>
          <span className="flex min-w-36 items-center gap-2">
            <WorkflowIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <T>Workflows</T>
            </span>
            {activeMode === "workflows" ? (
              <CheckIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            ) : null}
          </span>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

const SidebarUtilityMenu = memo(function SidebarUtilityMenu() {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const onWorkflows = useLocation({
    select: (location) => location.pathname === "/workflows",
  });
  const isOnUtilityPage = useLocation({
    select: (location) =>
      location.pathname !== "/workflows" && isSidebarUtilityPage(location.pathname),
  });
  const hasMcpFailures = useAtomValue(hasMcpFailuresAtom);
  const pullRequestsSupported = usePullRequestsSupported();
  const issuesSupported = useIssuesSupported();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const closeMobileSidebar = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
  };
  const handlePullRequestsClick = () => {
    closeMobileSidebar();
    void navigate({
      to: "/pull-requests",
      search: readPullRequestListPreferences(),
    });
  };
  const handleIssuesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/issues", search: readIssueListPreferences() });
  };
  const handleSettingsClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/settings" });
  };

  const handleUsageClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/usage" });
  };

  const handleBackClick = () => {
    closeMobileSidebar();
    void navigateToMainApp();
  };

  return (
    // Keep room for undo and updates at the minimum sidebar width.
    <SidebarMenu className="flex-row flex-wrap items-center @max-[14.5rem]:has-[[data-host-pressure]]:[&_[data-size=icon]]:max-w-6">
      {isOnUtilityPage ? (
        <SidebarMenuItem className="min-w-0 flex-1">
          <SidebarMenuButton onClick={handleBackClick}>
            <ArrowLeftIcon />
            <span>
              <T>Back</T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ) : (
        <>
          <SidebarUtilityItem
            icon={
              <>
                <SettingsIcon />
                {hasMcpFailures ? (
                  <span
                    aria-hidden
                    className="absolute right-1 top-1 size-2 rounded-full bg-warning ring-2 ring-sidebar"
                  />
                ) : null}
              </>
            }
            label={gt`Settings`}
            onClick={handleSettingsClick}
          />
          {pullRequestsSupported && !hiddenEntries.includes("pullRequests") ? (
            <SidebarUtilityItem
              icon={<PullRequestGlyph.pullRequest />}
              label={gt`Pull requests`}
              onClick={handlePullRequestsClick}
            />
          ) : null}
          {issuesSupported && !hiddenEntries.includes("issues") ? (
            <SidebarUtilityItem
              icon={<IssueGlyph.issue />}
              label={gt({ context: "sidebar link to the list of issues" })`Issues`}
              onClick={handleIssuesClick}
            />
          ) : null}
          {!hiddenEntries.includes("usage") ? (
            <SidebarUtilityItem
              icon={<ChartNoAxesColumnIcon />}
              label={gt`Usage`}
              onClick={handleUsageClick}
            />
          ) : null}
        </>
      )}
      {onWorkflows ? null : <SidebarThreadUndoNotice />}
      <SidebarUpdatePill />
      <SidebarHostPressureWarning />
    </SidebarMenu>
  );
});

export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  isElectron,
}: {
  isElectron: boolean;
}) {
  return (
    <SidebarFooter className="@container">
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <div className={cn(isElectron && "drag-region")}>
        <SidebarUtilityMenu />
      </div>
    </SidebarFooter>
  );
});
