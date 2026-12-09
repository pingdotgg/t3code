import { useAtomValue } from "@effect/atom-react";
import { part, plural, useGT } from "gt-react";
import {
  ChartNoAxesColumnIcon,
  CircleCheckIcon,
  InboxIcon,
  MessageCircleQuestionIcon,
  OctagonAlertIcon,
  SearchIcon,
  SettingsIcon,
  SquarePenIcon,
  TriangleAlertIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";

import { openCommandPalette } from "../../commandPaletteBus";
import { isElectron } from "../../env";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { getClientSettings, useClientSettings } from "../../hooks/useSettings";
import { shortcutLabelForCommand } from "../../keybindings";
import { readSidebarProjectGroups, startNewChat } from "../../lib/startNewChat";
import { cn } from "../../lib/utils";
import { useDelegatedUnderParent, useQuietThreadShells } from "../../state/entities";
import { useIssuesSupported, usePullRequestsSupported } from "../../state/environments";
import { registerCommands } from "../../shortcuts/dispatcher";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useUiStateStore } from "../../uiStateStore";
import { issueTrackerPresentation } from "../issue/issuePresentation";
import { ISSUE_SAVED_VIEWS } from "../issue/issueSavedViews";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { NeedsYouFilter } from "./needsYou.logic";
import {
  applyListLens,
  useNeedsYouFilterStore,
  clearNeedsYouFilter,
  type NeedsYouFilterState,
} from "./needsYouFilterStore";
import {
  nextNeedsYouFilter,
  railBadge,
  railMonogram,
  railNavItems,
  uniquePinnedViews,
  type RailNavItem,
} from "./persistentRail.logic";
import { RAIL_GROUP, RailButton } from "./RailButton";
import { RailFocusButtons } from "./RailFocusButtons";
import { installRovingToolbar } from "./rovingToolbar";
import { nextSavedViewId } from "./sidebarKeyboard.logic";
import { countRailNeedsYou, unplacedNeedsYouFor } from "./sidebarThreadFilter.logic";
import { staleAdoViews, uniqueSidebarViewsState, type SidebarView } from "./sidebarViews";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import { useOpenWorkItemsView } from "./SidebarViewsSection";
import { isLensFiltering, lensMatchesNeedsYou, needsYouLens, viewLens } from "./threadListLens";
import { useAppPageNavigation } from "./useAppPageNavigation";

const AzureDevOpsIcon = issueTrackerPresentation("azure-devops").Icon;

export interface PersistentRailProps {
  readonly onNewChat: () => void;
  /** Shows the thread list if it is hidden and applies the lens; `viewId` names its view. */
  readonly onApplyFilter: (lens: NeedsYouFilterState) => void;
}

function useNeedsYouCounts() {
  const threads = useQuietThreadShells();
  const localLastVisitedAtByKey = useUiStateStore((state) => state.threadLastVisitedAtById);
  // Snoozes end on the minute tick. The tick is a UTC minute ("2026-03-09T12:00") that would
  // parse as local time, so it is completed to the instant it names.
  const now = `${useNowMinute()}:00.000Z`;
  const delegatedUnderParent = useDelegatedUnderParent();
  // Counted through the list's own placement, so a count always has rows to show.
  return countRailNeedsYou({ threads, localLastVisitedAtByKey, now, delegatedUnderParent });
}

/**
 * Blocked or waiting threads that have no row in the list, so the counts above leave them out.
 * It is text, not a control, so it takes no tab stop; its label carries the whole note.
 */
function UnplacedNote({ text, count }: { text: string; count: number }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <p
            aria-label={text}
            className="flex w-11 items-center justify-center gap-0.5 rounded-md py-0.5 text-3xs text-warning-foreground"
            role="note"
          />
        }
      >
        <TriangleAlertIcon aria-hidden="true" className="size-3" />
        <span className="tabular-nums">{count > 99 ? "99+" : count}</span>
      </TooltipTrigger>
      <TooltipPopup side="right">{text}</TooltipPopup>
    </Tooltip>
  );
}

