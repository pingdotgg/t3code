import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ForkBot, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, part, plural, useGT } from "gt-react";
import {
  BotIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  DoorOpenIcon,
  EyeIcon,
  EyeOffIcon,
  HistoryIcon,
  ListTodoIcon,
  ListTreeIcon,
  MessageCircleQuestionIcon,
  NetworkIcon,
  ReplyIcon,
} from "lucide-react";
import { Link, useNavigate } from "@tanstack/react-router";
import { createElement, lazy, type ReactNode, Suspense, useState } from "react";

import { useLocalStorage } from "../hooks/useLocalStorage";
import { useClientSettings } from "../hooks/useSettings";
import { cn } from "../lib/utils";
import {
  useForkBot,
  useForkBotNextRuns,
  useForkBotsLookup,
  useForkBotsPrefetch,
  useStartForkBotSessions,
} from "../state/forkBots";
import { requestConfirmDialog } from "../confirmDialog";
import {
  type BotGrouping,
  type BotGroupView,
  type BotNotice,
  type BotSectionRow,
  type BotThread,
  botAsksDue,
  botRowAsks,
  botRowOwed,
  botNotice,
  botRowState,
  resolveBotsSection,
  forkBotSessionTargets,
  ownedThreadsByBot,
} from "./Sidebar.forkBots.logic";
import type { SidebarListItem, SidebarListMarker } from "./Sidebar.logic";
import { ScheduledRelativeLabel } from "./settings/ScheduledRelativeLabel";
import type { ForkBotRowView } from "./sidebar/forkBotRow";
import { RelativeTimeLabel } from "./sidebar/SidebarThreadRow";
import { SortableSidebarMarker } from "./sidebar/SidebarListMarkers";
import {
  FORK_BOT_DEFAULT_STORED_LAYOUT,
  forkBotStoredLayout,
  resolveSidebarRowLayout,
  type SidebarRowToken,
} from "./sidebar/sidebarRowLayout";
import { CollapsibleSectionHeader } from "./ui/collapsible-section-header";
import { Spinner } from "./ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./ui/tooltip";

const BOTS_EXPANDED_KEY = "t3code:sidebar:bots-expanded";
const BOT_GROUPS_EXPANDED_KEY = "t3code:sidebar:bot-groups-expanded";
const BOT_GROUPS_REVEALED_KEY = "t3code:sidebar:bot-groups-revealed";
const BOTS_NEST_OWNED_KEY = "t3code:sidebar:bots-nest-owned";
const GroupNames = Schema.Array(Schema.String);

const botGroupMarker = (name: string): SidebarListMarker => `bot-group:${name}`;
const threadKeyOf = (thread: BotThread) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/** An owned thread under its bot keeps its own status and drops the bot-only items. */
const OWNED_ROW_VIEW = {
  indent: 1,
  dimmed: false,
  urgent: true,
  status: null,
  item: () => null,
  tooltipLine: null,
} satisfies ForkBotRowView;
const OWNED_UNDER_MEMBER_ROW_VIEW = { ...OWNED_ROW_VIEW, indent: 2 } satisfies ForkBotRowView;

/**
 * `nestable` are the open threads that may move under their owning bot while nesting is on.
 * Only the ones the section actually lists leave their own sections, so none drops out of sight.
 */
