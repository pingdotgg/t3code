import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentThreadFolder } from "@t3tools/client-runtime/state/thread-folders";
import { resolveThreadCurrentPullRequestLink } from "@t3tools/client-runtime/thread-pull-requests";
import { AuthOrchestrationOperateScope, type ProjectIconOverride } from "@t3tools/contracts";
import type { SidebarThreadFolderStyle, TimestampFormat } from "@t3tools/contracts/settings";
import {
  AlarmClockIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleDotDashedIcon,
  FolderClosedIcon,
  FolderOpenIcon,
  FolderSymlinkIcon,
  PinIcon,
  SquarePenIcon,
  Undo2Icon,
} from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  memo,
  useRef,
  useState,
  type ReactNode,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";

import { cn } from "~/lib/utils";
import { m, type MessageResolver } from "../../i18n/messages";
import { projectIconColorClassName, projectIconTintClassName } from "../../projectIconColors";
import { useEnvironmentScope } from "../../state/session";
import { requestThreadFolderRename, useThreadFolderRenameKey } from "../../state/threadFolders";
import { useUiStateStore } from "../../uiStateStore";
import { ProjectIconOverrideGlyph } from "../ProjectFavicon";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { resolveSidebarFolderTally, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import type { SnoozePreset } from "../Sidebar.snooze";
import { formatShortTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { SnoozeMenuButton } from "./SidebarThreadRow";

const FOLDER_TALLY_CLASS_NAME = {
  attention: { dot: "bg-warning", text: "text-warning-foreground" },
  failed: { dot: "bg-error", text: "text-error-foreground" },
  unread: { dot: "bg-success", text: "text-success-foreground" },
  working: { dot: "bg-info", text: "text-info-foreground" },
  waiting: { dot: null, text: "text-sidebar-muted-foreground" },
} as const;

const FOLDER_TALLY_LABEL = {
  attention: (count: number) =>
    msg("{count} need you", { count, $context: "threads in a folder that need the user" }),
  failed: (count: number) =>
    msg("{count} failed", { count, $context: "threads in a folder that failed" }),
  unread: (count: number) =>
    msg("{count} done", { count, $context: "threads in a folder that finished, unread" }),
  working: (count: number) =>
    msg("{count} working", { count, $context: "threads in a folder that are running" }),
  waiting: (count: number) =>
    msg("{count} waiting", { count, $context: "threads in a folder that are waiting" }),
} as const;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** A wake time short enough for a folder header: "10:30 AM", "Tue 9:00", or a date past a week. */
function threadFolderWakeLabel(wakeAt: string, timestampFormat: TimestampFormat): string {
  const wake = new Date(wakeAt);
  const now = new Date();
  const time = formatShortTimestamp(wakeAt, timestampFormat);
  if (wake.toDateString() === now.toDateString()) return time;
  if (wake.getTime() - now.getTime() < WEEK_MS) {
    return `${wake.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  }
  return formatUpcomingTimestamp(wakeAt, timestampFormat);
}

/** "3 snoozed · Tue 9:00 · 1 settled": the parked members an open folder folds away. */
export function threadFolderParkedLabel(
  parked: {
    readonly snoozedCount: number;
    readonly settledCount: number;
    readonly nextWakeAt: string | null;
  },
  timestampFormat: TimestampFormat,
  resolve: MessageResolver = m,
): string {
  return [
    ...(parked.snoozedCount > 0
      ? [
          resolve(
            msg("{count} snoozed", {
              count: parked.snoozedCount,
              $context: "snoozed threads in a folder",
            }),
          ),
        ]
      : []),
    ...(parked.snoozedCount > 0 && parked.nextWakeAt !== null
      ? [threadFolderWakeLabel(parked.nextWakeAt, timestampFormat)]
      : []),
    ...(parked.settledCount > 0
      ? [
          resolve(
            msg("{count} settled", {
              count: parked.settledCount,
              $context: "settled threads in a folder",
            }),
          ),
        ]
      : []),
  ].join(" · ");
}

const DOUBLE_CLICK_WINDOW_MS = 500;
const MAX_NAME_LENGTH = 80;

export function sidebarThreadFolderRowId(folderKey: string) {
  return `thread-folder:${folderKey}`;
}

export function threadFolderTintClassName(icon: ProjectIconOverride | null) {
  return icon && icon.kind !== "emoji"
    ? projectIconTintClassName(icon.color)
    : "bg-sidebar-foreground/[0.05]";
}

/** Cards tint each member row; tabs draw a line in the folder's color beside them instead. */
export function threadFolderMemberClassName(
  icon: ProjectIconOverride | null,
  style: SidebarThreadFolderStyle,
) {
  if (style === "cards") {
    // The row sets its own text color, so the folder color reaches only the guide line.
    return cn(
      threadFolderTintClassName(icon),
      "relative ps-5 before:pointer-events-none before:absolute before:inset-y-0 before:start-[15px] before:w-px before:bg-current/40",
      icon && icon.kind !== "emoji"
        ? projectIconColorClassName(icon.color)
        : "text-sidebar-muted-foreground",
    );
  }
  // The row sets its own text color, so this color reaches only the line.
  // Rows clip paint (content-visibility), so -mt-px closes the list gap to join the lines.
  return cn(
    "relative -mt-px ps-5 before:pointer-events-none before:absolute before:inset-y-0 before:start-2.5 before:w-0.5 before:bg-current/50",
    icon && icon.kind !== "emoji"
      ? projectIconColorClassName(icon.color)
      : "text-sidebar-muted-foreground",
  );
}

/** A subfolder's rows sit one more level in, inside the parent's card, beside a thin guide line. */
export function threadSubfolderMemberClassName(
  parentIcon: ProjectIconOverride | null,
  style: SidebarThreadFolderStyle,
) {
  return cn(
    threadFolderMemberClassName(parentIcon, style),
    "ps-10 after:pointer-events-none after:absolute after:inset-y-0 after:start-[35px] after:w-px after:bg-sidebar-muted-foreground/30",
  );
}

function hasVisiblePullRequest(thread: EnvironmentThreadShell) {
  return (
    resolveThreadCurrentPullRequestLink(thread.pullRequests) !== null ||
    thread.linkedPullRequest != null ||
    thread.branchPullRequest != null
  );
}

// Mounted only while renaming, so each rename starts from the current name.
function FolderRenameInput(props: {
  name: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(props.name);
  // Enter and Escape blur the input as it unmounts; that blur must not commit again.
  const settledRef = useRef(false);
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit(draft);
    } else if (event.key === "Escape") {
      event.preventDefault();
      settledRef.current = true;
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      value={draft}
      dir="auto"
      maxLength={MAX_NAME_LENGTH}
      aria-label={gt("Folder name")}
      onChange={(event) => setDraft(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit(draft);
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className="min-w-0 flex-1 rounded-sm border border-input bg-card px-1 text-sm font-medium text-card-foreground outline-none focus:border-foreground"
    />
  );
}

function FolderActionButton(props: {
  label: string;
  className: string;
  onPress: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={props.label}
            onClick={(event) => {
              event.stopPropagation();
              props.onPress();
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            className={props.className}
          />
        }
      >
        {props.children}
      </TooltipTrigger>
      <TooltipPopup side="top">{props.label}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * The top of a thread folder's card. It is one flat `<li>` carrying the tint; the
 * member rows that follow it in the list carry the same tint and close the card.
 * A subfolder's header sits inside its parent's card, one level in.
 */
export const SidebarThreadFolderHeader = memo(function SidebarThreadFolderHeader(props: {
  folder: EnvironmentThreadFolder;
  folderKey: string;
  /** The parent folder's key for a subfolder, else null. */
  parentKey: string | null;
  /** A subfolder's place in its parent's card: the parent's tint and guide line. */
  cardClassName: string | null;
  /** Nothing of this folder's card follows the header. */
  closesCard: boolean;
  /** Shown while a dragged folder hovers this one's middle, where a drop would nest it. */
  nestHint: { readonly text: string; readonly valid: boolean } | null;
  style: SidebarThreadFolderStyle;
  /** Shelf folders: snoozed ones fade, settled ones turn grey. */
  placement: "open" | "snoozed" | "settled";
  collapsed: boolean;
  threads: readonly EnvironmentThreadShell[];
  hiddenThreads: readonly EnvironmentThreadShell[];
  /** Pinned, active and working members: the ones the header tally counts. */
  liveThreads: readonly EnvironmentThreadShell[];
  /** The soonest wake of a folder on the Snoozed shelf. */
  nextWakeAt: string | null;
  timestampFormat: TimestampFormat;
  isDropTarget: boolean;
  isDragging: boolean;
  /** Where a dragged folder would land relative to this one. */
  reorderMark: "before" | "after" | null;
  onDragStart: (folder: EnvironmentThreadFolder, event: PointerEvent) => void;
  /** Settles every thread, or un-settles a settled folder; null hides the button. */
  settleAction: "settle" | "unsettle" | null;
  onSettle: (folder: EnvironmentThreadFolder, action: "settle" | "unsettle") => void;
  /** Snoozes every member that can be, or wakes a snoozed folder; null hides the button. */
  snoozeAction: "snooze" | "wake" | null;
  onSnooze: (folder: EnvironmentThreadFolder, preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  onWake: (folder: EnvironmentThreadFolder) => void;
  onToggle: (folderKey: string) => void;
  onRename: (folder: EnvironmentThreadFolder, name: string) => void;
  onContextMenu: (folder: EnvironmentThreadFolder, position: { x: number; y: number }) => void;
  /** Starts a thread in the folder's working directory; shown only when it has one. */
  onNewThread: (folder: EnvironmentThreadFolder) => void;
}) {
  const { folder, folderKey, collapsed, threads, onToggle } = props;
  const gt = useGT();
  const messages = useMessages();
  const canOperate = useEnvironmentScope(folder.environmentId, AuthOrchestrationOperateScope);
  const isRenaming = useThreadFolderRenameKey() === folderKey;
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const icon = props.placement === "settled" ? null : folder.icon;
  const color = icon && icon.kind !== "emoji" ? icon.color : null;
  const nameClassName = cn(
    color ? projectIconColorClassName(color) : "text-sidebar-foreground",
    props.placement === "settled" && "text-sidebar-muted-foreground",
  );
  const [snoozeMenuOpen, setSnoozeMenuOpen] = useState(false);
  const pullRequestCount = collapsed ? threads.filter(hasVisiblePullRequest).length : 0;
  const tally = resolveSidebarFolderTally(
    props.liveThreads.map((thread) => ({
      ...thread,
      lastVisitedAt: resolveThreadLastVisitedAt(
        thread.lastVisitedAt,
        localLastVisitedAtById[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      ),
    })),
  );
  const wakeLabel =
    props.nextWakeAt === null
      ? null
      : threadFolderWakeLabel(props.nextWakeAt, props.timestampFormat);
  const label = [
    folder.pinnedAt != null
      ? gt("{name} folder, pinned", { name: folder.name })
      : gt("{name} folder", { name: folder.name }),
    gt("{count, plural, one {{count} thread} other {{count} threads}}", {
      count: threads.length,
    }),
    ...tally.map((entry) => messages(FOLDER_TALLY_LABEL[entry.status](entry.count))),
    ...(wakeLabel === null ? [] : [gt("wakes {time}", { time: wakeLabel })]),
    ...(folder.workspaceRoot === null
      ? []
      : [gt("works in {directory}", { directory: folder.workspaceRoot })]),
    ...(pullRequestCount > 0
      ? [
          gt("{count, plural, one {{count} pull request} other {{count} pull requests}}", {
            count: pullRequestCount,
          }),
        ]
      : []),
  ].join(", ");
  const showActions = !isRenaming && canOperate;
  const canStartThread = showActions && folder.workspaceRoot !== null;
  // Hover swaps the numbers for the actions; an open snooze menu keeps them shown.
  const numbersClassName = cn(
    showActions &&
      (props.settleAction !== null || props.snoozeAction !== null || canStartThread) &&
      "group-has-focus-visible/thread-folder:hidden group-hover/thread-folder:hidden",
    snoozeMenuOpen && "hidden",
  );
  const actionClassName = cn(
    "hidden size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-sidebar-muted-foreground hover:text-sidebar-foreground group-has-focus-visible/thread-folder:inline-flex group-hover/thread-folder:inline-flex pointer-coarse:inline-flex",
    snoozeMenuOpen && "inline-flex",
  );
  const Icon = collapsed ? FolderClosedIcon : FolderOpenIcon;

  // Folds made by the clicks of a rename double-click, so the double-click can undo them.
  // Touch reports every tap as a first click, so this counts folds instead of `event.detail`.
  const foldClicksRef = useRef({ count: 0, at: 0 });
  const handleClick = (event: ReactMouseEvent) => {
    if (isRenaming || event.detail > 1) return;
    const now = event.timeStamp;
    const clicks = foldClicksRef.current;
    foldClicksRef.current = {
      count: now - clicks.at < DOUBLE_CLICK_WINDOW_MS ? clicks.count + 1 : 1,
      at: now,
    };
    onToggle(folderKey);
  };
  const handleDoubleClick = (event: ReactMouseEvent) => {
    if (isRenaming || !canOperate) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (foldClicksRef.current.count % 2 === 1) onToggle(folderKey);
    foldClicksRef.current = { count: 0, at: 0 };
    requestThreadFolderRename(folderKey);
  };
  const handleKeyDown = (event: ReactKeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "F2" && canOperate) {
      event.preventDefault();
      requestThreadFolderRename(folderKey);
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onToggle(folderKey);
  };

  return (
    <li
      data-thread-selection-safe
      data-testid="sidebar-thread-folder"
      data-thread-folder-drop={folderKey}
      className={cn(
        "group/thread-folder list-none",
        props.cardClassName === null
          ? [
              "mt-2 first:mt-0",
              props.style === "tabs"
                ? "rounded-md"
                : [
                    props.closesCard ? "rounded-lg" : "rounded-t-lg",
                    threadFolderTintClassName(icon),
                  ],
            ]
          : [
              props.cardClassName,
              props.closesCard && props.style === "cards" && "rounded-b-lg pb-1",
            ],
        props.isDropTarget && "ring-2 ring-inset ring-primary/70",
        props.isDragging && "opacity-60",
        props.placement === "snoozed" && !props.isDragging && "opacity-75",
        (props.reorderMark !== null || props.nestHint !== null) && "relative",
      )}
    >
      {props.nestHint === null ? null : (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute end-2 top-full z-20 mt-0.5 rounded-md px-1.5 py-0.5 text-2xs font-medium whitespace-nowrap shadow-sm",
            props.nestHint.valid
              ? "bg-primary text-primary-foreground"
              : "bg-secondary text-muted-foreground",
          )}
        >
          {props.nestHint.text}
        </span>
      )}
      {props.reorderMark !== null ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-x-1 h-0.5 rounded-full bg-primary",
            props.reorderMark === "before" ? "-top-1.5" : "-bottom-1.5",
          )}
        />
      ) : null}
      <div
        role={isRenaming ? undefined : "treeitem"}
        tabIndex={-1}
        data-sidebar-row={sidebarThreadFolderRowId(folderKey)}
        data-sidebar-parent={
          props.parentKey === null ? undefined : sidebarThreadFolderRowId(props.parentKey)
        }
        aria-expanded={isRenaming ? undefined : !collapsed}
        aria-label={isRenaming ? undefined : label}
        className={cn(
          "mx-0.5 flex cursor-pointer items-center gap-2 rounded-md px-2 text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          props.parentKey === null ? "h-9" : "h-8",
          props.style === "tabs"
            ? cn(nameClassName, "bg-current/15 hover:bg-current/22")
            : "hover:bg-sidebar-row-hover/70",
        )}
        onClick={handleClick}
        onPointerDown={(event) => {
          if (!isRenaming && canOperate) props.onDragStart(folder, event.nativeEvent);
        }}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
        onContextMenu={(event) => {
          event.preventDefault();
          props.onContextMenu(folder, { x: event.clientX, y: event.clientY });
        }}
      >
        {isRenaming ? null : (
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "-me-1 size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
              !collapsed && "rotate-90",
            )}
          />
        )}
        <span
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-[25%]",
            icon?.kind !== "monogram" && "bg-current/14",
            nameClassName,
          )}
        >
          {icon ? (
            <ProjectIconOverrideGlyph
              icon={icon}
              className={icon.kind === "monogram" ? "size-5" : "size-3.5"}
            />
          ) : (
            <Icon aria-hidden className="size-3.5" />
          )}
        </span>
        {isRenaming ? (
          <FolderRenameInput
            name={folder.name}
            onCommit={(name) => {
              const trimmed = name.trim();
              if (trimmed !== "" && trimmed !== folder.name) props.onRename(folder, trimmed);
              requestThreadFolderRename(null);
            }}
            onCancel={() => requestThreadFolderRename(null)}
          />
        ) : (
          <span
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1 text-sm",
              props.parentKey === null ? "font-semibold" : "font-medium",
              nameClassName,
            )}
          >
            {folder.pinnedAt != null ? (
              <PinIcon aria-hidden className="size-3 shrink-0 opacity-60" />
            ) : null}
            <span className="min-w-0 truncate">{folder.name}</span>
            {folder.workspaceRoot === null ? null : (
              <Tooltip>
                <TooltipTrigger
                  render={<span className="inline-flex shrink-0 items-center opacity-60" />}
                >
                  <FolderSymlinkIcon aria-hidden className="size-3" />
                </TooltipTrigger>
                <TooltipPopup side="top">
                  <span className="font-mono text-xs">{folder.workspaceRoot}</span>
                </TooltipPopup>
              </Tooltip>
            )}
          </span>
        )}
        <span aria-hidden className={cn("flex shrink-0 items-center gap-2", numbersClassName)}>
          {tally.map((entry) => {
            const classes = FOLDER_TALLY_CLASS_NAME[entry.status];
            return (
              <span
                key={entry.status}
                className={cn(
                  "inline-flex items-center gap-0.75 text-xs font-semibold tabular-nums",
                  classes.text,
                )}
              >
                {classes.dot === null ? (
                  <CircleDotDashedIcon className="size-3" />
                ) : (
                  <span className={cn("size-1.5 rounded-full", classes.dot)} />
                )}
                {entry.count}
              </span>
            );
          })}
          {wakeLabel === null ? null : (
            <span className="inline-flex items-center gap-1 text-xs text-sidebar-muted-foreground">
              <AlarmClockIcon className="size-3" />
              {wakeLabel}
            </span>
          )}
          {pullRequestCount > 0 ? (
            <span className="inline-flex items-center gap-0.5 text-2xs tabular-nums text-sidebar-muted-foreground">
              <PullRequestGlyph.pullRequest aria-hidden className="size-3" />
              {pullRequestCount}
            </span>
          ) : null}
          {threads.length > 0 ? (
            <span className="text-xs tabular-nums text-sidebar-muted-foreground/70">
              {threads.length}
            </span>
          ) : null}
        </span>
        {canStartThread ? (
          <FolderActionButton
            label={gt("New thread in {directory}", { directory: folder.workspaceRoot! })}
            className={actionClassName}
            onPress={() => props.onNewThread(folder)}
          >
            <SquarePenIcon aria-hidden className="size-3.5" />
          </FolderActionButton>
        ) : null}
        {!showActions || props.snoozeAction === null ? null : props.snoozeAction === "snooze" ? (
          <SnoozeMenuButton
            open={snoozeMenuOpen}
            onOpenChange={setSnoozeMenuOpen}
            onSnooze={(preset) => props.onSnooze(folder, preset)}
            timestampFormat={props.timestampFormat}
            environmentId={folder.environmentId}
            label={gt("Snooze folder")}
            className={actionClassName}
          />
        ) : (
          <FolderActionButton
            label={gt("Wake folder")}
            className={actionClassName}
            onPress={() => props.onWake(folder)}
          >
            <AlarmClockIcon aria-hidden className="size-3.5" />
          </FolderActionButton>
        )}
        {!showActions || props.settleAction === null ? null : (
          <FolderActionButton
            label={props.settleAction === "settle" ? gt("Settle folder") : gt("Un-settle folder")}
            className={actionClassName}
            onPress={() => props.onSettle(folder, props.settleAction!)}
          >
            {props.settleAction === "settle" ? (
              <CheckIcon aria-hidden className="size-3.5" />
            ) : (
              <Undo2Icon aria-hidden className="size-3.5" />
            )}
          </FolderActionButton>
        )}
      </div>
    </li>
  );
});

export const SidebarThreadFolderEmptyRow = memo(function SidebarThreadFolderEmptyRow(props: {
  folder: EnvironmentThreadFolder;
  folderKey: string;
  style: SidebarThreadFolderStyle;
  /** A subfolder's row class; folders draw their own otherwise. */
  tintClassName?: string | undefined;
  closesCard: boolean;
}) {
  return (
    <li
      aria-hidden
      data-thread-selection-safe
      data-thread-folder-drop={props.folderKey}
      className={cn(
        props.tintClassName ?? threadFolderMemberClassName(props.folder.icon, props.style),
        "list-none",
        props.closesCard && "rounded-b-lg pb-1.5",
      )}
    >
      {props.folder.threadIds.length > 0 ? (
        <span className="flex h-[30px] items-center ps-9 text-xs text-sidebar-muted-foreground">
          <T>No threads in this view</T>
        </span>
      ) : (
        <span className="flex h-6 items-center ps-(--sidebar-row-content-inset) text-xs text-sidebar-muted-foreground/70">
          <T>Drag threads here</T>
        </span>
      )}
    </li>
  );
});

/** Heads an open folder's snoozed and settled members, folded until opened. */
export const SidebarThreadFolderParkedRow = memo(function SidebarThreadFolderParkedRow(props: {
  folder: EnvironmentThreadFolder;
  folderKey: string;
  style: SidebarThreadFolderStyle;
  /** A subfolder's row class; folders draw their own otherwise. */
  tintClassName?: string | undefined;
  label: string;
  snoozed: boolean;
  expanded: boolean;
  closesCard: boolean;
  onToggle: (folderKey: string) => void;
}) {
  const Icon = props.snoozed ? AlarmClockIcon : CheckIcon;
  return (
    <li
      data-thread-selection-safe
      data-thread-folder-drop={props.folderKey}
      className={cn(
        props.tintClassName ?? threadFolderMemberClassName(props.folder.icon, props.style),
        "list-none",
        props.closesCard && "rounded-b-lg pb-1",
      )}
    >
      <button
        type="button"
        aria-expanded={props.expanded}
        onClick={() => props.onToggle(props.folderKey)}
        className="flex h-[30px] w-full cursor-pointer items-center gap-2.5 rounded-md px-(--sidebar-row-content-inset) text-left text-xs text-sidebar-muted-foreground outline-none hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <Icon aria-hidden className="size-3" />
        </span>
        <span className="min-w-0 flex-1 truncate">{props.label}</span>
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", props.expanded && "rotate-90")}
        />
      </button>
    </li>
  );
});