function NeedsYouControls({
  onPress,
  shortcutHint,
}: {
  onPress: (pressed: NeedsYouFilterState) => void;
  /** Says how to step through the threads that need the user, for the Needs-you tooltip. */
  shortcutHint: (label: string) => string;
}) {
  const gt = useGT();
  const { counts, unplaced } = useNeedsYouCounts();
  const unplacedCount = unplacedNeedsYouFor(unplaced, "all");
  const active = useNeedsYouFilterStore();
  // Clear unmounts itself, so it hands focus to the Needs-you button instead of the page.
  const needsYouButton = useRef<HTMLButtonElement>(null);
  const clear = () => {
    clearNeedsYouFilter();
    needsYouButton.current?.focus();
  };
  // Each count is named in words ("2 blocked threads") in the label and tooltip; the glyph's
  // shape tells the statuses apart, and its colour only repeats that.
  const filters: ReadonlyArray<{
    filter: Exclude<NeedsYouFilter, "all">;
    name: string;
    Icon: LucideIcon;
    tone: string;
  }> = [
    {
      filter: "blocked",
      Icon: OctagonAlertIcon,
      name: gt`${plural({ count: counts.blocked }, { one: part`${{ count: counts.blocked }} blocked thread`, other: part`${{ count: counts.blocked }} blocked threads` })}`,
      tone: "text-destructive-foreground",
    },
    {
      filter: "waiting",
      Icon: MessageCircleQuestionIcon,
      name: gt`${plural({ count: counts.waiting }, { one: part`${{ count: counts.waiting }} thread waiting on you`, other: part`${{ count: counts.waiting }} threads waiting on you` })}`,
      tone: "text-warning-foreground",
    },
    {
      filter: "done",
      Icon: CircleCheckIcon,
      name: gt`${plural({ count: counts.done }, { one: part`${{ count: counts.done }} done thread not yet seen`, other: part`${{ count: counts.done }} done threads not yet seen` })}`,
      tone: "text-success-foreground",
    },
  ];
  // Pressed only while the list shows exactly this filter: no project, no other status.
  const isPressed = (filter: NeedsYouFilter) =>
    active.viewId === null && lensMatchesNeedsYou(active) === filter;
  // A bare filter keeps the list's order; leaving a view leaves its order with it.
  const pressFilter = (filter: NeedsYouFilter) =>
    onPress({
      ...needsYouLens(filter, active.viewId === null ? active.order : "manual"),
      viewId: null,
    });

  return (
    <div aria-label={gt`Inbox`} className={RAIL_GROUP} role="group">
      <RailButton
        buttonRef={needsYouButton}
        label={gt`${plural({ count: counts.all }, { one: part`${{ count: counts.all }} thread needs you`, other: part`${{ count: counts.all }} threads need you` })}`}
        onClick={() => pressFilter("all")}
        pressed={isPressed("all")}
        badge={railBadge(counts.all)}
        tooltip={shortcutHint(gt`Inbox`)}
      >
        <InboxIcon />
      </RailButton>
      {filters.map(({ filter, name, Icon, tone }) => (
        <RailButton
          badge={railBadge(counts[filter])}
          key={filter}
          label={name}
          onClick={() => pressFilter(filter)}
          pressed={isPressed(filter)}
        >
          <Icon className={counts[filter] > 0 ? tone : undefined} />
        </RailButton>
      ))}
      {unplacedCount > 0 ? (
        <UnplacedNote
          text={gt`${plural({ count: unplacedCount }, { one: part`${{ count: unplacedCount }} needs you but has no row in the list (its parent is archived or not loaded), across all projects`, other: part`${{ count: unplacedCount }} need you but have no row in the list (their parents are archived or not loaded), across all projects` })}`}
          count={unplacedCount}
        />
      ) : null}
      {!isLensFiltering(active) ? null : (
        <RailButton label={gt`Clear filter`} onClick={clear}>
          <XIcon />
        </RailButton>
      )}
    </div>
  );
}