export function useBotsSection(
  bots: readonly EnvironmentThreadShell[],
  routeThreadKey: string | null,
  nestable: readonly EnvironmentThreadShell[],
) {
  const [expanded, setExpanded] = useLocalStorage(BOTS_EXPANDED_KEY, true, Schema.Boolean);
  const [nestOwned, setNestOwned] = useLocalStorage(BOTS_NEST_OWNED_KEY, false, Schema.Boolean);
  const [showAll, setShowAll] = useState(false);
  const [expandedGroups, setExpandedGroups] = useLocalStorage(
    BOT_GROUPS_EXPANDED_KEY,
    [],
    GroupNames,
  );
  const [revealedGroups, setRevealedGroups] = useLocalStorage(
    BOT_GROUPS_REVEALED_KEY,
    [],
    GroupNames,
  );
  useForkBotsPrefetch();
  const grouping = useForkBotsLookup(bots);
  const nextRunAt = useForkBotNextRuns(bots);
  const layout = resolveSidebarRowLayout(
    forkBotStoredLayout(useClientSettings((settings) => settings.forkBotRowLayoutV2)),
    FORK_BOT_DEFAULT_STORED_LAYOUT,
  );
  const section = resolveBotsSection(bots, {
    expanded,
    showAll,
    routeThreadKey,
    grouping,
    expandedGroups: new Set(expandedGroups),
    revealedGroups: new Set(revealedGroups),
    owned: nestOwned ? ownedThreadsByBot(nestable) : undefined,
  });
  const groupHeaders = new Map<string, BotGroupView<EnvironmentThreadShell>>();
  const ownedViews = new Map<string, ForkBotRowView>();
  const listItems = section.entries.map((entry): SidebarListItem => {
    if (entry.kind === "owned") {
      const key = threadKeyOf(entry.thread);
      ownedViews.set(key, entry.underMember ? OWNED_UNDER_MEMBER_ROW_VIEW : OWNED_ROW_VIEW);
      return { kind: "thread", key, section: "bots" };
    }
    if (entry.kind === "row") {
      return { kind: "thread", key: threadKeyOf(entry.row.thread), section: "bots" };
    }
    groupHeaders.set(botGroupMarker(entry.group.name), entry.group);
    return { kind: "marker", marker: botGroupMarker(entry.group.name) };
  });
  const toggleGroup = (name: string) =>
    setExpandedGroups((names) =>
      names.includes(name) ? names.filter((open) => open !== name) : [...names, name],
    );
  const toggleReveal = (name: string) =>
    setRevealedGroups((names) =>
      names.includes(name) ? names.filter((shown) => shown !== name) : [...names, name],
    );
  const nestedKeys = new Set(ownedViews.keys());
  const rowsByKey = new Map(section.rows.map((row) => [threadKeyOf(row.thread), row]));
  return {
    ...section,
    threads: bots,
    expanded,
    showAll,
    listItems,
    layout,
    groupHeaders,
    groupsKey: `${nestOwned}\n${expandedGroups.join("\n")}\n\n${revealedGroups.join("\n")}`,
    nestOwned,
    toggleNestOwned: () => setNestOwned((value) => !value),
    /** A list with the threads nested here taken out. */
    withoutNested: (list: readonly EnvironmentThreadShell[]) =>
      nestedKeys.size === 0 ? list : list.filter((thread) => !nestedKeys.has(threadKeyOf(thread))),
    toggleGroup,
    toggleReveal,
    toggle: () => setExpanded((value) => !value),
    toggleShowAll: () => setShowAll((value) => !value),
    /** The bot-only parts of one bot thread's row. */
    rowView: (thread: EnvironmentThreadShell) =>
      ownedViews.get(threadKeyOf(thread)) ??
      sidebarBotRow(thread, {
        row: rowsByKey.get(threadKeyOf(thread)),
        grouping,
        nextRunAt,
        onToggleGroup: toggleGroup,
        onToggleReveal: toggleReveal,
      }),
  };
}

const DOCK_LIMIT = 4;

/** The tray's bottom edge; the rounded panel replaces a divider line. */
export function BotsEnd() {
  return (
    <SortableSidebarMarker
      marker="bots-end"
      data-testid="sidebar-bots-end"
      className="pointer-events-none mb-2 h-px rounded-b-lg bg-sidebar-control-surface"
    />
  );
}

