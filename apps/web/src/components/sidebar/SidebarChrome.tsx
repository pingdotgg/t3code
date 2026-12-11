import { Atom } from "effect/reactivity";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BotIcon,
  ChartNoAxesColumnIcon,
  LayoutDashboardIcon,
  NotebookTextIcon,
  SettingsIcon,
  SlackIcon,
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
import { primaryServerKeybindingsAtom } from "../../state/server";
import { cn } from "../../lib/utils";
import { useUnthreadedDispatchDecisionTotal } from "../../pluginCards/live/liveAtoms";
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  useIssuesSupported,
  usePullRequestsSupported,
} from "../../state/environments";
import { slackEnvironment } from "../../state/slack";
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
import { notesSearchFromUrl } from "../notes/notesSearch.logic";
import { useSlackPageEnvironmentId } from "../slack/page/useSlackPageEnvironmentId";
import { useJarvisEnabled } from "../jarvis/useJarvisToday";
import { isSidebarUtilityPage, useNavigateToMainApp } from "./mainAppLocation";
import { SidebarThreadUndoNotice } from "./SidebarThreadUndoNotice";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";
import { SidebarUpdateArchitectureWarning, SidebarUpdatePill } from "./SidebarUpdatePill";
import { PullRequestGlyph } from "~/components/pullRequest/pullRequestIcons";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export const SidebarChromeHeader = memo(function SidebarChromeHeader({
  isElectron,
}: {
  isElectron: boolean;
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
      <div className="relative top-[calc(var(--workspace-controls-top)-env(safe-area-inset-top))] z-10 ml-[calc(var(--workspace-controls-left)-env(safe-area-inset-left))] flex shrink-0 items-center md:hidden">
        <SidebarTrigger
          variant={backdropVariant ? "media-navigation" : "ghost"}
          className="relative top-auto translate-y-0"
          aria-label={gt`Toggle main sidebar`}
        />
      </div>
      <div className="relative z-10 flex h-8 min-w-0 flex-1 flex-wrap content-start items-center gap-x-2 overflow-hidden py-0.5">
        <div className="flex shrink-0 items-center gap-1">
          <SidebarBrand onBackdrop={backdropVariant !== null} />
          {isElectron ? (
            <div className="hidden items-center md:flex">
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
      <div className="ml-[var(--workspace-titlebar-content-left)] flex gap-1">
        <SidebarBrandMark onBackdrop={false} />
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
  return (
    <Link
<<<<<<< HEAD
      aria-label={gt("RuCode home")}
||||||| 163c174803
      aria-label={gt("RuCode home")}
=======
      aria-label={gt`RuCode home`}
>>>>>>> 48308f146c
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

function SidebarBrandMark({ onBackdrop }: { onBackdrop: boolean }) {
  return (
    <span className="inline-flex min-w-0 items-baseline gap-1 text-sm font-medium tracking-tight">
      {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
      <T3Wordmark aria-label="Ru" className="h-[1.32cap] w-auto shrink-0" />
      <span
        className={cn(
          "truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
          onBackdrop ? "text-white/70" : "text-muted-foreground",
        )}
      >
        {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product wordmark */}
        {"Code"}
      </span>
    </span>
  );
}

function SidebarUtilityItem({
  icon,
  label,
  onClick,
  count,
  indicator,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  count?: { text: string; accessibleLabel: string } | undefined;
  indicator?: { accessibleLabel: string } | undefined;
}) {
  return (
    <SidebarMenuItem className="-me-0.5 shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={count?.accessibleLabel ?? indicator?.accessibleLabel ?? label}
            onClick={onClick}
            size={count ? "default" : "icon"}
          >
            {icon}
            {count ? (
              <span aria-hidden className="text-xs tabular-nums">
                {count.text}
              </span>
            ) : null}
          </SidebarMenuButton>
        }
        label={label}
      />
      {/* A sibling of the button: its direct-child selectors size and tint the icon. */}
      {indicator ? (
        <span aria-hidden className="pointer-events-none absolute top-1.5 right-1.5">
          <span
            data-testid="sidebar-utility-indicator"
            className="block size-1.5 rounded-full bg-warning"
          />
        </span>
      ) : null}
    </SidebarMenuItem>
  );
}

const noSlackUnseenCountAtom = Atom.make(0);

const SidebarSlackItem = memo(function SidebarSlackItem({
  closeMobileSidebar,
}: {
  closeMobileSidebar: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const environmentId = useSlackPageEnvironmentId();
  const count = useAtomValue(
    environmentId ? slackEnvironment.unseenCount(environmentId) : noSlackUnseenCountAtom,
  );

  return (
    <SidebarUtilityItem
      icon={<SlackIcon />}
      // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
      label="Slack"
      count={
        count > 0
          ? {
              text: count > 99 ? "99+" : String(count),
              accessibleLabel: gt("Slack, {count, plural, one {# new} other {# new}}", { count }),
            }
          : undefined
      }
      onClick={() => {
        closeMobileSidebar();
        void navigate({ to: "/slack" });
      }}
    />
  );
});

const SidebarBoardItem = memo(function SidebarBoardItem({
  closeMobileSidebar,
  hiddenDecisionCount,
}: {
  closeMobileSidebar: () => void;
  hiddenDecisionCount: number;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const identities = useEnvironmentIdentities();
  const connected = useConnectedEnvironmentIds();
  // The Board page reads every known environment, so a disconnected one keeps its last decisions here.
  const count =
    useUnthreadedDispatchDecisionTotal([
      ...new Set([...identities.map(({ environmentId }) => environmentId), ...connected]),
    ]) + hiddenDecisionCount;

  return (
    <SidebarUtilityItem
      icon={<LayoutDashboardIcon />}
      label={gt("Board")}
      indicator={
        count > 0
          ? {
              accessibleLabel: gt(
                "Board, {count, plural, one {# decision waiting} other {# decisions waiting}}",
                { count },
              ),
            }
          : undefined
      }
      onClick={() => {
        closeMobileSidebar();
        void navigate({ to: "/board" });
      }}
    />
  );
});

const SidebarJarvisItem = memo(function SidebarJarvisItem({
  closeMobileSidebar,
}: {
  closeMobileSidebar: () => void;
}) {
  const navigate = useNavigate();
  const enabled = useJarvisEnabled();
  if (!enabled) return null;

  return (
    <SidebarUtilityItem
      icon={<BotIcon />}
      // oxlint-disable-next-line t3code/no-untranslated-copy -- product name
      label="Jarvis"
      onClick={() => {
        closeMobileSidebar();
        void navigate({ to: "/jarvis" });
      }}
    />
  );
});

const SidebarUtilityMenu = memo(function SidebarUtilityMenu({
  hiddenDecisionCount,
}: {
  hiddenDecisionCount: number;
}) {
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const isOnUtilityPage = useLocation({
    select: (location) => isSidebarUtilityPage(location.pathname),
  });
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
  const handleNotesClick = () => {
    closeMobileSidebar();
    void navigate({ to: "/notes", search: notesSearchFromUrl({}) });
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
    <SidebarMenu className="flex-row flex-wrap items-center">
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
            icon={<SettingsIcon />}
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
<<<<<<< HEAD
          {issuesSupported ? (
            <>
              <SidebarUtilityItem
                icon={<IssueGlyph.issue />}
                label={gt("Issues", { $context: "sidebar link to the list of issues" })}
                onClick={handleIssuesClick}
              />
              <SidebarUtilityItem
                icon={<NotebookTextIcon />}
                label={gt("Notes", { $context: "sidebar link to the notes page" })}
                onClick={handleNotesClick}
              />
            </>
||||||| 163c174803
          {issuesSupported ? (
            <SidebarUtilityItem
              icon={<IssueGlyph.issue />}
              label={gt("Issues", { $context: "sidebar link to the list of issues" })}
              onClick={handleIssuesClick}
            />
=======
          {issuesSupported && !hiddenEntries.includes("issues") ? (
            <SidebarUtilityItem
              icon={<IssueGlyph.issue />}
              label={gt({ context: "sidebar link to the list of issues" })`Issues`}
              onClick={handleIssuesClick}
            />
>>>>>>> 48308f146c
          ) : null}
<<<<<<< HEAD
          <SidebarSlackItem closeMobileSidebar={closeMobileSidebar} />
          <SidebarJarvisItem closeMobileSidebar={closeMobileSidebar} />
          <SidebarBoardItem
            closeMobileSidebar={closeMobileSidebar}
            hiddenDecisionCount={hiddenDecisionCount}
          />
          <SidebarUtilityItem
            icon={<ChartNoAxesColumnIcon />}
            label={gt("Usage")}
            onClick={handleUsageClick}
          />
||||||| 163c174803
          <SidebarUtilityItem
            icon={<ChartNoAxesColumnIcon />}
            label={gt("Usage")}
            onClick={handleUsageClick}
          />
=======
          {!hiddenEntries.includes("usage") ? (
            <SidebarUtilityItem
              icon={<ChartNoAxesColumnIcon />}
              label={gt`Usage`}
              onClick={handleUsageClick}
            />
          ) : null}
>>>>>>> 48308f146c
        </>
      )}
      <SidebarThreadUndoNotice />
      <SidebarUpdatePill />
    </SidebarMenu>
  );
});

/** `hiddenDecisionCount` is the waiting decisions no listed thread row can show; the Board counts them. */
export const SidebarChromeFooter = memo(function SidebarChromeFooter({
  hiddenDecisionCount = 0,
}: {
  hiddenDecisionCount?: number;
}) {
  return (
    <SidebarFooter>
<<<<<<< HEAD
      <SidebarHostPressureWarning />
      <SidebarProviderUpdatePill />
      <SidebarUpdateArchitectureWarning />
      <SidebarUtilityMenu hiddenDecisionCount={hiddenDecisionCount} />
||||||| 163c174803
      <SidebarHostPressureWarning />
      <SidebarProviderUpdatePill />
      <SidebarUpdateArchitectureWarning />
      <SidebarUtilityMenu />
=======
      {/* Half the footer's gap: the icon buttons below already have space above their icons. */}
      <div className="-mb-1 flex flex-col gap-2 empty:hidden">
        <SidebarHostPressureWarning />
        <SidebarProviderUpdatePill />
        <SidebarUpdateArchitectureWarning />
      </div>
      <SidebarUtilityMenu />
>>>>>>> 48308f146c
    </SidebarFooter>
  );
});