function PinnedViewButtons({
  onPress,
  onOpenWorkItems,
}: {
  onPress: (pressed: NeedsYouFilterState) => void;
  onOpenWorkItems: (view: SidebarView) => void;
}) {
  const gt = useGT();
  const pinned = useClientSettings((settings) =>
    uniquePinnedViews(settings.sidebarSavedViews, settings.sidebarPinnedViewIds),
  );
  const [savedIssueViews] = useLocalStorage(
    ISSUE_SAVED_VIEWS.storageKey,
    ISSUE_SAVED_VIEWS.empty,
    ISSUE_SAVED_VIEWS.schema,
  );
  // A Work items pin whose saved view was deleted leaves the rail; the sidebar's views section
  // still lists it with a note, where it can be unpinned.
  const staleIds = new Set(
    staleAdoViews(
      { views: pinned, pinnedIds: [] },
      savedIssueViews.map((view) => view.id),
    ).map((view) => view.id),
  );
  const views = pinned.filter((view) => !staleIds.has(view.id));
  const activeViewId = useNeedsYouFilterStore((state) => state.viewId);
  if (views.length === 0) return null;

  return (
    <div aria-label={gt`Pinned views`} className={RAIL_GROUP} role="group">
      {views.map((view) => (
        <RailButton
          key={view.id}
          label={view.name}
          onClick={() =>
            view.kind === "ado"
              ? onOpenWorkItems(view)
              : onPress({ ...viewLens(view), viewId: view.id })
          }
          {...(view.kind === "ado" ? {} : { pressed: activeViewId === view.id })}
          tooltip={
            view.kind === "ado"
              ? gt`${{ name: view.name }} in Work items`
              : gt`Apply ${{ name: view.name }}`
          }
        >
          {/* Initials, not the page icons: a pinned Work items view is one saved query, not the
              Work items page below. The tooltip names the view and where it opens. */}
          <span
            aria-hidden="true"
            className={cn(
              "flex size-5 items-center justify-center rounded-sm border text-3xs font-semibold",
              view.kind === "ado" ? "border-dashed border-current" : "border-current",
            )}
          >
            {railMonogram(view.name)}
          </span>
        </RailButton>
      ))}
    </div>
  );
}

/** Escape from the rail lands on the open thread's row, else the list's first row, when shown. */
function focusThreadList() {
  const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-sidebar-row]")).filter(
    (row) => row.checkVisibility(),
  );
  (rows.find((row) => row.getAttribute("aria-current") === "page") ?? rows[0])?.focus();
}

// Module level, so React keeps one ref callback and the toolbar keeps its focused control.
const attachRailToolbar = (node: HTMLElement | null) =>
  node ? installRovingToolbar(node, focusThreadList) : undefined;