export function BotsHeader(props: {
  readonly section: ReturnType<typeof useBotsSection>;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const { section } = props;
  const gt = useGT();
  const label = gt({ context: "sidebar section" })`Bots`;
  // The eye shows what the section shows now: open when every bot is listed, crossed out while quiet
  // bots are hidden. The tooltip names that state and what a click does.
  const showAllLabel = section.showAll
    ? gt({ context: "sidebar bots section" })`Showing all bots. Click to hide quiet ones`
    : gt({ context: "sidebar bots section" })`Quiet bots hidden. Click to show all`;
  const nestLabel = section.nestOwned
    ? gt({
        context: "sidebar bots section",
      })`Owned threads nest under their bots. Click to list them in place`
    : gt({
        context: "sidebar bots section",
      })`Owned threads listed in place. Click to nest them under their bots`;
  const mapLabel = gt({ context: "sidebar bots section" })`Open the bots map`;
  const sessionLabel = gt({ context: "sidebar bots section" })`Start /here with every bot`;
  const questionsLabel = gt({ context: "sidebar bots section" })`Answer every bot's questions`;
  const startSessions = useStartForkBotSessions();
  const navigate = useNavigate();
  const sessionTargets = forkBotSessionTargets(section.threads);
  const startAllSessions = async () => {
    const message = `${gt`Start /here with ${{ count: sessionTargets.length }} bots?`}\n${gt`Each bot starts a live session in its own thread.`}`;
    const confirmed = (await requestConfirmDialog(message)) ?? window.confirm(message);
    if (!confirmed) return;
    await startSessions(sessionTargets);
    await navigate({ to: "/bots/questions" });
  };
  const dock = section.expanded ? [] : section.needsYou;
  return (
    <SortableSidebarMarker
      marker="bots-header"
      data-testid="sidebar-bots-header"
      className="relative -mb-px flex items-center rounded-t-lg bg-sidebar-control-surface px-0.5 pt-0.5 pb-px"
    >
      <CollapsibleSectionHeader
        data-sidebar-row="shelf:bots"
        data-testid="sidebar-bots-shelf-toggle"
        onClick={section.toggle}
        expanded={section.expanded}
        accessory={
          <span className="inline-flex items-center gap-1.5 font-normal tabular-nums">
            {section.working ? <Spinner size="xs" /> : null}
            {section.expanded ? section.needsYouCount : null}
          </span>
        }
      >
        {label}
      </CollapsibleSectionHeader>
      {dock.length > 0 ? (
        // Siblings of the toggle, not inside it; the hidden label lines the chips up after "Bots".
        <div className="pointer-events-none absolute inset-x-0.5 top-0.5 bottom-px flex items-center gap-1 px-2 text-xs font-medium">
          <span aria-hidden className="invisible me-1">
            {label}
          </span>
          {dock.slice(0, DOCK_LIMIT).map((thread) => (
            <BotDockChip key={thread.id} thread={thread} onOpenThread={props.onOpenThread} />
          ))}
          {dock.length > DOCK_LIMIT ? (
            <span className="text-sidebar-muted-foreground tabular-nums">
              +{dock.length - DOCK_LIMIT}
            </span>
          ) : null}
        </div>
      ) : null}
      {sessionTargets.length > 0 ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={sessionLabel}
                onClick={() => void startAllSessions()}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
              />
            }
          >
            <DoorOpenIcon className="size-3" />
          </TooltipTrigger>
          <TooltipPopup side="top">{sessionLabel}</TooltipPopup>
        </Tooltip>
      ) : null}
      <Tooltip>
        <TooltipTrigger
          render={
            <Link
              to="/bots/questions"
              aria-label={questionsLabel}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            />
          }
        >
          <MessageCircleQuestionIcon className="size-3" />
        </TooltipTrigger>
        <TooltipPopup side="top">{questionsLabel}</TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <Link
              to="/settings/bots"
              hash="fork-bots-map"
              aria-label={mapLabel}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            />
          }
        >
          <NetworkIcon className="size-3" />
        </TooltipTrigger>
        <TooltipPopup side="top">{mapLabel}</TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={nestLabel}
              aria-pressed={section.nestOwned}
              onClick={section.toggleNestOwned}
              className={cn(
                "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                section.nestOwned ? "text-sidebar-foreground" : "text-sidebar-muted-foreground",
              )}
            />
          }
        >
          <ListTreeIcon className="size-3" />
        </TooltipTrigger>
        <TooltipPopup side="top">{nestLabel}</TooltipPopup>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={showAllLabel}
              aria-pressed={section.showAll}
              onClick={section.toggleShowAll}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            />
          }
        >
          {section.showAll ? <EyeIcon className="size-3" /> : <EyeOffIcon className="size-3" />}
        </TooltipTrigger>
        <TooltipPopup side="top">{showAllLabel}</TooltipPopup>
      </Tooltip>
    </SortableSidebarMarker>
  );
}

function BotDockChip(props: {
  readonly thread: BotThread;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const { thread } = props;
  const bot = useForkBot(thread.environmentId, thread.botId);
  const notice = botNotice(botRowState(thread));
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={thread.title}
            onClick={() => props.onOpenThread(scopeThreadRef(thread.environmentId, thread.id))}
            className="pointer-events-auto relative inline-flex size-5.5 shrink-0 cursor-pointer items-center justify-center rounded-md bg-card ring-1 ring-inset ring-sidebar-border/70 hover:bg-sidebar-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          />
        }
      >
        <ForkBotIcon bot={bot} className="size-3" />
        {notice === null ? null : (
          <span
            aria-hidden
            className={cn(
              "absolute -top-0.5 -right-0.5 size-1.5 rounded-full ring-2 ring-sidebar-control-surface",
              NOTICE_DOT_CLASS[notice],
            )}
          />
        )}
      </TooltipTrigger>
      <TooltipPopup side="bottom">{thread.title}</TooltipPopup>
    </Tooltip>
  );
}