export function PersistentRail({ onNewChat, onApplyFilter }: PersistentRailProps) {
  const gt = useGT();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const pages = useAppPageNavigation();
  const navItems = railNavItems({
    issuesSupported: useIssuesSupported(),
    pullRequestsSupported: usePullRequestsSupported(),
    hiddenEntries: useHiddenNavigationEntries()[0],
  });
  const press = (pressed: NeedsYouFilterState) => {
    const next = nextNeedsYouFilter(useNeedsYouFilterStore.getState(), pressed);
    // Only a cleared lens skips the list; a view that only orders still opens and applies it.
    if (next.viewId === null && !isLensFiltering(next)) applyListLens(next);
    else onApplyFilter(next);
  };
  const openAdoView = useOpenWorkItemsView();
  const withShortcut = (label: string, shortcut: string | null | undefined) =>
    shortcut ? `${label} (${shortcut})` : label;
  const nextNeedsYouShortcut = shortcutLabelForCommand(keybindings, "thread.nextNeedsYou");
  const needsYouHint = (label: string) =>
    nextNeedsYouShortcut
      ? gt`${{ label }} (next thread: ${{ shortcut: nextNeedsYouShortcut }})`
      : label;
  const navButtons: Record<RailNavItem, { label: string; icon: ReactNode; open: () => void }> = {
    "work-items": {
      label: gt`Board`,
      icon: <AzureDevOpsIcon />,
      open: () => pages.openWorkItems(),
    },
    "pull-requests": {
      label: gt`PRs`,
      icon: <PullRequestGlyph.pullRequest />,
      open: pages.openPullRequests,
    },
    usage: { label: gt`Usage`, icon: <ChartNoAxesColumnIcon />, open: pages.openUsage },
    settings: { label: gt`Settings`, icon: <SettingsIcon />, open: pages.openSettings },
  };

  return (
    <nav
      aria-label={gt`App`}
      className="relative z-20 hidden w-(--app-rail-width) shrink-0 flex-col items-center self-stretch border-r border-sidebar-border bg-sidebar text-sidebar-foreground md:flex"
      data-persistent-rail=""
    >
      {/* Clears the window controls and the floating sidebar toggle in the titlebar row. */}
      <div
        aria-hidden="true"
        className={cn(
          "h-[calc(var(--workspace-controls-top)+var(--workspace-topbar-height))] w-full shrink-0",
          isElectron && "drag-region",
        )}
      />
      {/* Short windows scroll the controls, so the page buttons at the bottom stay reachable.
          One Tab stop: arrow keys move between the controls, Escape returns to the thread list. */}
      <div
        aria-label={gt`App controls`}
        aria-orientation="vertical"
        className="flex min-h-0 w-full flex-1 flex-col overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        ref={attachRailToolbar}
        role="toolbar"
      >
        <div className="flex flex-col items-center gap-1 pb-2">
          <RailButton
            label={gt`Search`}
            onClick={() => openCommandPalette()}
            tooltip={withShortcut(
              gt`Search`,
              shortcutLabelForCommand(keybindings, "commandPalette.toggle"),
            )}
          >
            <SearchIcon />
          </RailButton>
          <RailButton
            label={gt`New chat`}
            onClick={onNewChat}
            tooltip={withShortcut(
              gt`New chat`,
              shortcutLabelForCommand(keybindings, "chat.new") ??
                shortcutLabelForCommand(keybindings, "chat.newLocal"),
            )}
          >
            <SquarePenIcon />
          </RailButton>
        </div>
        <NeedsYouControls onPress={press} shortcutHint={needsYouHint} />
        <RailFocusButtons />
        <PinnedViewButtons onOpenWorkItems={openAdoView} onPress={press} />
        <div className={cn(RAIL_GROUP, "mt-auto")}>
          {navItems.map((item) => (
            <RailButton key={item} label={navButtons[item].label} onClick={navButtons[item].open}>
              {navButtons[item].icon}
            </RailButton>
          ))}
          <ul className="flex w-full list-none flex-col items-center empty:hidden">
            <SidebarUpdatePill placement="rail" />
          </ul>
        </div>
      </div>
    </nav>
  );
}

/** The rail wired to the app: new chats start like the sidebar's, filters show the list first. */
export function AppPersistentRail() {
  const { open, setOpen } = useSidebar();
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const onNewChat = () => {
    // As the sidebar's New button: its project scope decides, except in the folder sidebar,
    // whose New ignores the scope.
    const settings = getClientSettings();
    startNewChat(
      {
        activeDraftThread,
        activeThread: activeThread ?? undefined,
        defaultProjectRef,
        handleNewThread,
      },
      {
        groups: readSidebarProjectGroups(),
        scopeKeys: settings.boringSidebarEnabled
          ? []
          : useUiStateStore.getState().sidebarProjectScopeKeys,
      },
    );
  };
  const onApplyFilter = (lens: NeedsYouFilterState) => {
    // The rail shows only beside the desktop sidebar, so the phone sheet never needs opening.
    if (!open) setOpen(true);
    applyListLens(lens, lens.viewId);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the saved-view shortcut for as long as the rail is mounted
  useEffect(
    () =>
      registerCommands({
        "sidebar.nextView": (event) => {
          const settings = getClientSettings();
          const views = uniqueSidebarViewsState(
            settings.sidebarSavedViews,
            settings.sidebarPinnedViewIds,
          ).views.filter((view) => view.kind === "threads");
          const id = nextSavedViewId(views, useNeedsYouFilterStore.getState().viewId);
          const view = views.find((candidate) => candidate.id === id);
          if (view === undefined) return false;
          event.preventDefault();
          if (event.repeat) return;
          if (!open) setOpen(true);
          applyListLens(viewLens(view), view.id);
        },
      }),
    [open, setOpen],
  );
  return <PersistentRail onApplyFilter={onApplyFilter} onNewChat={onNewChat} />;
}