// All lucide icons load as one chunk, only once a bot names an icon.
const LucideBotIcon = lazy(() =>
  import("../lib/lucideIconByName").then(({ lucideIconByName }) => ({
    default: function LucideBotIcon(props: { name: string; className: string }) {
      return createElement(lucideIconByName(props.name) ?? BotIcon, { className: props.className });
    },
  })),
);

export function ForkBotIcon(props: {
  readonly bot: Pick<ForkBot, "icon" | "color"> | null;
  readonly className?: string;
}) {
  const className = cn("size-3.5 shrink-0", props.className);
  const icon = props.bot?.icon;
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0", props.bot?.color === undefined && "text-icon-muted")}
      style={props.bot?.color === undefined ? undefined : { color: props.bot.color }}
    >
      {icon === undefined ? (
        <BotIcon className={className} />
      ) : (
        <Suspense fallback={<BotIcon className={className} />}>
          <LucideBotIcon name={icon} className={className} />
        </Suspense>
      )}
    </span>
  );
}

function SidebarBotIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: string | null;
}) {
  return <ForkBotIcon bot={useForkBot(props.environmentId, props.botId)} />;
}

const NOTICE_DOT_CLASS = {
  asking: "bg-warning",
  replied: "bg-primary",
  failed: "bg-error",
} satisfies Record<BotNotice, string>;

/** The bot answered a run the user started; opening the row scrolls to that answer. */
function BotRepliedStatus() {
  const gt = useGT();
  return (
    <span className="inline-flex items-center gap-1 font-medium text-primary">
      <ReplyIcon aria-hidden className="size-3.5 shrink-0" />
      {gt({ context: "bot status: answered the user's message" })`Replied`}
    </span>
  );
}

function BotFailedStatus() {
  const gt = useGT();
  return (
    <span className="inline-flex items-center gap-1 font-medium text-error-foreground">
      <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      {gt({ context: "thread status" })`Failed`}
    </span>
  );
}

/** A count on a bot's row, explained on hover; tinted when something is due within 48 hours. */
function BotCountPill(props: {
  readonly label: string;
  readonly due: boolean;
  readonly outlined?: boolean;
  readonly icon?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={props.label}
            className={cn(
              "inline-flex h-4 min-w-4 shrink-0 items-center justify-center gap-0.5 rounded-full px-1.5 text-2xs font-semibold tabular-nums",
              props.outlined
                ? props.due
                  ? "border border-warning/50 text-warning-foreground"
                  : "border border-border text-muted-foreground"
                : props.due
                  ? "bg-warning/20 text-warning-foreground"
                  : "bg-secondary text-secondary-foreground",
            )}
          />
        }
      >
        {props.icon}
        {props.children}
      </TooltipTrigger>
      <TooltipPopup side="top">{props.label}</TooltipPopup>
    </Tooltip>
  );
}

/** Decisions only the user can make. */
export function BotAsksBadge(props: { readonly count: number; readonly due: boolean }) {
  const gt = useGT();
  if (props.count === 0) return null;
  const label = props.due
    ? gt`${plural(
        { count: props.count },
        {
          one: part`${{ count: props.count }} decision waiting on you, due soon`,
          other: part`${{ count: props.count }} decisions waiting on you, one due soon`,
        },
      )}`
    : gt`${plural(
        { count: props.count },
        {
          one: part`${{ count: props.count }} decision waiting on you`,
          other: part`${{ count: props.count }} decisions waiting on you`,
        },
      )}`;
  return (
    <BotCountPill label={label} due={props.due}>
      {props.count}
    </BotCountPill>
  );
}

/** To-dos only the user can do, such as replies and calls: an outlined pill beside the asks. */
export function BotTodosBadge(props: {
  readonly count: number;
  readonly asks: number;
  readonly due: boolean;
}) {
  const gt = useGT();
  if (props.count === 0) return null;
  const label = gt`${plural(
    { count: props.count },
    {
      one: part`${{ count: props.count }} to-do only you can do, like a reply or a call`,
      other: part`${{ count: props.count }} to-dos only you can do, like replies or calls`,
    },
  )}`;
  return (
    <BotCountPill
      label={label}
      // The asks pill already carries the tint when both are counted.
      due={props.due && props.asks === 0}
      outlined
      icon={<ListTodoIcon aria-hidden className="size-2.5 shrink-0" />}
    >
      {props.count}
    </BotCountPill>
  );
}

function SidebarBotLastRun(props: { readonly timestamp: string | null }) {
  if (props.timestamp === null) return null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <HistoryIcon aria-hidden className="size-3 shrink-0 stroke-muted-foreground" />
      <div className="min-w-0 truncate text-foreground/75">
        <T>
          Last run <RelativeTimeLabel timestamp={props.timestamp} />
        </T>
      </div>
    </div>
  );
}

function BotGroupChevron(props: { readonly open: boolean }) {
  return (
    <ChevronRightIcon
      aria-hidden
      className={cn(
        "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
        props.open && "rotate-90",
      )}
    />
  );
}

/** A collapsed group's spinner, and a dot for each member waiting on the user or failed. */
function BotGroupSignal(props: { readonly group: BotGroupView<BotThread> }) {
  const { group } = props;
  if (!group.working && group.notices.length === 0) return null;
  return (
    <span className="inline-flex items-center gap-1.5">
      {group.working ? <Spinner size="xs" tone="muted" /> : null}
      {group.notices.length > 0 ? (
        <span aria-hidden className="inline-flex items-center gap-0.5">
          {group.notices.slice(0, DOCK_LIMIT).map((notice, index) => (
            <span
              // oxlint-disable-next-line react/no-array-index-key -- dots carry no identity of their own
              key={index}
              className={cn("size-1.5 rounded-full", NOTICE_DOT_CLASS[notice])}
            />
          ))}
        </span>
      ) : null}
    </span>
  );
}

/** The row of a group with no lead bot; it only expands and collapses. */
/** Shows or hides one open group's quiet members; the section's Show all covers every group. */
function BotGroupRevealButton(props: {
  readonly group: BotGroupView<BotThread>;
  readonly onToggle: (name: string) => void;
  readonly className?: string;
}) {
  const gt = useGT();
  const { group } = props;
  const label = group.revealed
    ? gt`Showing all in ${{ group: group.label }}. Click to hide quiet ones`
    : gt`Quiet bots in ${{ group: group.label }} hidden. Click to show all`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-pressed={group.revealed}
            onClick={(event) => {
              event.stopPropagation();
              props.onToggle(group.name);
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              props.className,
            )}
          />
        }
      >
        {group.revealed ? <EyeIcon className="size-3.5" /> : <EyeOffIcon className="size-3.5" />}
      </TooltipTrigger>
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

export function BotGroupHeader(props: {
  readonly marker: SidebarListMarker;
  readonly group: BotGroupView<BotThread>;
  readonly onToggle: (name: string) => void;
  readonly onToggleReveal: (name: string) => void;
}) {
  const { group } = props;
  const bot = useForkBot(group.iconThread.environmentId, group.iconThread.botId);
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid="sidebar-bot-group"
      className="group/bot-group relative -mb-px bg-sidebar-control-surface px-0.5 pb-px"
    >
      <button
        type="button"
        aria-expanded={group.open}
        onClick={() => props.onToggle(group.name)}
        className={cn(
          "flex h-7 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-start text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          !group.open &&
            group.notices.length === 0 &&
            group.asks === 0 &&
            !group.working &&
            "opacity-55",
        )}
      >
        <span className="inline-flex shrink-0 items-center gap-1">
          <BotGroupChevron open={group.open} />
          <ForkBotIcon bot={bot} />
        </span>
        <span className="min-w-0 truncate text-sm font-medium">{group.name}</span>
        {group.open ? null : <BotAsksBadge count={group.asks} due={group.due} />}
        {group.open ? null : <BotTodosBadge count={group.owed} asks={group.asks} due={group.due} />}
        <span className="flex-1" />
        {group.open ? null : <BotGroupSignal group={group} />}
      </button>
      {/* A sibling of the header's button, which cannot hold another; shown on hover or focus. */}
      {group.canReveal ? (
        <BotGroupRevealButton
          group={group}
          onToggle={props.onToggleReveal}
          // Shown on hover, and always while the group shows its quiet bots, so that state is never hidden.
          className={cn(
            "absolute inset-y-0.5 end-2 px-1 opacity-0 group-hover/bot-group:opacity-100 focus-visible:opacity-100",
            group.revealed && "opacity-100",
          )}
        />
      ) : null}
    </SortableSidebarMarker>
  );
}

const TEXT_ITEM_CLASS_NAME =
  "min-w-0 max-w-max basis-0 grow-[100] truncate text-secondary-label text-xs";

/** What a bot row draws beyond an ordinary thread card: its own items, status, and dimming. */
export function sidebarBotRow(
  thread: BotThread,
  input: {
    readonly row: BotSectionRow<BotThread> | undefined;
    readonly grouping: (thread: BotThread) => BotGrouping | null;
    readonly nextRunAt: (thread: BotThread) => string | null;
    readonly onToggleGroup: (name: string) => void;
    readonly onToggleReveal: (name: string) => void;
  },
): ForkBotRowView {
  const { row } = input;
  const state = row?.state ?? botRowState(thread);
  const group = row?.group;
  const collapsed = group !== undefined && !group.open;
  const lastRun = thread.latestRun?.completedAt ?? thread.latestRun?.startedAt ?? null;
  const icon = <SidebarBotIcon environmentId={thread.environmentId} botId={thread.botId} />;
  const item = (token: SidebarRowToken) => {
    switch (token.id) {
      case "botIcon":
        if (group !== undefined) {
          return (
            <span className="inline-flex shrink-0 items-center gap-1">
              <button
                type="button"
                aria-label={group.name}
                aria-expanded={group.open}
                onClick={(event) => {
                  event.stopPropagation();
                  input.onToggleGroup(group.name);
                }}
                onKeyDown={(event) => event.stopPropagation()}
                className="-m-1 inline-flex cursor-pointer rounded-sm p-1 hover:bg-sidebar-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <BotGroupChevron open={group.open} />
              </button>
              {icon}
            </span>
          );
        }
        // An ungrouped row keeps a chevron's width beside groups, so the icons line up.
        return row?.gutter ? (
          <span className="inline-flex shrink-0 items-center gap-1">
            <span aria-hidden className="size-3 shrink-0" />
            {icon}
          </span>
        ) : (
          icon
        );
      case "botAsks":
        return collapsed ? (
          <BotAsksBadge count={group.asks} due={group.due} />
        ) : (
          <BotAsksBadge count={botRowAsks(state, thread)} due={botAsksDue(thread)} />
        );
      case "botOwed":
        return collapsed ? (
          <BotTodosBadge count={group.owed} asks={group.asks} due={group.due} />
        ) : (
          <BotTodosBadge
            count={botRowOwed(state, thread)}
            asks={botRowAsks(state, thread)}
            due={botAsksDue(thread)}
          />
        );
      case "botStatus":
        return thread.botReport?.status ? (
          <span className={TEXT_ITEM_CLASS_NAME}>{thread.botReport.status}</span>
        ) : null;
      case "botNextRun": {
        const next = input.nextRunAt(thread);
        return next === null ? null : (
          <span className="inline-flex shrink-0 items-center gap-1 text-secondary-label text-xs">
            <CalendarClockIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
            <ScheduledRelativeLabel value={next} />
          </span>
        );
      }
      case "botGroup": {
        const name = input.grouping(thread)?.group;
        return name === undefined ? null : <span className={TEXT_ITEM_CLASS_NAME}>{name}</span>;
      }
      // ponytail: "botHubReport" renders nothing until a hub report reaches the client.
      default:
        return null;
    }
  };
  return {
    label:
      group === undefined ? undefined : (
        <span className="min-w-0 truncate text-start text-sm font-medium text-foreground">
          {group.label}
        </span>
      ),
    indent: row?.inGroup ? 1 : 0,
    dimmed: row?.dimmed ?? state === "quiet",
    urgent: state === "asking",
    status:
      collapsed && (group.working || group.notices.length > 0) ? (
        <BotGroupSignal group={group} />
      ) : state === "replied" ? (
        <BotRepliedStatus />
      ) : state === "failed" ? (
        <BotFailedStatus />
      ) : state === "working" ? (
        <Spinner size="xs" tone="muted" />
      ) : group?.revealed ? (
        // A lead whose group shows its quiet bots says so where the time sits; hover offers the toggle.
        <EyeIcon aria-hidden className="size-3.5 text-muted-foreground" />
      ) : null,
    item,
    tooltipLine: <SidebarBotLastRun timestamp={lastRun} />,
    ...(group?.canReveal
      ? {
          hoverAction: (
            <BotGroupRevealButton
              group={group}
              onToggle={input.onToggleReveal}
              className="px-1.5"
            />
          ),
        }
      : {}),
  };
}
