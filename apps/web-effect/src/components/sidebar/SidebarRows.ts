import { groupIconColor, type GroupHeading as GroupHeadingEntry } from "./sidebarGroups.ts";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import {
  DEFAULT_SIDEBAR_ROW_LAYOUT,
  resolveSidebarRowLayout,
  resolveSidebarRowLines,
  type SidebarRowLayout,
  type SidebarRowToken,
  type StoredSidebarRowLayout,
} from "@t3tools/client-runtime/thread-row-layout";
import type * as View from "effect/ui/View";
import * as Html from "effect/ui/html/Html";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { textDirection } from "@t3tools/shared/textDirection";
import { msg, n, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { formatWorktreePathForDisplay } from "../../lib/worktreeCleanup.ts";
import {
  AlarmClock,
  AlarmClockOff,
  Bot,
  Check,
  ChevronDown,
  CircleDashed,
  CircleDotDashed,
  Clock,
  FolderGit2,
  GitBranch,
  Laptop,
  Pin,
  PinOff,
  Terminal,
  TriangleAlert,
  Undo2,
  Unplug,
  Ellipsis,
} from "lucide";

import {
  Button,
  Kbd,
  LucideIcon,
  PlainButton,
  PreviewCard,
  PROJECT_ICON_TINT_CLASSES,
  ProjectIcon,
  Spinner,
  Tooltip,
} from "../../ui/index.ts";
import { sameThreadRef } from "../../model.ts";
import { parseThreadKey, projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type IssueState } from "@t3tools/contracts/issue";
import { type ProjectIconColor } from "@t3tools/contracts/project";
import { type PullRequestSummary } from "@t3tools/contracts/pullRequest";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { Icons } from "../Icons.ts";
import { TitleWhenCutOff } from "../thread/mounts.ts";
import { FilledIcon, type FilledIconName } from "../../ui/FilledIcons.ts";
import { ProjectAvatar, ProviderGlyph, SearchMatchExcerpt, sidebarTip } from "./sidebarVisuals.ts";
import { hostPressureOf, threadHostPressureNote } from "./hostPressure.ts";
import {
  IssueMiniList,
  issueFace,
  issueLabel,
  issueStatePresentation,
  PR_BADGE_ICONS,
  pullRequestFace,
  PullRequestMiniList,
} from "./sidebarLinkedItems.ts";
import { linkedIssueState } from "./sidebarIssueStates.ts";
import { runningTerminalsFor } from "./sidebarTerminals.ts";
import type { SidebarDerived } from "./sidebarDerive.ts";
import {
  canSnoozeNow,
  includesThread,
  isUnreadThread,
  resolveThreadStatus,
  resolveTopStatus,
  settledTimestamp,
  pullRequestMatchesSearchQuery,
  searchNamedPullRequest,
  shortAge,
  shouldRecede,
  type SidebarProject,
  type SidebarSection,
  type SidebarThread,
  threadActivityTimestamp,
  type EnvironmentConnection,
  type FolderPage,
  resolveFolderDot,
  type TopStatusIcon,
  wokeAtUnseen,
  groupPullRequestCount,
} from "./sidebarLogic.ts";
import { SidebarMessage, type SidebarModel, type SidebarProps } from "./sidebarSchema.ts";
import { folderRowId, ThreadRowRef, TreeButtonRef, treeKeyOf } from "./sidebarTree.ts";
import { ObserveVisibleAnimation } from "../../lib/visibleAnimation.ts";
import { GroupDragImage, groupDragImage } from "./groupDragImage.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";
import { LeaseRowNearViewport } from "./sidebarRowLease.ts";
import {
  type PullRequestBadgePresentation,
  pullRequestBadge,
  searchPullRequestBadge,
} from "./sidebarPullRequestBadge.ts";

const BADGE_CLASS =
  "inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-sm text-xs font-normal tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring";

const BADGE_TOOLTIP = {
  side: "right",
  align: "start",
  sideOffset: 0,
  // The row's hover shows its actions, which can move the badge as the pointer leaves for the card.
  holdPositionOnExit: true,
  variant: "glass",
  popupClass: "w-80 max-w-[calc(100vw-2rem)] text-left whitespace-normal",
} as const;

/**
 * apps/web's issue ThreadLinkBadge: a button that opens the thread's linked items, with the issues
 * in its tooltip, tinted by their live state once it is known.
 */
function IssueBadge(h: H, m: M, thread: SidebarThread, state: IssueState | null) {
  const issues = thread.issues ?? [];
  if (issues.length === 0) return null;
  const presentation = state === null ? null : issueStatePresentation(state);
  const control = PlainButton(h, {
    onPress: SidebarMessage.PressedLinkedItemsBadge({ thread: thread.ref }),
  })
    .attr("aria-label", issueLabel(m, issues, presentation?.label ?? null))
    // The badge's own tooltip takes over from the row's hover card, as apps/web's one shared
    // tooltip does.
    .on("pointerenter", () => SidebarMessage.HoveredLinkBadge({ hovered: true }))
    .on("pointerleave", () => SidebarMessage.HoveredLinkBadge({ hovered: false }))
    // Starts from the old capped width (icon and 4rem of key) and grows only into room the line's
    // text (grow-[100]) leaves over, so a long key never squeezes a label.
    .class(
      BADGE_CLASS.replace("shrink-0", "min-w-0 max-w-max shrink basis-[4.875rem] grow"),
      presentation?.tone ?? "text-muted-foreground",
    )
    .children(...issueFace(h, issues, state));
  return Tooltip.Trigger(h, {
    ...BADGE_TOOLTIP,
    key: `issue-badge:${threadKey(thread.ref)}`,
    label: IssueMiniList(h, m, issues),
    render: (trigger) => trigger(control),
  });
}

/**
 * apps/web's ThreadTerminalStatusButton: a thread's running terminals, which opens the thread with
 * the first of them showing.
 */
function TerminalBadge(h: H, m: M, thread: SidebarThread, terminalIds: ReadonlyArray<string>) {
  const terminalId = terminalIds[0];
  if (terminalId === undefined) return null;
  const count = terminalIds.length;
  const label = m(
    msg`${plural({ count }, { one: gtPart`${{ count }} terminal process running. Open terminal`, other: gtPart`${{ count }} terminal processes running. Open terminal` })}`,
  );
  return sidebarTip(h, {
    id: `terminals:${threadKey(thread.ref)}`,
    label,
    element: PlainButton(h, {
      onPress: SidebarMessage.PressedTerminalBadge({ thread: thread.ref, terminalId }),
    })
      .attr("aria-label", label)
      .class(
        "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-sm text-teal-600 outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:text-teal-300/90",
      )
      .children(
        LucideIcon(h, Terminal, { size: 14 }).attr(
          "class",
          "size-3.5 motion-safe:animate-status-pulse",
        ),
      ),
  });
}

/**
 * apps/web's ThreadPullRequestBadgeControl: one pull request is a link that opens in the right
 * panel, a stack or several open the linked items; the tooltip lists them.
 */
function PullRequestBadge(h: H, m: M, thread: SidebarThread, badge: PullRequestBadgePresentation) {
  const url = badge.opensList ? null : badge.url;
  const control =
    url === null
      ? PlainButton(h, { onPress: SidebarMessage.PressedLinkedItemsBadge({ thread: thread.ref }) })
          .attr("aria-label", badge.label)
          .on("pointerenter", () => SidebarMessage.HoveredLinkBadge({ hovered: true }))
          .on("pointerleave", () => SidebarMessage.HoveredLinkBadge({ hovered: false }))
          .class(BADGE_CLASS, badge.tone)
          .children(...pullRequestFace(h, badge))
      : h.a
          .attr("href", url)
          .attr("target", "_blank")
          .attr("rel", "noopener noreferrer")
          .attr("aria-label", badge.label)
          .on("pointerenter", () => SidebarMessage.HoveredLinkBadge({ hovered: true }))
          .on("pointerleave", () => SidebarMessage.HoveredLinkBadge({ hovered: false }))
          // A modified or middle click keeps the link's browser meaning.
          .on(
            "click",
            ({ button, meta, ctrl, shift, alt }) =>
              button !== 0 || meta || ctrl || shift || alt
                ? undefined
                : SidebarMessage.PressedPullRequestBadge({ thread: thread.ref, url }),
            { preventDefault: true },
          )
          .class(BADGE_CLASS, badge.tone)
          .children(...pullRequestFace(h, badge));
  return Tooltip.Trigger(h, {
    ...BADGE_TOOLTIP,
    key: `pr-badge:${threadKey(thread.ref)}`,
    label: PullRequestMiniList(h, m, thread, badge.label) ?? badge.label,
    render: (trigger) => trigger(control),
  });
}

type H = Html.H<SidebarMessage>;

/** Drag data carries the row's `threadKey`. */
export const THREAD_DRAG_TYPE = "application/x-t3-thread";
/** apps/web SidebarProjectFolderHeader's drag type: a project folder moving in the manual order. */
export const PROJECT_DRAG_TYPE = "application/x-t3-project-folder";
/** Drag data carries the heading's id, `group:<section>:<group id>`; it moves within its section. */
const GROUP_DRAG_TYPE = "application/x-t3-thread-group";
/** apps/web: a heading dropped outside the list adds its members as context; one `threadKey` a line. */
export const THREADS_DRAG_TYPE = "application/x-t3-threads";
export const threadsOfDragData = (
  data: Readonly<Record<string, string>>,
): ReadonlyArray<ScopedThreadRef> => {
  const many = data[THREADS_DRAG_TYPE];
  const keys = many === undefined ? [data[THREAD_DRAG_TYPE]] : many.split("\n");
  return keys.flatMap((key) => {
    const thread = threadOfDomKey(key);
    return thread === undefined ? [] : [thread];
  });
};
const draggedGroupIn = (section: SidebarSection, data: Readonly<Record<string, string>>) => {
  const prefix = `group:${section}:`;
  const id = data[GROUP_DRAG_TYPE];
  return id?.startsWith(prefix) ? id.slice(prefix.length) : undefined;
};
/** The one hover card the sidebar draws; every row's title link points at it. */
export const THREAD_PREVIEW_ID = "sidebar-thread-preview";
const PREVIEW_TRIGGER_PREFIX = "sidebar-thread-link-";
// Element ids are matched with CSS selectors, which turn the NUL in a `threadKey` into U+FFFD.
const threadDomId = (thread: ScopedThreadRef) =>
  `${encodeURIComponent(thread.environmentId)}.${encodeURIComponent(thread.threadId)}`;
const threadOfDomId = (id: string): ScopedThreadRef | undefined => {
  const dot = id.indexOf(".");
  if (dot === -1) return undefined;
  try {
    return {
      environmentId: EnvironmentId.make(decodeURIComponent(id.slice(0, dot))),
      threadId: ThreadId.make(decodeURIComponent(id.slice(dot + 1))),
    };
  } catch {
    return undefined;
  }
};
export const threadPreviewTriggerId = (thread: ScopedThreadRef) =>
  `${PREVIEW_TRIGGER_PREFIX}${threadDomId(thread)}`;
/** The thread a preview trigger's DOM id names, if it is one of the sidebar's. */
export const threadOfPreviewTrigger = (id: string): ScopedThreadRef | undefined =>
  id.startsWith(PREVIEW_TRIGGER_PREFIX)
    ? threadOfDomId(id.slice(PREVIEW_TRIGGER_PREFIX.length))
    : undefined;
export const snoozeTriggerId = (thread: ScopedThreadRef) => `sidebar-snooze-${threadDomId(thread)}`;

/** A `threadKey` read back from the DOM (drag data, element ids); anything else is ignored. */
export function threadOfDomKey(key: string | undefined): ScopedThreadRef | undefined {
  if (!key) return undefined;
  try {
    return parseThreadKey(key);
  } catch {
    return undefined;
  }
}
export const RenameInput = Html.ref("SidebarRenameInput", "input");

export interface RowContext {
  readonly props: SidebarProps;
  readonly model: SidebarModel;
  readonly derived: SidebarDerived;
  readonly nowMs: number;
  readonly m: M;
  /** The live summary of a thread's pull request read without a current link, once answered. */
  readonly livePullRequestOf: (thread: SidebarThread) => PullRequestSummary | null;
}

/**
 * What a thread row draws beyond its thread: each a primitive or a reference that only changes
 * with what it names, so a card's `h.lazy` compares them one by one. Time enters through what it
 * decides (the age label, woke, snoozable), never through the clock itself.
 */
export interface RowView {
  readonly m: M;
  readonly isActive: boolean;
  readonly isSelected: boolean;
  /** The title being typed while the row is renamed. */
  readonly renameTitle: string | null;
  readonly jumpLabel: string | null;
  /** An unsent composer draft, shown only away from the open thread. */
  readonly hasDraft: boolean;
  readonly attaching: boolean;
  /** The mouse rests on the row, so its thread is already prefetching. */
  readonly intent: boolean;
  readonly preview: boolean;
  readonly dragged: boolean;
  /** The edge a drag would land the dragged row at. */
  readonly dropEdge: "top" | "bottom" | null;
  readonly woke: boolean;
  readonly snoozeMenuOpen: boolean;
  /** The thread's environment is down. */
  readonly connection: EnvironmentConnection | null;
  readonly canSnooze: boolean;
  readonly age: string;
  /** The row the thread shows under, as the props list it, and its icon file. */
  readonly project: SidebarProject | undefined;
  /** The branch item: the branch, else what names a worktree that has none. */
  readonly checkout: Checkout;
  readonly favicon: string | null;
  /** The icon file of the thread's own project, when grouping folded it under `project`. */
  readonly memberFavicon: string | null;
  readonly driver: string | undefined;
  readonly environmentLabel: string | null;
  readonly dark: boolean;
  readonly draggable: boolean;
  /** The `sidebarRowLayout` setting, resolved: what the card shows, and where. */
  readonly layout: SidebarRowLayout;
  /** Why this thread's agent weighs on its machine, when it is among the heaviest. */
  readonly hostPressureNote: string | null;
  /** The thread's terminals with a running subprocess; the same array while they are unchanged. */
  readonly runningTerminals: ReadonlyArray<string>;
  /** Its linked issues' combined live state, once known. */
  readonly issueState: IssueState | null;
  /** Its pull request's live summary from the host, when it has no current link. */
  readonly livePullRequest: PullRequestSummary | null;
}

let lastStoredLayout: StoredSidebarRowLayout | undefined;
let lastStoredLayoutJson = "{}";
let lastLayout: SidebarRowLayout = DEFAULT_SIDEBAR_ROW_LAYOUT;

/**
 * The resolved row layout, the same object while the stored one says the same, so a settings
 * push that leaves it alone does not redraw every card.
 */
export function rowLayoutOf(stored: StoredSidebarRowLayout): SidebarRowLayout {
  if (stored === lastStoredLayout) return lastLayout;
  lastStoredLayout = stored;
  const json = JSON.stringify(stored);
  if (json !== lastStoredLayoutJson) {
    lastStoredLayoutJson = json;
    lastLayout = resolveSidebarRowLayout(stored);
  }
  return lastLayout;
}

export interface Checkout {
  readonly label: string | null;
  readonly worktree: boolean;
}

/**
 * apps/web's branch item: a worktree thread shows its worktree icon also on a detached HEAD, and a
 * folder-tracking project's worktree names its folder. A "No project" thread's folder is no
 * worktree.
 */
export function checkoutOf(
  thread: Pick<SidebarThread, "branch" | "worktreePath">,
  project: SidebarProject | undefined,
  scratchRoot: string | null | undefined,
  m: M,
): Checkout {
  const scratch = project !== undefined && isScratchProject(project, scratchRoot);
  const worktreePath = scratch ? null : thread.worktreePath?.trim() || null;
  const label =
    thread.branch ||
    (worktreePath === null
      ? null
      : project?.tracksFolders === true
        ? formatWorktreePathForDisplay(worktreePath)
        : m(msg("Detached HEAD")));
  return { label, worktree: worktreePath !== null };
}

export function rowViewOf(ctx: RowContext, thread: SidebarThread, jumpIndex: number): RowView {
  const { model, props, derived } = ctx;
  const isActive = sameThreadRef(props.selectedThread, thread.ref);
  // Composer drafts are stored under the thread's `threadKey`.
  const key = threadKey(thread.ref);
  const renaming = model.renaming;
  const groupKey = projectKey(thread.groupProject);
  const own = thread.memberProject;
  return {
    m: ctx.m,
    isActive,
    isSelected: includesThread(model.selection, thread.ref),
    renameTitle:
      renaming?.target === "thread" && sameThreadRef(renaming.thread, thread.ref)
        ? renaming.title
        : null,
    jumpLabel: model.jumpHints && jumpIndex >= 0 && jumpIndex < 9 ? String(jumpIndex + 1) : null,
    hasDraft: !isActive && model.drafts.some((draft) => draft.key === key),
    attaching: includesThread(model.attaching, thread.ref),
    intent: sameThreadRef(model.intentThread, thread.ref),
    preview: sameThreadRef(model.previewThread, thread.ref),
    dragged: model.dragging !== null && sameThreadRef(model.dragging.thread, thread.ref),
    dropEdge: model.dropSlot?.row === key ? model.dropSlot.edge : null,
    woke: !isActive && wokeAtUnseen(thread, derived.now) !== null,
    snoozeMenuOpen: sameThreadRef(model.snoozeMenuThread, thread.ref),
    connection: model.environmentConnections[thread.ref.environmentId] ?? null,
    canSnooze: canSnoozeNow(thread, derived.now),
    age: shortAge(threadActivityTimestamp(thread), ctx.nowMs, ctx.m),
    project: derived.projectRowByKey.get(groupKey),
    checkout: checkoutOf(
      thread,
      derived.projectRowByKey.get(own === undefined ? groupKey : projectKey(own.ref)),
      derived.scratchRoots.get(thread.ref.environmentId),
      ctx.m,
    ),
    favicon: model.favicons[groupKey] ?? null,
    memberFavicon: own === undefined ? null : (model.favicons[projectKey(own.ref)] ?? null),
    driver: model.environment.providers.find((provider) => provider.instanceId === thread.provider)
      ?.driver,
    environmentLabel: thread.environmentLabel ?? props.environmentLabel ?? null,
    dark: props.theme === "dark",
    draggable: props.shortcutsDisabled !== true,
    layout: rowLayoutOf(model.settings.rowLayout),
    hostPressureNote: threadHostPressureNote(
      hostPressureOf(model.hostPressures, thread.ref.environmentId),
      thread.ref.threadId,
      true,
      ctx.m,
    ),
    runningTerminals: runningTerminalsFor(model.runningTerminals, key),
    issueState: linkedIssueState(thread.environmentId, thread.issues ?? [], model.issueStates),
    livePullRequest: ctx.livePullRequestOf(thread),
  };
}

export function ProjectBadge(h: H, project: SidebarProject | undefined, size: "sm" | "md" = "md") {
  return ProjectAvatar(h, project, size === "sm" ? 14 : 16);
}

// apps/web's TOP_STATUS_ICONS: states that ask or report draw filled, running ones outlined.
const FILLED_STATUS_ICONS = {
  input: "circleHelp",
  action: "userAlert",
  request: "user",
  approval: "shieldAlert",
  failed: "circleAlert",
  done: "circleCheck",
  woke: "alarmClock",
} satisfies Partial<Record<TopStatusIcon, FilledIconName>>;

export function StatusIcon<Msg>(h: Html.H<Msg>, icon: TopStatusIcon) {
  // Icons center on the line box; Inter's caps sit half a pixel above its middle.
  const nudge = "-translate-y-[0.5px]";
  if (icon === "working" || icon === "waiting" || icon === "connection") {
    const node = icon === "working" ? CircleDashed : icon === "waiting" ? CircleDotDashed : Unplug;
    return LucideIcon(h, node, { size: 14 }).attr(
      "class",
      `pointer-events-none size-3.5 shrink-0 ${nudge}`,
    );
  }
  return FilledIcon(h, FILLED_STATUS_ICONS[icon], 14, nudge);
}

function RenameField(h: H, m: M, title: string, variant: "card" | "slim") {
  return h.input
    .ref(RenameInput)
    .attr("aria-label", m(msg("Thread title")))
    .attr("dir", "auto")
    .class(
      // Stretched, so a spacer on the title's line cannot take half the field.
      "min-w-12 basis-0 grow-[100] rounded-sm bg-card px-1 text-[13px] font-medium text-foreground outline-none ring-1 ring-inset ring-border focus:ring-foreground",
      // As apps/web: only the padded slim row lets the frame bleed past the title.
      variant === "card" ? "" : "-mx-1",
    )
    .value(title)
    .on("input", ({ value }) => SidebarMessage.UpdatedRenameTitle({ value }))
    .on(
      "keydown",
      ({ key, composing }) =>
        !composing && (key === "Enter" || key === "Escape")
          ? SidebarMessage.PressedRenameKey({ key })
          : undefined,
      { preventDefault: true },
    )
    .on("blur", () => SidebarMessage.BlurredRenameInput())
    .on("click", () => undefined)
    .on("dblclick", () => undefined);
}

/** The row's title, as apps/web draws it; the whole row opens the hover card. */
function TitleText(h: H, thread: SidebarThread, className: string) {
  return h.span.attr("dir", "auto").class("min-w-0", className).children(thread.title);
}

/** Marks a thread whose agent is among the heaviest on a machine short on memory or CPU. */
function HostPressureIcon<Msg>(h: Html.H<Msg>, note: string | null) {
  return note === null
    ? null
    : h.span
        .attr("role", "img")
        .attr("aria-label", note)
        .attr("title", note)
        .class("inline-flex shrink-0 text-warning-foreground")
        .children(LucideIcon(h, TriangleAlert, { size: 12 }).attr("class", "size-3 shrink-0"));
}

// The kit's tooltip trigger is a button, so this span keeps a native title.
function DraftIndicator(h: H, m: M) {
  return h.span
    .attr("role", "img")
    .attr("aria-label", m(msg("Unsent draft")))
    .attr("title", m(msg("Unsent draft")))
    .class("inline-flex shrink-0 items-center text-warning-foreground")
    .children(Icons.squarePen(h, 12));
}

/** The row's hover actions: plain text-coloured buttons that fill the status slot's height. */
const ROW_ACTION =
  "inline-flex h-full cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function DiscardDraftButton(h: H, m: M, key: string) {
  return sidebarTip(h, {
    id: `discard-draft:${key}`,
    label: m(msg("Discard draft")),
    element: PlainButton(h, { onPress: SidebarMessage.PressedDiscardDraft({ key }) })
      .class(ROW_ACTION)
      .attr("aria-label", m(msg("Discard draft")))
      .children(Icons.x(h, 14)),
  });
}

/** apps/web's SnoozeMenuButton; on a woken row it is the Woke alarm, whose menu leads with Dismiss. */
function SnoozeButton(h: H, m: M, thread: SidebarThread, woke: boolean, open: boolean) {
  const label = woke ? m(msg("Woke from snooze")) : m(msg("Snooze thread"));
  return sidebarTip(h, {
    id: `snooze:${threadKey(thread.ref)}`,
    label,
    element: PlainButton(h, {
      onPress: SidebarMessage.PressedSnoozeMenu({ thread: thread.ref }),
    })
      .class(ROW_ACTION, woke ? "text-info-foreground! hover:text-info-foreground!" : "")
      .attr("id", snoozeTriggerId(thread.ref))
      .attr("aria-label", label)
      .attr("aria-haspopup", "menu")
      .attr("aria-expanded", open ? "true" : "false")
      .children(woke ? FilledIcon(h, "alarmClock", 12) : LucideIcon(h, Clock, { size: 12 })),
  });
}

/** The project whose icon a row draws: its own when grouping folded it under `project`. */
export function avatarProject(
  thread: SidebarThread,
  project: SidebarProject | undefined,
  memberFavicon: string | null,
): SidebarProject | undefined {
  const own = thread.memberProject;
  if (own === undefined || project === undefined) return project;
  // A checkout with no icon of its own shows its group's, still under its own name, as apps/web.
  const ownIcon = own.icon != null || memberFavicon !== null;
  return {
    ...project,
    ref: own.ref,
    title: own.title,
    workspaceRoot: own.workspaceRoot,
    icon: ownIcon ? (own.icon ?? null) : (project.icon ?? null),
    faviconUrl: ownIcon ? memberFavicon : (project.faviconUrl ?? null),
  };
}

interface RowState {
  readonly project: SidebarProject | undefined;
  readonly avatar: SidebarProject | undefined;
  readonly statusLabel: string | null;
}

function rowState(view: RowView, thread: SidebarThread): RowState {
  const top = topStatusOf(view, thread);
  const shown =
    view.favicon && view.project ? { ...view.project, faviconUrl: view.favicon } : view.project;
  // apps/web's projectDisplayName: a subfolder project is named, not its repository's group.
  const own = thread.memberProject;
  const project =
    shown !== undefined && own?.subfolder === true ? { ...shown, title: own.title } : shown;
  return {
    project,
    avatar: avatarProject(thread, shown, view.memberFavicon),
    statusLabel: top?.label ?? null,
  };
}

function rowSurface(
  h: H,
  view: RowView,
  state: RowState,
  thread: SidebarThread,
  section: SidebarSection,
) {
  const label = [thread.title, state.statusLabel, state.project ? state.project.title : null]
    .filter((part) => part !== null)
    .join(", ");
  const surface = h.div
    .attr("id", threadPreviewTriggerId(thread.ref))
    .attr("role", "button")
    .attr("tabindex", "0")
    .attr("aria-label", label)
    .ref(ThreadRowRef.at(threadKey(thread.ref)))
    .attr("data-sidebar-row", threadKey(thread.ref))
    .attr("data-drop-edge", view.dropEdge ?? undefined)
    .attr("aria-current", view.isActive ? "page" : undefined)
    .on("click", ({ meta, ctrl, shift }) =>
      SidebarMessage.ClickedThread({ thread: thread.ref, meta, ctrl, shift }),
    )
    .on("dblclick", () => SidebarMessage.DoubleClickedThread({ thread: thread.ref }))
    // apps/web's intent prefetch: a mouse resting on the row loads the thread before the click.
    .on("pointerenter", () =>
      view.intent ? undefined : SidebarMessage.RestedOnThread({ thread: thread.ref }),
    )
    .on(
      "keydown",
      (press) =>
        treeKeyOf(threadKey(thread.ref))(press) ??
        (press.composing ||
        !(
          press.key === "Enter" ||
          press.key === " " ||
          press.key === "F2" ||
          press.key === "ContextMenu" ||
          press.key === "F10"
        )
          ? undefined
          : SidebarMessage.PressedThreadKey({
              thread: thread.ref,
              key: press.key,
              shift: press.shift,
            })),
      { preventDefault: true },
    )
    .on(
      "contextmenu",
      ({ x, y }) => SidebarMessage.RightClickedThread({ thread: thread.ref, x, y }),
      { preventDefault: true },
    );
  // As apps/web's ThreadHoverCardTrigger: the whole row opens the hover card, but not mid-rename
  // or mid-drag.
  const base =
    view.renameTitle !== null || view.dragged
      ? surface
      : PreviewCard.TriggerOn(surface, {
          open: view.preview,
          popupId: THREAD_PREVIEW_ID,
          delay: 600,
          closeDelay: 200,
        });
  const sortable = section === "pinned" || section === "active";
  // The open thread's composer takes its own drops; other rows add files to their draft.
  const acceptsFiles = !view.isActive;
  const accepts = [
    ...(sortable ? [THREAD_DRAG_TYPE, GROUP_DRAG_TYPE] : []),
    ...(acceptsFiles ? ["Files"] : []),
  ];
  const withDrag =
    view.renameTitle !== null || !view.draggable
      ? base
      : base
          .draggable({ [THREAD_DRAG_TYPE]: threadKey(thread.ref) }, { effectAllowed: "move" })
          .on("dragstart", () => SidebarMessage.StartedThreadDrag({ thread: thread.ref, section }))
          .on("dragend", () => SidebarMessage.EndedThreadDrag());
  return accepts.length === 0
    ? withDrag
    : withDrag
        .dropTarget({ accepts, dropEffect: sortable ? "move" : "copy" })
        .on("dragover", ({ y, height }) =>
          sortable
            ? SidebarMessage.DraggedOverThread({ thread: thread.ref, y, height })
            : undefined,
        )
        .on("dragleave", () => SidebarMessage.LeftDropRow({ row: threadKey(thread.ref) }))
        .on("drop", ({ data, files, y, height }) => {
          if (files.length > 0) {
            return acceptsFiles
              ? SidebarMessage.DroppedFilesOnThread({ thread: thread.ref, files: [...files] })
              : undefined;
          }
          const group = sortable ? draggedGroupIn(section, data) : undefined;
          if (group !== undefined) {
            return SidebarMessage.DroppedGroup({ groupId: group, section, onThread: thread.ref });
          }
          const dragged = threadOfDomKey(data[THREAD_DRAG_TYPE]);
          return dragged && sortable
            ? SidebarMessage.DroppedOnThread({ thread: thread.ref, dragged, y, height })
            : undefined;
        });
}

/**
 * Reports focus arriving at and leaving a thread row, its controls included, so focus can follow
 * the row to another shelf. A row removed while focused reports nothing, as its focus is lost.
 */
const trackRowFocus = (li: H["li"], row: string) =>
  li
    .on("focusin", ({ within }) => (within ? undefined : SidebarMessage.FocusedThreadRow({ row })))
    .on("focusout", ({ within }) => (within ? undefined : SidebarMessage.LeftThreadRow({ row })));

/** `tinted`: the row sits in a colored group, whose own tint mutes the draft's amber. */
function surfaceClass(view: RowView, recede: boolean, tinted = false) {
  return [
    "group relative w-full cursor-pointer select-none overflow-hidden rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    view.isActive
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
      : view.isSelected
        ? "bg-sidebar-row-selected text-sidebar-foreground"
        : view.hasDraft
          ? tinted
            ? "bg-warning/8 text-sidebar-foreground hover:bg-warning/12"
            : "bg-warning/4 text-sidebar-foreground hover:bg-warning/8"
          : recede
            ? "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
    view.dragged
      ? "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active text-sidebar-foreground opacity-100 shadow-lg"
      : "",
    view.dropEdge === null ? "" : DROP_LINE_CLASS[view.dropEdge],
  ].join(" ");
}

/** The line where a dragged row would land, drawn only when apps/web would take the drop. */
const DROP_LINE_CLASS = {
  top: "after:pointer-events-none after:absolute after:inset-x-1 after:top-0 after:h-0.5 after:rounded-full after:bg-primary",
  bottom:
    "after:pointer-events-none after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-primary",
} as const;

function dropLineOf(ctx: RowContext, row: string) {
  const slot = ctx.model.dropSlot;
  return slot?.row === row ? DROP_LINE_CLASS[slot.edge] : "";
}

function JumpBadge<Msg>(h: Html.H<Msg>, label: string) {
  return Kbd(h).attr("aria-hidden", "true").attr("data-jump-hint", "").children(label);
}

// The hint stacks over the slot's hidden contents, so the slot keeps their width and the row
// does not shift under the pointer when the hint is narrower, as apps/web.
const JUMP_HINT_SLOT_CLASS =
  "grid justify-items-end [&>*]:col-start-1 [&>*]:row-start-1 [&>:not([data-jump-hint])]:invisible";

function TopStatusLabel(h: H, view: RowView, thread: SidebarThread) {
  return (
    topStatusNode(h, topStatusOf(view, thread)) ??
    h.span.class("tabular-nums text-secondary-label").children(view.age)
  );
}

function topStatusOf(
  view: Pick<RowView, "isActive" | "woke" | "m" | "connection">,
  thread: SidebarThread,
) {
  return resolveTopStatus({
    thread,
    status: resolveThreadStatus(thread),
    isUnread: !view.isActive && isUnreadThread(thread),
    isWoke: view.woke,
    connection: view.connection,
    resolve: view.m,
  });
}

/** The thread's status, such as Working or Done, or null when only its age shows. */
function topStatusNode<Msg>(h: Html.H<Msg>, top: ReturnType<typeof topStatusOf>) {
  if (top === null) return null;
  return h.span
    .class("inline-flex items-center gap-1 font-medium", top.className)
    .children(StatusIcon(h, top.icon), top.label);
}

function PinIndicator(h: H, m: M, thread: SidebarThread) {
  return sidebarTip(h, {
    id: `unpin:${threadKey(thread.ref)}`,
    label: m(msg("Unpin thread")),
    element: PlainButton(h, {
      onPress: SidebarMessage.PressedTogglePinThread({ thread: thread.ref, pinned: false }),
    })
      .attr("aria-label", m(msg("Unpin thread")))
      .class(
        "group/unpin inline-flex shrink-0 cursor-pointer items-center rounded-sm text-muted-foreground/65 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
      )
      .children(
        LucideIcon(h, Pin, { size: 12 }).attr(
          "class",
          "size-3 shrink-0 group-hover/unpin:hidden group-focus-visible/unpin:hidden",
        ),
        LucideIcon(h, PinOff, { size: 12 }).attr(
          "class",
          "hidden size-3 shrink-0 group-hover/unpin:block group-focus-visible/unpin:block",
        ),
      ),
  });
}

/** The card for pinned and active threads, as apps/web's SidebarThreadRow "card" variant. */
export function ThreadCard(h: H, ctx: RowContext, thread: SidebarThread, jumpIndex: number) {
  const view = rowViewOf(ctx, thread, jumpIndex);
  // `h.lazy` compares each argument with `===`, so a card is drawn again only when one changes.
  return h.lazy(
    drawCard,
    thread,
    view.m,
    view.isActive,
    view.isSelected,
    view.renameTitle,
    view.jumpLabel,
    view.hasDraft,
    view.attaching,
    view.intent,
    view.preview,
    view.dragged,
    view.dropEdge,
    view.woke,
    view.snoozeMenuOpen,
    view.connection,
    view.canSnooze,
    view.age,
    view.project,
    view.checkout.label,
    view.checkout.worktree,
    view.favicon,
    view.memberFavicon,
    view.driver,
    view.environmentLabel,
    view.dark,
    view.draggable,
    view.layout,
    view.hostPressureNote,
    view.runningTerminals,
    view.issueState,
    view.livePullRequest,
  );
}

function drawCard(
  h: H,
  thread: SidebarThread,
  m: M,
  isActive: boolean,
  isSelected: boolean,
  renameTitle: string | null,
  jumpLabel: string | null,
  hasDraft: boolean,
  attaching: boolean,
  intent: boolean,
  preview: boolean,
  dragged: boolean,
  dropEdge: RowView["dropEdge"],
  woke: boolean,
  snoozeMenuOpen: boolean,
  connection: EnvironmentConnection | null,
  canSnooze: boolean,
  age: string,
  project: SidebarProject | undefined,
  checkoutLabel: string | null,
  worktree: boolean,
  favicon: string | null,
  memberFavicon: string | null,
  driver: string | undefined,
  environmentLabel: string | null,
  dark: boolean,
  draggable: boolean,
  layout: SidebarRowLayout,
  hostPressureNote: string | null,
  runningTerminals: ReadonlyArray<string>,
  issueState: IssueState | null,
  livePullRequest: PullRequestSummary | null,
) {
  return drawThreadCard(h, thread, {
    m,
    isActive,
    isSelected,
    renameTitle,
    jumpLabel,
    hasDraft,
    attaching,
    intent,
    preview,
    dragged,
    dropEdge,
    woke,
    snoozeMenuOpen,
    connection,
    canSnooze,
    age,
    project,
    checkout: { label: checkoutLabel, worktree },
    favicon,
    memberFavicon,
    driver,
    environmentLabel,
    dark,
    draggable,
    layout,
    hostPressureNote,
    runningTerminals,
    issueState,
    livePullRequest,
  });
}

type CardLine = "top" | "middle" | "bottom";

const shows = (layout: SidebarRowLayout, id: SidebarRowToken["id"]) =>
  !layout.hidden.some((token) => token.id === id);
const CARD_LINES: ReadonlyArray<CardLine> = ["top", "middle", "bottom"];

// The provider's instance badge hangs past the icon's edges; a clipped line keeps room for it.
const LINE_BADGE_ROOM = "-mr-0.75 pr-0.75";
const SHARED_TEXT = "min-w-0 max-w-max basis-0 grow-[100]";

/**
 * apps/web's sidebarRowItemFlexClassName: text items split a crowded line evenly and give back
 * what they don't need; spacers get only what the text leaves over.
 */
function itemFlexClass(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT;
    default:
      return "shrink-0";
  }
}

/**
 * apps/web's draftCardHeightRem: as tall as a thread card with something for every item on the
 * layout, never shorter than the draft's own two lines.
 */
export function draftCardHeightRem(layout: SidebarRowLayout): number {
  const lines = ["top", "middle", "bottom"] as const;
  const titleLine =
    lines.find((line) => layout[line].some((token) => token.id === "title")) ?? "middle";
  const resolved = resolveSidebarRowLines({
    lines: layout,
    titleLine,
    keepLines: layout.keepLines,
    hasContent: () => true,
  });
  const titleWraps = lines.some((line) =>
    layout[line].some((token) => token.id === "title" && token.form === "wrap"),
  );
  return Math.max(
    cardHeightRem({
      middleFolds: resolved.middle === null,
      bottomFolds: resolved.bottom === null,
      titleLine,
      reservesWrappedTitle: titleWraps && (titleLine === "top" || layout.keepLines.length > 0),
    }),
    60 / 16,
  );
}

/** apps/web's sidebarCardHeightRem: the card's height for the lines it keeps, in rem. */
function cardHeightRem(input: {
  readonly middleFolds: boolean;
  readonly bottomFolds: boolean;
  readonly titleLine: CardLine;
  readonly reservesWrappedTitle: boolean;
}) {
  return (
    (16 +
      20 +
      (input.middleFolds ? 0 : 24) +
      (input.bottomFolds ? 0 : input.titleLine === "bottom" ? 22 : 18) +
      (input.reservesWrappedTitle ? 20 : 0)) /
    16
  );
}

type Slot<Msg> = View.Content<Msg> | string | false | null | undefined;

function EnvironmentItem<Msg>(h: Html.H<Msg>, label: string, flex: string) {
  return h.span
    .class("flex items-center gap-1.5 text-xs text-secondary-label", flex)
    .children(
      LucideIcon(h, Laptop, { size: 14 }).attr("class", "size-3.5 shrink-0 text-icon-muted"),
      h.span.class("min-w-0 truncate").attr("dir", textDirection(label)).children(label),
    );
}

function AgentsItem<Msg>(h: Html.H<Msg>, driver: string | undefined, dark: boolean) {
  const provider = ProviderGlyph(h, driver, dark);
  return provider === null
    ? null
    : h.span
        .attr("aria-hidden", "true")
        .class("pointer-events-none inline-flex shrink-0 items-center gap-1")
        .children(provider);
}

/** A merged line drops spacers that would lead, trail or double up. */
function withoutStraySpacers(tokens: ReadonlyArray<SidebarRowToken>) {
  return tokens.filter(
    (token, index) =>
      token.id !== "spacer" ||
      (index > 0 &&
        index < tokens.length - 1 &&
        tokens[index - 1]?.id !== "spacer" &&
        tokens.slice(index + 1).some((next) => next.id !== "spacer")),
  );
}

/**
 * apps/web's outline row lines: the title's line keeps its other items, and every other line
 * joins one line under it, which ends with the pull request and provider icon and always shows.
 */
function OutlineLines(h: H, view: RowView, thread: SidebarThread) {
  const { layout, m } = view;
  const titleLine =
    CARD_LINES.find((line) => layout[line].some((token) => token.id === "title")) ?? "middle";
  const endsOutline = (token: SidebarRowToken) =>
    token.id === "pullRequest" || token.id === "agents";
  // The row draws its project icon and title itself, and shows no time.
  const traits = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.filter(
      (token) =>
        token.id !== "projectIcon" &&
        token.id !== "projectName" &&
        token.id !== "title" &&
        token.id !== "time" &&
        !endsOutline(token),
    );
  const shown = CARD_LINES.flatMap((line) => layout[line]);
  const badge = pullRequestBadge(thread, m, view.livePullRequest);
  const look = {
    m,
    avatar: undefined,
    projectName: null,
    checkout: view.checkout,
    environmentLabel: view.environmentLabel,
    driver: view.driver,
    dark: view.dark,
  };
  const slots = {
    pullRequest: badge !== null && PullRequestBadge(h, m, thread, badge),
    issues: IssueBadge(h, m, thread, view.issueState),
    terminals: TerminalBadge(h, m, thread, view.runningTerminals),
  };
  const built = new Map<string, Slot<SidebarMessage>>();
  const node = (token: SidebarRowToken) => {
    if (!built.has(token.key)) {
      built.set(token.key, rowItem(h, thread, look, slots, token, itemFlexClass(token, true)));
    }
    return built.get(token.key) ?? null;
  };
  const present = (slot: Slot<SidebarMessage>) =>
    slot !== null && slot !== undefined && slot !== false;
  const outlineEnd = (["pullRequest", "agents"] as const).flatMap((id) =>
    shown.filter((token) => token.id === id),
  );
  const joinedLine = withoutStraySpacers([
    ...CARD_LINES.filter((line) => line !== titleLine).flatMap((line) => traits(layout[line])),
    ...outlineEnd,
  ]);
  // In the row layout an end sits right after a spacer, or after a title stretching on a line
  // without one. The joined line has no title, and may have lost its spacers, so it adds one back.
  const sitsRight = (token: SidebarRowToken) => {
    const line = CARD_LINES.map((name) => layout[name]).find((tokens) => tokens.includes(token));
    const before = (line ?? []).slice(0, line?.indexOf(token) ?? 0);
    return (
      before.some((item) => item.id === "spacer") ||
      (before.some((item) => item.id === "title") &&
        !(line ?? []).some((item) => item.id === "spacer"))
    );
  };
  // The provider icon decides, or the pull request when it is the only end item that draws.
  const endLead = outlineEnd.filter((token) => present(node(token))).at(-1);
  const underTitleLine =
    endLead !== undefined &&
    sitsRight(endLead) &&
    !joinedLine.some((token) => token.id === "spacer")
      ? [
          ...joinedLine.slice(0, -outlineEnd.length),
          { id: "spacer", form: null, key: "outline-end-spacer" } satisfies SidebarRowToken,
          ...outlineEnd,
        ]
      : joinedLine;
  const lines = resolveSidebarRowLines({
    lines: {
      top: [],
      middle: traits(layout[titleLine]),
      bottom: underTitleLine,
    },
    titleLine: "middle",
    // Kept whenever a card line is kept, or an end item draws so the provider icon stays put.
    keepLines: layout.keepLines.length > 0 || endLead !== undefined ? ["bottom"] : [],
    hasContent: (token) => present(node(token)),
  });
  const draw = (tokens: ReadonlyArray<SidebarRowToken> | null) =>
    (tokens ?? []).map(node).filter(present);
  return {
    // The title keeps most of the line: a long machine name truncates first.
    traits: h.span
      .class("flex max-w-[40%] min-w-0 items-center gap-1.5")
      .children(...draw(lines.middle)),
    metaLine:
      lines.bottom === null
        ? null
        : h.div
            .class(
              "mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 overflow-x-clip text-xs text-secondary-label",
              LINE_BADGE_ROOM,
            )
            .children(...draw(lines.bottom)),
  };
}

/** What a card draws that the caller decides: its controls, or inert stand-ins in a preview. */
export interface CardSlots<Msg> {
  readonly title: (className: string) => View.Content<Msg>;
  /** Before the first item, such as the unsent-draft mark. */
  readonly leading: ReadonlyArray<Slot<Msg>>;
  /** After a leading project icon, such as the pin. */
  readonly afterIcon: ReadonlyArray<Slot<Msg>>;
  readonly afterTitle: ReadonlyArray<Slot<Msg>>;
  readonly pullRequest: Slot<Msg>;
  readonly issues: Slot<Msg>;
  readonly terminals: Slot<Msg>;
  /** The status slot's hover controls, which replace the time or status. */
  readonly actions: ReadonlyArray<Slot<Msg>>;
  readonly jumpLabel: string | null;
}

export interface CardLook {
  readonly m: M;
  readonly layout: SidebarRowLayout;
  readonly avatar: SidebarProject | undefined;
  readonly projectName: string | null;
  readonly checkout: Checkout;
  readonly environmentLabel: string | null;
  readonly driver: string | undefined;
  readonly dark: boolean;
  readonly age: string;
  readonly isActive: boolean;
  readonly woke: boolean;
  readonly connection: EnvironmentConnection | null;
}

/** A row layout item other than the title and time, as cards and group members draw it. */
function rowItem<Msg>(
  h: Html.H<Msg>,
  thread: SidebarThread,
  look: Pick<
    CardLook,
    "m" | "avatar" | "projectName" | "checkout" | "environmentLabel" | "driver" | "dark"
  >,
  slots: Pick<CardSlots<Msg>, "pullRequest" | "issues" | "terminals">,
  token: SidebarRowToken,
  flex: string,
): Slot<Msg> {
  const { m } = look;
  const subagents = thread.runningSubagents ?? 0;
  const iconOnly = (label: string, icon: Parameters<typeof LucideIcon>[1], cls: string) =>
    h.span
      .attr("role", "img")
      .attr("aria-label", label)
      .attr("title", label)
      .class("inline-flex shrink-0 items-center")
      .children(LucideIcon(h, icon, { size: 14 }).attr("class", cls));
  switch (token.id) {
    case "projectIcon":
      return ProjectAvatar(h, look.avatar, 16);
    case "projectName":
      return look.projectName
        ? h.span
            .class("truncate text-xs font-normal text-secondary-label", flex)
            .attr("dir", textDirection(look.projectName))
            .children(look.projectName)
        : null;
    case "environment":
      if (look.environmentLabel === null) return null;
      return token.form === "compact"
        ? iconOnly(look.environmentLabel, Laptop, "size-3.5 shrink-0 text-icon-muted")
        : EnvironmentItem(h, look.environmentLabel, flex);
    case "branch": {
      const { label, worktree } = look.checkout;
      if (label === null) return null;
      return token.form === "compact"
        ? iconOnly(label, worktree ? FolderGit2 : GitBranch, "size-3 shrink-0 text-icon-muted")
        : h.span
            .class("flex items-center gap-1.5 text-xs text-secondary-label", flex)
            .children(
              worktree &&
                LucideIcon(h, FolderGit2, { size: 12 }).attr(
                  "class",
                  "size-3 shrink-0 text-icon-muted",
                ),
              h.span.attr("dir", "ltr").class("min-w-0 truncate").children(label),
            );
    }
    case "terminals":
      return slots.terminals;
    case "subagents": {
      if (subagents === 0) return null;
      const label = m(
        msg`${plural({ count: subagents }, { one: gtPart`${n} subagent running`, other: gtPart`${n} subagents running` })}`,
      );
      return h.span
        .attr("role", "img")
        .attr("aria-label", label)
        .attr("title", label)
        .class("inline-flex shrink-0 items-center gap-1 text-xs text-secondary-label")
        .children(
          LucideIcon(h, Bot, { size: 14 }).attr("class", "size-3.5 shrink-0 text-icon-muted"),
          String(subagents),
        );
    }
    case "pullRequest":
      return slots.pullRequest;
    case "issues":
      return slots.issues;
    case "agents":
      return AgentsItem(h, look.driver, look.dark);
    case "spacer":
      // An empty spacer still adds a gap, which would cut a truncated title short.
      return h.span.class(flex, "-ml-1.5");
    case "time":
    case "title":
      return null;
  }
}

/**
 * The lines of a thread card as the row layout arranges them, apps/web's SidebarThreadRow card
 * body. Exported for the layout editor's preview, which passes inert slots.
 */
export function CardLines<Msg>(
  h: Html.H<Msg>,
  thread: SidebarThread,
  look: CardLook,
  slots: CardSlots<Msg>,
) {
  const { layout } = look;
  const top = topStatusOf(look, thread);
  const status = topStatusNode(h, top);
  const titleLine =
    CARD_LINES.find((line) => layout[line].some((t) => t.id === "title")) ?? "middle";
  // A spacer on the title's line takes the free space, so the title keeps its natural width.
  const titleStretches = !CARD_LINES.some(
    (line) =>
      layout[line].some((t) => t.id === "title") && layout[line].some((t) => t.id === "spacer"),
  );
  const titleWraps = CARD_LINES.some((line) =>
    layout[line].some((t) => t.id === "title" && t.form === "wrap"),
  );
  // Under Fit, a wrapped title takes a second line only when it needs one.
  const titleGrows = titleWraps && titleLine !== "top" && layout.keepLines.length === 0;
  const itemNode = (token: SidebarRowToken): Slot<Msg> => {
    const flex = itemFlexClass(token, titleStretches);
    switch (token.id) {
      case "time":
        return h.span
          .class(
            "min-w-0 shrink-[0.01] truncate text-xs tabular-nums text-secondary-label [&_svg]:size-3.5",
          )
          .children(status ?? look.age);
      case "title":
        return slots.title(
          [
            flex,
            titleWraps
              ? "line-clamp-2 break-words whitespace-normal"
              : "truncate whitespace-nowrap",
          ].join(" "),
        );
      default:
        return rowItem(h, thread, look, slots, token, flex);
    }
  };
  // Each item is built once, though line folding asks for it before the line draws it.
  const built = new Map<string, Slot<Msg>>();
  const nodeFor = (token: SidebarRowToken) => {
    if (!built.has(token.key)) built.set(token.key, itemNode(token));
    return built.get(token.key) ?? null;
  };
  const present = (node: Slot<Msg>) => node !== null && node !== undefined && node !== false;
  const resolved = resolveSidebarRowLines({
    lines: layout,
    titleLine,
    keepLines: layout.keepLines,
    hasContent: (token) => present(nodeFor(token)),
  });
  const draw = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.flatMap((token) => {
      const node = nodeFor(token);
      if (!present(node)) return [];
      return token.id === "title" ? [node, ...slots.afterTitle] : [node];
    });
  const middleFolds = resolved.middle === null;
  const bottomFolds = resolved.bottom === null;
  // A time that ends the top line sits in the status slot, where hover swaps it for the controls.
  const slotTime = layout.top.at(-1)?.id === "time" ? layout.top.at(-1) : undefined;
  const timeInSlot = slotTime !== undefined;
  // A hidden time leaves the status in the corner, so a status never goes missing.
  const statusInSlot = timeInSlot || layout.hidden.some((token) => token.id === "time");
  const topTokens = (resolved.top ?? []).filter((token) => token !== slotTime);
  const leadingTop = topTokens[0]?.id === "projectIcon" ? 1 : 0;
  const wrapLine = (line: CardLine) =>
    titleWraps && titleLine === line
      ? titleGrows
        ? "min-h-5 items-start"
        : "h-10 items-start"
      : "h-5 items-center";
  const height = cardHeightRem({
    middleFolds,
    bottomFolds,
    titleLine,
    reservesWrappedTitle: titleWraps && !titleGrows,
  });
  const slotted = statusInSlot && status !== null ? status : timeInSlot ? look.age : null;
  return h.div
    .class(
      "relative z-10 px-2.5 py-2",
      titleGrows ? "min-h-(--sidebar-card-height)" : "h-(--sidebar-card-height)",
    )
    .attr("style", `--sidebar-card-height: ${height}rem`)
    .children(
      h.div
        .class(
          "flex min-w-0 gap-1.5",
          titleWraps && titleLine === "top" ? "h-10 items-start" : "h-5 items-center",
        )
        .children(
          // Clipped, so a crowded line cannot push the status slot out of the card.
          h.div
            .class("flex min-w-0 flex-1 items-center gap-1.5 overflow-x-clip", LINE_BADGE_ROOM)
            .children(
              ...slots.leading,
              ...draw(topTokens.slice(0, leadingTop)),
              ...slots.afterIcon,
              ...draw(topTokens.slice(leadingTop)),
            ),
          h.span
            .class(
              "relative ml-auto flex h-5 shrink-0 items-stretch justify-end text-xs",
              slots.jumpLabel !== null ? JUMP_HINT_SLOT_CLASS : "",
            )
            .children(
              h.span
                .class(
                  "pointer-events-none flex items-center self-center tabular-nums text-secondary-label",
                  slots.actions.length > 0
                    ? "group-hover:absolute group-hover:right-0 group-hover:opacity-0 group-has-[:focus-visible]:absolute group-has-[:focus-visible]:right-0 group-has-[:focus-visible]:opacity-0"
                    : "",
                )
                .children(slotted),
              slots.actions.length > 0 &&
                h.span
                  .class(
                    "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 group-hover:pointer-events-auto group-hover:static group-hover:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100",
                  )
                  .children(...slots.actions),
              slots.jumpLabel !== null && JumpBadge(h, slots.jumpLabel),
            ),
        ),
      middleFolds
        ? null
        : h.div
            .class("mt-1 flex min-w-0 gap-1.5 overflow-hidden", LINE_BADGE_ROOM, wrapLine("middle"))
            .children(...draw(resolved.middle ?? [])),
      bottomFolds
        ? null
        : h.div
            .class(
              "mt-0.5 flex min-h-4 min-w-0 items-center gap-1.5 overflow-x-clip text-xs text-secondary-label",
              LINE_BADGE_ROOM,
              titleLine === "bottom" ? wrapLine("bottom") : "",
            )
            .children(...draw(resolved.bottom ?? [])),
    );
}

function drawThreadCard(h: H, thread: SidebarThread, view: RowView) {
  const { m } = view;
  const state = rowState(view, thread);
  const status = resolveThreadStatus(thread);
  const isUnread = !view.isActive && isUnreadThread(thread);
  const recede = shouldRecede({
    status,
    isUnread,
    isWoke: view.woke,
    isActive: view.isActive,
    isSelected: view.isSelected,
  });
  const pinned = thread.pinned === true;
  const prBadge = pullRequestBadge(thread, m, view.livePullRequest);
  const row = trackRowFocus(h.li, threadKey(thread.ref));
  const lease = rowLease(thread, view.livePullRequest);
  return (lease === null ? row : row.onMount(lease))
    .key(threadKey(thread.ref))
    .attr("data-thread-item", threadKey(thread.ref))
    .attr("data-sidebar-section", pinned ? "pinned" : "active")
    .class("list-none py-0.5")
    .children(
      rowSurface(h, view, state, thread, pinned ? "pinned" : "active")
        .class(surfaceClass(view, recede))
        .children(
          CardLines(
            h,
            thread,
            {
              m,
              layout: view.layout,
              avatar: state.avatar,
              projectName: state.project?.repoName ?? state.project?.title ?? null,
              checkout: view.checkout,
              environmentLabel: view.environmentLabel,
              driver: view.driver,
              dark: view.dark,
              age: view.age,
              isActive: view.isActive,
              woke: view.woke,
              connection: view.connection,
            },
            {
              title: (className) =>
                view.renameTitle !== null
                  ? RenameField(h, m, view.renameTitle, "card")
                  : TitleText(
                      h,
                      thread,
                      [
                        "text-start text-sm",
                        className,
                        recede
                          ? "font-normal text-foreground/75 group-hover:text-foreground"
                          : "font-medium text-foreground",
                        thread.titleRegenerating === true ? "text-muted-foreground" : "",
                      ].join(" "),
                    ),
              leading: [view.hasDraft && DraftIndicator(h, m)],
              afterIcon: [
                pinned && PinIndicator(h, m, thread),
                HostPressureIcon(h, view.hostPressureNote),
              ],
              afterTitle: [view.attaching && Spinner(h, { size: 12 })],
              pullRequest: prBadge !== null && PullRequestBadge(h, m, thread, prBadge),
              issues: IssueBadge(h, m, thread, view.issueState),
              terminals: TerminalBadge(h, m, thread, view.runningTerminals),
              actions: [
                view.hasDraft && DiscardDraftButton(h, m, threadKey(thread.ref)),
                view.canSnooze && SnoozeButton(h, m, thread, view.woke, view.snoozeMenuOpen),
                sidebarTip(h, {
                  id: `settle:${threadKey(thread.ref)}`,
                  label: m(msg("Settle thread")),
                  element: PlainButton(h, {
                    onPress: SidebarMessage.PressedSettleThread({ thread: thread.ref }),
                  })
                    .attr("aria-label", m(msg("Settle thread")))
                    .class(ROW_ACTION, "-mr-1")
                    .children(LucideIcon(h, Check, { size: 14 }), m(msg("Settle"))),
                }),
              ],
              jumpLabel: view.jumpLabel,
            },
          ),
        ),
    );
}

/**
 * A row whose pull request may be read live holds apps/web's lease while near the list's visible
 * part, so only rows the user can reach read it.
 */
const rowLease = (thread: SidebarThread, live: PullRequestSummary | null) =>
  // A merged pull request is final, so its row has nothing left to read.
  thread.pullRequest == null || live?.state === "merged"
    ? null
    : LeaseRowNearViewport({ row: threadKey(thread.ref) });

/** The one-line row for working, snoozed and settled rows. */
export function SlimRow(
  h: H,
  ctx: RowContext,
  thread: SidebarThread,
  section: SidebarSection,
  jumpIndex: number,
  /** apps/web's "outline" row: a thread group's member, under its heading. */
  outline: OutlineRow | null = null,
) {
  const view = rowViewOf(ctx, thread, jumpIndex);
  const lines = outline === null ? null : OutlineLines(h, view, thread);
  const multiline = lines?.metaLine != null;
  const { m } = view;
  const state = rowState(view, thread);
  const key = threadKey(thread.ref);
  const trailing =
    section === "snoozed" && thread.snoozedUntil && outline?.sharedWake !== true
      ? h.span
          .class("inline-flex items-center gap-1 tabular-nums text-info-foreground")
          .children(
            LucideIcon(h, AlarmClock, { size: 12 }),
            snoozeWakeLabel(thread.snoozedUntil, { now: ctx.derived.now }, m),
          )
      : outline !== null
        ? // A member keeps the line for its title: no time, and its status as an icon alone.
          OutlineStatus(h, view, thread)
        : section === "settled"
          ? h.span.class("tabular-nums").children(shortAge(settledTimestamp(thread), ctx.nowMs, m))
          : TopStatusLabel(h, view, thread);
  const action = (
    actionKey: string,
    label: string,
    title: string,
    onPress: SidebarMessage,
    icon: ReturnType<typeof LucideIcon<SidebarMessage>>,
  ) =>
    sidebarTip(h, {
      id: `${actionKey}:${key}`,
      label: title,
      element: PlainButton(h, { onPress })
        .attr("aria-label", label)
        .class(ROW_ACTION, "-mr-1")
        .children(icon),
    });
  const actions =
    section === "snoozed"
      ? [
          action(
            "wake",
            m(msg("Wake thread now")),
            m(msg("Wake thread now")),
            SidebarMessage.PressedUnsnoozeThread({ thread: thread.ref }),
            LucideIcon(h, AlarmClockOff, { size: 12 }),
          ),
        ]
      : section === "settled"
        ? [
            action(
              "unsettle",
              m(msg("Un-settle thread")),
              m(msg("Un-settle thread")),
              SidebarMessage.PressedUnsettleThread({ thread: thread.ref }),
              LucideIcon(h, Undo2, { size: 14 }),
            ),
          ]
        : thread.settled === true
          ? []
          : [
              ...(view.hasDraft ? [DiscardDraftButton(h, m, key)] : []),
              ...(view.canSnooze
                ? [SnoozeButton(h, m, thread, view.woke, view.snoozeMenuOpen)]
                : []),
              action(
                "settle",
                m(msg("Settle thread")),
                m(msg("Settle thread")),
                SidebarMessage.PressedSettleThread({ thread: thread.ref }),
                LucideIcon(h, Check, { size: 12 }),
              ),
            ];
  const receded = section === "settled";
  // A thread dragged on its own can land in another group, so it drops its tint.
  const tinted = !!outline?.tint && ctx.model.settings.groupTint === true && !view.dragged;
  const row = trackRowFocus(h.li, key);
  // A member that shows its pull request reads it live while near view, as a card does.
  const lease = shows(view.layout, "pullRequest") ? rowLease(thread, view.livePullRequest) : null;
  return (lease === null ? row : row.onMount(lease))
    .key(`${section}:${key}`)
    .attr("data-sidebar-section", section)
    .attr("data-outline-member", outline === null ? undefined : "")
    .class(
      "list-none",
      outline === null ? "" : "relative ps-5",
      tinted && outline?.tint
        ? [
            "isolate before:absolute before:inset-x-0 before:-top-px before:bottom-0 before:-z-10",
            outline.last ? "before:rounded-b-md" : "",
            PROJECT_ICON_TINT_CLASSES[outline.tint],
          ].join(" ")
        : "",
    )
    .children(
      outline === null
        ? null
        : // apps/web's connector: one opacity group, so the rail and the branch never add up.
          h.span
            .attr("aria-hidden", "true")
            .class(
              "pointer-events-none absolute start-3 -top-px bottom-0 w-2 text-sidebar-foreground",
              outline.active ? "opacity-40" : "opacity-20",
            )
            .children(
              outline.last
                ? null
                : h.span.class("absolute inset-y-0 start-0 border-s border-current"),
              h.span.class(
                "absolute start-0 top-0 h-[calc(--spacing(4.5)+1px)] w-full rounded-es border-s border-b border-current",
              ),
            ),
      rowSurface(h, view, state, thread, section)
        .class(
          surfaceClass(view, receded, tinted),
          multiline ? "flex flex-col justify-center py-1.5" : "flex h-9 items-center",
          outline === null ? "px-2.5" : "ps-3 pe-2.5",
        )
        .children(
          h.div
            .class(
              multiline
                ? "flex h-6 min-w-0 items-center gap-2.5"
                : "flex h-7 min-w-0 flex-1 items-center gap-2.5",
            )
            .children(
              // A folder already names the project, so its rows keep only the indent.
              outline !== null
                ? shows(view.layout, "projectIcon")
                  ? h.span
                      .class(
                        "flex shrink-0 items-center transition-opacity",
                        receded ? DIMMED_PROJECT_ICON : "",
                      )
                      .children(ProjectBadge(h, state.avatar))
                  : null
                : ctx.props.projectFolders === true && section === "active"
                  ? h.span.class("size-4 shrink-0")
                  : !shows(view.layout, "projectIcon")
                    ? null
                    : h.span
                        .class(
                          "flex shrink-0 items-center transition-opacity",
                          view.isActive && !receded ? "" : DIMMED_PROJECT_ICON,
                        )
                        .children(ProjectBadge(h, state.avatar)),
              view.hasDraft && DraftIndicator(h, m),
              view.renameTitle !== null
                ? RenameField(h, m, view.renameTitle, "slim")
                : TitleText(
                    h,
                    thread,
                    "flex-1 truncate " +
                      (receded
                        ? "text-start text-sm text-sidebar-muted-foreground group-hover:text-foreground group-focus-within:text-foreground"
                        : view.isActive || view.woke
                          ? "text-start text-sm text-foreground"
                          : "text-start text-sm text-sidebar-foreground/90 group-hover:text-foreground"),
                  ),
              lines !== null && lines.traits,
              HostPressureIcon(h, view.hostPressureNote),
              view.attaching && Spinner(h, { size: 12 }),
              // As apps/web's slim rows: only the items the row layout shows.
              outline === null &&
                shows(view.layout, "terminals") &&
                TerminalBadge(h, m, thread, view.runningTerminals),
              outline === null &&
                shows(view.layout, "issues") &&
                IssueBadge(h, m, thread, view.issueState),
              h.span
                .class(
                  "relative flex h-6 shrink-0 items-center justify-end text-xs text-secondary-label",
                  // A group member's empty slot takes back the row's gap, so pins sit flush.
                  outline === null ? "ml-auto min-w-8" : "-ml-2.5 *:not-empty:ml-2.5",
                  view.jumpLabel !== null ? JUMP_HINT_SLOT_CLASS : "",
                )
                .children(
                  h.span
                    .class(
                      "inline-flex justify-end tabular-nums transition-opacity",
                      actions.length > 0
                        ? "group-hover:opacity-0 group-focus-within:opacity-0"
                        : "",
                    )
                    .children(
                      view.woke
                        ? h.span
                            .class(
                              "inline-flex items-center gap-1 font-medium text-info-foreground",
                            )
                            .children(
                              StatusIcon(h, "woke"),
                              outline === null &&
                                m(msg({ context: "thread status: woke from snooze" })`Woke`),
                            )
                        : trailing,
                    ),
                  h.span
                    .class(
                      "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100",
                      // A group member shows no time, so its controls take their own room past
                      // its traits.
                      outline !== null ? "group-hover:static has-[:focus-visible]:static" : "",
                    )
                    .children(actions),
                ),
            ),
          multiline && lines?.metaLine,
        ),
    );
}

const DIMMED_PROJECT_ICON =
  "opacity-40 grayscale group-hover:opacity-100 group-hover:grayscale-0 group-focus-within:opacity-100 group-focus-within:grayscale-0";

/** A group member's status: its icon alone, or nothing where a lone row would show its age. */
function OutlineStatus(h: H, view: RowView, thread: SidebarThread) {
  const top = topStatusOf(view, thread);
  return top === null || top.icon === "woke"
    ? null
    : h.span
        .attr("role", "img")
        .attr("aria-label", top.label)
        .class("inline-flex items-center", top.className)
        .children(StatusIcon(h, top.icon));
}

export function SectionHeader(
  h: H,
  ctx: RowContext,
  options: {
    readonly section: SidebarSection;
    readonly label: string;
    readonly count: number;
    readonly expanded: boolean;
    readonly onToggle: SidebarMessage;
    /** The first shelf pushes itself and the shelves after it to the bottom of the list. */
    readonly pinToBottom?: boolean;
  },
) {
  // As apps/web: a drag can settle a thread, but Working and Snoozed take no drops.
  const acceptsDrop = options.section === "settled";
  const dragging =
    acceptsDrop && ctx.model.dragging !== null && ctx.model.dragging.section !== options.section;
  const header = h.li
    .key(`header:${options.section}`)
    .class("relative mx-0.5 h-8 shrink-0 list-none", options.pinToBottom ? "mt-auto" : "");
  return (
    acceptsDrop
      ? header
          .dropTarget({ accepts: [THREAD_DRAG_TYPE], dropEffect: "move" })
          .on("drop", ({ data }) => {
            const dragged = threadOfDomKey(data[THREAD_DRAG_TYPE]);
            return dragged
              ? SidebarMessage.DroppedOnSection({ section: options.section, dragged })
              : undefined;
          })
      : header
  ).children(
    // apps/web: an empty shelf has nothing to open, so its header is no toggle.
    (options.count > 0
      ? PlainButton(h, { onPress: options.onToggle })
          .ref(TreeButtonRef.at(`shelf:${options.section}`))
          .attr("aria-expanded", options.expanded ? "true" : "false")
          .attr("data-sidebar-row", `shelf:${options.section}`)
          .on("keydown", treeKeyOf(`shelf:${options.section}`), { preventDefault: true })
          .class(
            "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          )
      : h.div.class("select-none")
    )
      .class(
        "flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs font-medium",
        dragging ? "text-sidebar-foreground/80" : "text-sidebar-muted-foreground",
      )
      .children(
        h.span.class("min-w-0 truncate").children(options.label),
        // A header with a trailing count drops its rule so it doesn't read as a leader.
        h.span.attr("aria-hidden", "true").class("invisible h-px min-w-2 flex-1"),
        h.span.class("font-normal tabular-nums").children(String(options.count)),
        options.count > 0 &&
          h.span
            .class(
              "inline-flex shrink-0 transition-transform",
              options.expanded ? "" : "-rotate-90",
            )
            .children(LucideIcon(h, ChevronDown, { size: 12 })),
      ),
  );
}

/** A thread group member's place under its heading. */
export interface OutlineRow {
  readonly last: boolean;
  readonly active: boolean;
  readonly sharedWake: boolean;
  readonly tint?: ProjectIconColor | null;
}

/**
 * apps/web's SidebarThreadGroup heading: the group's name and member count, which collapses its
 * rows; a collapsed group shows the most urgent state among them.
 */
export function GroupHeading(h: H, ctx: RowContext, heading: GroupHeadingEntry) {
  const { group, members, collapsed, active, section } = heading;
  const dot = collapsed ? resolveFolderDot(members) : null;
  const pullRequestCount = groupPullRequestCount(members);
  const pullRequestLabel = `${pullRequestCount}${heading.partial ? "+" : ""}`;
  const menuOpen =
    ctx.model.menu?.target === "group" &&
    ctx.model.menu.groupId === group.id &&
    ctx.model.menu.section === section;
  // apps/web: a heading drags its members with it, within Pinned or Active.
  const sortable = section === "pinned" || section === "active";
  const draggable = sortable && ctx.props.shortcutsDisabled !== true;
  const tint = ctx.model.settings.groupTint === true ? groupIconColor(group.icon) : null;
  const li = h.li
    .key(`heading:${heading.id}`)
    .attr(
      "data-drop-edge",
      ctx.model.dropSlot?.row === heading.id ? ctx.model.dropSlot.edge : undefined,
    )
    .class(
      "group/heading relative flex h-9 shrink-0 list-none items-center pt-1",
      tint !== null
        ? [
            "isolate before:absolute before:inset-x-0 before:top-1 before:bottom-0 before:-z-10 before:rounded-t-md",
            collapsed ? "before:rounded-b-md" : "",
            PROJECT_ICON_TINT_CLASSES[tint],
          ].join(" ")
        : "",
      dropLineOf(ctx, heading.id),
    );
  return (
    (
      draggable
        ? li
            .draggable(
              {
                [GROUP_DRAG_TYPE]: heading.id,
                [THREADS_DRAG_TYPE]: members.map((member) => threadKey(member.ref)).join("\n"),
              },
              { effectAllowed: "move" },
            )
            .on("dragstart", () => SidebarMessage.StartedGroupDrag({ groupId: group.id, section }))
            .on("dragend", () => SidebarMessage.EndedGroupDrag())
            .onMount(GroupDragImage({}))
        : li
    )
      .dropTarget({
        accepts: sortable ? [THREAD_DRAG_TYPE, GROUP_DRAG_TYPE] : [THREAD_DRAG_TYPE],
        dropEffect: "move",
      })
      .on("dragover", () => SidebarMessage.DraggedOverGroupHeading({ groupId: group.id, section }))
      .on("dragleave", () => SidebarMessage.LeftDropRow({ row: heading.id }))
      .on("drop", ({ data }) => {
        const moved = sortable ? draggedGroupIn(section, data) : undefined;
        if (moved !== undefined) {
          return moved === group.id
            ? undefined
            : SidebarMessage.DroppedGroup({ groupId: moved, section, onGroup: group.id });
        }
        const dragged = threadOfDomKey(data[THREAD_DRAG_TYPE]);
        return dragged
          ? SidebarMessage.DroppedOnGroupHeading({ groupId: group.id, section, dragged })
          : undefined;
      })
      // apps/web: right click opens the heading's menu at the pointer.
      .on(
        "contextmenu",
        ({ x, y }) => SidebarMessage.OpenedGroupMenu({ groupId: group.id, section, x, y }),
        { preventDefault: true },
      )
      .children(
        PlainButton(h, {
          onPress: SidebarMessage.ToggledThreadGroup({ section, groupId: group.id }),
        })
          .ref(TreeButtonRef.at(heading.id))
          .attr("aria-expanded", collapsed ? "false" : "true")
          .attr("data-sidebar-row", heading.id)
          .on("keydown", treeKeyOf(heading.id), { preventDefault: true })
          .class(
            // The count ends where the rows' status icons end. A touch screen shows the menu button beside it.
            "flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md ps-1.5 pe-2.5 any-pointer-coarse:pe-9 text-left text-sm font-medium outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            active
              ? "text-sidebar-foreground"
              : "text-sidebar-foreground/75 hover:text-sidebar-foreground",
          )
          .children(
            h.span
              .class("inline-flex shrink-0 text-icon-muted", collapsed ? "-rotate-90" : "")
              .children(LucideIcon(h, ChevronDown, { size: 12 })),
            group.icon === undefined
              ? null
              : ProjectIcon(h, { title: group.name, icon: group.icon, size: 16 }),
            h.span
              .class("min-w-0 flex-1 truncate")
              .attr("dir", textDirection(group.name))
              .onMount(TitleWhenCutOff({ text: group.name }))
              .children(group.name),
            dot !== null &&
              h.span
                .class("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS[dot])
                .children(h.span.class("sr-only").children(ctx.m(FOLDER_DOT_LABEL[dot]))),
            heading.sharedWakeAt !== null &&
              h.span
                .attr("data-shared-wake", "")
                .class("flex shrink-0 items-center gap-1 text-xs font-normal text-info-foreground")
                .children(
                  LucideIcon(h, Clock, { size: 12 }).attr("class", "size-3"),
                  snoozeWakeLabel(heading.sharedWakeAt, { now: ctx.derived.now }, ctx.m),
                ),
            pullRequestCount > 0 &&
              h.span
                .class(
                  "flex shrink-0 items-center gap-0.5 text-xs font-normal text-secondary-label tabular-nums",
                )
                .children(
                  LucideIcon(h, PR_BADGE_ICONS["pull-request"], { size: 12 })
                    .attr("aria-hidden", "true")
                    .attr("class", "size-3"),
                  h.span.attr("aria-hidden", "true").children(pullRequestLabel),
                  h.span
                    .class("sr-only")
                    .children(ctx.m(msg`Pull requests: ${{ count: pullRequestLabel }}`)),
                ),
            h.span
              .class(
                "min-w-3 text-center text-xs font-normal text-secondary-label tabular-nums not-any-pointer-coarse:group-has-[[data-sidebar-action-for]:focus-visible]/heading:opacity-0 not-any-pointer-coarse:group-any-hover/heading:opacity-0",
                menuOpen ? "not-any-pointer-coarse:opacity-0" : "",
              )
              .children(`${members.length}${heading.partial ? "+" : ""}`),
          ),
        // Sits over the count, which hides while this shows. The open menu takes the hover.
        h.span
          .class(
            "absolute top-1 right-0.5 bottom-0 flex items-center opacity-0 group-any-hover/heading:opacity-100 has-[:focus-visible]:opacity-100 any-pointer-coarse:opacity-100 sm:right-1",
            menuOpen ? "opacity-100" : "",
          )
          .children(
            Button(h, {
              variant: "ghost-muted",
              size: "icon-xs",
              element: h.button.on("click", ({ x, y }) =>
                SidebarMessage.OpenedGroupMenu({ groupId: group.id, section, x, y }),
              ),
            })
              .attr("data-sidebar-action-for", heading.id)
              .attr("aria-label", ctx.m(msg`Group actions for ${{ name: group.name }}`))
              .attr("aria-haspopup", "menu")
              .attr("aria-expanded", menuOpen ? "true" : "false")
              .children(LucideIcon(h, Ellipsis, { size: 16 })),
          ),
        draggable && groupDragImage(h, group.name, members.length),
      )
  );
}

/** A drop zone that names the section a dragged row would land in. */
export function DragBoundary(h: H, ctx: RowContext, section: "pinned" | "active", label: string) {
  if (ctx.model.dragging === null) return null;
  return h.li
    .key(`boundary:${section}`)
    .class("list-none")
    .children(
      h.div
        .class(
          "flex h-6 items-center px-2.5 text-[10px] font-semibold uppercase tracking-wider text-sidebar-muted-foreground/80",
        )
        .dropTarget({ accepts: [THREAD_DRAG_TYPE], dropEffect: "move" })
        .on("drop", ({ data }) => {
          const dragged = threadOfDomKey(data[THREAD_DRAG_TYPE]);
          return dragged ? SidebarMessage.DroppedOnSection({ section, dragged }) : undefined;
        })
        .children(label),
    );
}

const FOLDER_DOT_CLASS = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg({ context: "project folder status, read after its name" })`, needs you`,
  failed: msg({ context: "project folder status, read after its name" })`, failed`,
  unread: msg({ context: "project folder status, read after its name" })`, done`,
  working: msg({ context: "project folder status, read after its name" })`, working`,
} as const;

export function FolderHeader(
  h: H,
  m: M,
  folder: FolderPage,
  /** A dragged thread would move here (`movable`) and is over the folder now (`moveOver`). */
  move: {
    readonly movable: boolean;
    readonly moveOver: boolean;
    /** The manual project order: the heading drags onto another heading to move its folder. */
    readonly draggable?: boolean;
    /** The project being dragged would move here. */
    readonly projectDrop?: boolean;
  },
) {
  const { project, collapsed, hidden } = folder;
  const count = folder.threads.length;
  const dot = hidden.length > 0 ? resolveFolderDot(hidden) : null;
  const button = PlainButton(h, {
    onPress: SidebarMessage.ToggledProjectFolder({ project: project.ref }),
  });
  // apps/web: a lone thread dropped on another project's folder opens "Move to project…".
  const accepts = [
    ...(move.movable ? [THREAD_DRAG_TYPE] : []),
    ...(move.projectDrop === true ? [PROJECT_DRAG_TYPE] : []),
  ];
  const dragged =
    move.draggable === true
      ? button
          .draggable({ [PROJECT_DRAG_TYPE]: projectKey(project.ref) }, { effectAllowed: "move" })
          .on("dragstart", () => SidebarMessage.StartedProjectDrag({ project: project.ref }))
          .on("dragend", () => SidebarMessage.EndedProjectDrag())
          .class("[&[draggable=true]]:cursor-grab")
      : button;
  const target =
    accepts.length > 0
      ? dragged
          .dropTarget({ accepts, dropEffect: "move" })
          .on("dragover", () => SidebarMessage.DraggedOverProjectFolder({ project: project.ref }))
          .on("dragleave", () => SidebarMessage.LeftProjectFolder({ project: project.ref }))
          .on("drop", ({ data }) => {
            if (data[PROJECT_DRAG_TYPE] !== undefined) {
              return SidebarMessage.DroppedProjectOnFolder({ project: project.ref });
            }
            const thread = threadOfDomKey(data[THREAD_DRAG_TYPE]);
            return thread
              ? SidebarMessage.DroppedOnProjectFolder({ project: project.ref, dragged: thread })
              : undefined;
          })
      : dragged;
  return h.li
    .key(`folder:${projectKey(project.ref)}`)
    .class("group/project-folder relative mt-2 list-none first:mt-0")
    .children(
      target
        .ref(TreeButtonRef.at(folderRowId(project.ref)))
        .attr("data-sidebar-row", folderRowId(project.ref))
        .attr("aria-expanded", collapsed ? "false" : "true")
        .on("keydown", treeKeyOf(folderRowId(project.ref)), { preventDefault: true })
        .attr("aria-label", `${project.title} (${count})`)
        .on(
          "contextmenu",
          ({ x, y }) => SidebarMessage.RightClickedProject({ project: project.ref, x, y }),
          { preventDefault: true },
        )
        .class(
          "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          move.moveOver && "bg-sidebar-row-hover ring-1 ring-inset ring-primary/70",
        )
        .children(
          ProjectBadge(h, project),
          h.span
            .class("min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90")
            .attr("dir", textDirection(project.title))
            .onMount(TitleWhenCutOff({ text: project.title }))
            .children(project.title),
          project.pinned === true &&
            LucideIcon(h, Pin, { size: 12 })
              .attr("aria-label", m(msg("Pinned")))
              .attr("role", "img")
              .attr("class", "size-3 shrink-0 text-sidebar-muted-foreground"),
          dot !== null &&
            h.span
              .class("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS[dot])
              .children(h.span.class("sr-only").children(m(FOLDER_DOT_LABEL[dot]))),
          collapsed &&
            hidden.length > 0 &&
            h.span
              .class(
                "shrink-0 text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible",
              )
              .children(String(hidden.length)),
          h.span
            .class(
              "shrink-0 text-sidebar-muted-foreground transition-transform",
              collapsed && "-rotate-90",
            )
            .children(Icons.chevronDown(h, 12)),
        ),
      // Sits over the count, which hides on hover, and left of the chevron.
      h.span
        .class(
          "absolute inset-y-0 right-6 flex items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100",
        )
        .children(
          Button(h, {
            variant: "ghost-muted",
            size: "icon-xs",
            onPress: SidebarMessage.PressedNewThread({ project: project.ref }),
          })
            .attr("aria-label", m(msg`New thread in ${{ project: project.title }}`))
            .children(Icons.plus(h, 14)),
        ),
    );
}

/** apps/web's "Show N more" / "Show less" row under an open folder's preview. */
export function FolderShowMore(h: H, m: M, folder: FolderPage) {
  const showMore = !folder.collapsed && folder.hidden.length > 0;
  if (!showMore && !folder.canShowLess) return null;
  const count = folder.hidden.length;
  return h.li
    .key(`folder-more:${projectKey(folder.project.ref)}`)
    .class("list-none")
    .children(
      PlainButton(h, {
        onPress: SidebarMessage.PressedFolderShowMore({ project: folder.project.ref }),
      })
        .ref(TreeButtonRef.at(`${folderRowId(folder.project.ref)}:more`))
        .attr("data-sidebar-row", `${folderRowId(folder.project.ref)}:more`)
        .on("keydown", treeKeyOf(`${folderRowId(folder.project.ref)}:more`), {
          preventDefault: true,
        })
        .class(
          "flex h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
        )
        .children(
          h.span
            .class("shrink-0", !showMore && "rotate-180")
            .children(LucideIcon(h, ChevronDown, { size: 16 })),
          showMore
            ? m(
                msg`${plural({ count }, { one: gtPart`Show ${{ count }} more`, other: gtPart`Show ${{ count }} more` })}`,
              )
            : m(msg("Show less")),
        ),
    );
}

// apps/web's settledPrHoverColorClass: a settled row's pull request takes its colour on hover.
const SETTLED_PULL_REQUEST_HOVER: Record<
  NonNullable<PullRequestBadgePresentation["state"]>,
  string
> = {
  draft: "group-hover/sidebar-row:text-zinc-500 dark:group-hover/sidebar-row:text-zinc-400/80",
  open: "group-hover/sidebar-row:text-emerald-600 dark:group-hover/sidebar-row:text-emerald-300/90",
  merged: "group-hover/sidebar-row:text-violet-600 dark:group-hover/sidebar-row:text-violet-300/90",
  closed: "group-hover/sidebar-row:text-red-600 dark:group-hover/sidebar-row:text-red-300/90",
};

/**
 * apps/web's ThreadSearchPullRequestNumber: the badge's look without its controls (the row is
 * the button), shown only when the query names one of the thread's pull requests.
 */
function SearchPullRequestNumber(
  h: H,
  m: M,
  thread: SidebarThread,
  query: string,
  settled: boolean,
  live: PullRequestSummary | null,
) {
  const named = searchNamedPullRequest(thread, query);
  if (named === undefined && !pullRequestMatchesSearchQuery(thread, query)) return null;
  const badge = searchPullRequestBadge(thread, named, m, live);
  if (badge === null) return null;
  return h.span
    .attr("role", "img")
    .attr("aria-label", badge.label)
    .class(
      "inline-flex shrink-0 items-center gap-0.5 text-xs tabular-nums",
      settled
        ? [
            "text-secondary-label transition-colors",
            badge.state === null ? "" : SETTLED_PULL_REQUEST_HOVER[badge.state],
          ].join(" ")
        : badge.tone,
    )
    .children(
      ...(badge.number !== undefined
        ? [
            h.span.class("font-mono").children(`#${badge.number}`),
            ...(badge.more > 0 ? [h.span.class("opacity-60").children(`+${badge.more}`)] : []),
          ]
        : [
            LucideIcon(h, PR_BADGE_ICONS[badge.icon], { size: 12 })
              .attr("aria-hidden", "true")
              .attr("class", "size-3 shrink-0 text-current"),
            h.span.children(badge.text),
          ]),
    );
}

/**
 * apps/web's SidebarSearchResultRow: an option of the search box's listbox (focus stays in the
 * box) with the project icon, title, a pull request the query names, the age and, for a message
 * match, its excerpt. The mouse takes the highlight as it moves over it; it opens the thread's
 * hover card, drags out as chat context and takes dropped files.
 */
export function SearchResultRow(
  h: H,
  ctx: RowContext,
  thread: SidebarThread,
  options: {
    readonly highlighted: boolean;
    /** The arrow keys moved the highlight here. */
    readonly keyboardHighlighted: boolean;
    /** A file drag is over the row. */
    readonly fileDragOver: boolean;
    /** The search as typed, which a pull request number shows for. */
    readonly query: string;
    readonly match?: {
      readonly snippet: string;
      readonly source: "user" | "assistant" | undefined;
      readonly query: string;
    };
  },
) {
  const view = rowViewOf(ctx, thread, -1);
  const { m } = view;
  const state = rowState(view, thread);
  const key = threadKey(thread.ref);
  const id = threadPreviewTriggerId(thread.ref);
  const settled = thread.settled === true;
  const lit = options.highlighted || view.isActive;
  const regenerating = thread.titleRegenerating === true;
  const title = h.span
    .class(
      "min-w-0 flex-1 truncate",
      settled ? "font-normal" : "font-medium",
      regenerating
        ? "relative text-muted-foreground"
        : settled && !lit
          ? "text-secondary-label/70 group-hover/sidebar-row:text-foreground"
          : "text-foreground",
    )
    .attr("dir", textDirection(thread.title))
    .children(
      thread.title,
      regenerating &&
        h.span
          .attr("aria-hidden", "true")
          .class("live-activity-focus pointer-events-none absolute inset-y-0 select-none")
          .children(
            h.span
              .class("live-activity-focus-counter block")
              .children(
                h.span
                  .class("live-activity-focus-aligned block truncate text-foreground")
                  .children(thread.title),
              ),
          ),
    );
  const option = h.div
    .attr("id", id)
    .attr("role", "option")
    .attr("tabindex", "-1")
    .attr("aria-selected", options.highlighted ? "true" : "false")
    .attr("aria-current", view.isActive ? "page" : undefined)
    .attr("aria-describedby", `${id}-pr`)
    .attr(
      "aria-label",
      [thread.title, state.project?.title ?? null].filter((part) => part !== null).join(", "),
    )
    .ref(ThreadRowRef.at(key))
    .attr("data-sidebar-row", key)
    .class(
      "group/sidebar-row group/v2-row flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1 text-left text-sm outline-none",
      lit
        ? "bg-sidebar-row-active text-sidebar-foreground"
        : "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
      options.keyboardHighlighted ? "ring-2 ring-inset ring-ring" : "",
      options.highlighted
        ? "forced-colors:outline-solid forced-colors:outline-2 forced-colors:-outline-offset-2"
        : "",
      options.fileDragOver ? "ring-1 ring-inset ring-primary/70" : "",
      options.fileDragOver && !view.isActive ? "bg-sidebar-row-hover" : "",
    )
    .on("pointermove", () =>
      options.highlighted
        ? undefined
        : SidebarMessage.HighlightedSearchResult({ thread: thread.ref }),
    )
    // Focus stays in the search box, as for Enter: a focused result would lose focus as the
    // results close, and its recovery scrolls the list away from the opened thread.
    .on("pointerdown", () => undefined, { preventDefault: "always" })
    .on("click", () =>
      SidebarMessage.ClickedThread({ thread: thread.ref, meta: false, ctrl: false, shift: false }),
    )
    .on(
      "contextmenu",
      ({ x, y }) => SidebarMessage.RightClickedThread({ thread: thread.ref, x, y }),
      { preventDefault: true },
    )
    // Results drag out only as chat context.
    .draggable({ [THREAD_DRAG_TYPE]: key }, { effectAllowed: "move" })
    .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
    .on("dragenter", () => SidebarMessage.EnteredSearchResultFileDrop({ thread: thread.ref }))
    .on("dragleave", () => SidebarMessage.LeftSearchResultFileDrop({ thread: thread.ref }))
    .on("drop", ({ files }) =>
      files.length > 0
        ? SidebarMessage.DroppedFilesOnThread({ thread: thread.ref, files: [...files] })
        : undefined,
    )
    .children(
      state.avatar !== undefined &&
        h.span
          .class(
            "flex size-4 shrink-0 items-center transition-opacity",
            settled && !lit
              ? "opacity-40 grayscale group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0"
              : "",
          )
          .children(ProjectBadge(h, state.avatar)),
      h.span.class("flex min-w-0 flex-1 flex-col").children(
        h.span.class("flex min-w-0 items-center gap-2.5").children(
          regenerating ? title.onMount(ObserveVisibleAnimation({})) : title,
          h.span
            .attr("id", `${id}-pr`)
            .class("contents")
            .children(
              SearchPullRequestNumber(h, m, thread, options.query, settled, view.livePullRequest),
            ),
          h.span
            .class("min-w-8 shrink-0 text-right text-xs text-muted-foreground/55 tabular-nums")
            .children(view.age),
        ),
        options.match !== undefined &&
          h.span
            .class("truncate text-xs text-muted-foreground/85")
            .children(SearchMatchExcerpt(h, m, options.match)),
      ),
    );
  const lease = rowLease(thread, view.livePullRequest);
  return (lease === null ? h.li : h.li.onMount(lease))
    .key(`search:${key}`)
    .attr("role", "presentation")
    .class("list-none")
    .children(
      // As apps/web's ThreadHoverCardTrigger: the whole row opens the thread's hover card.
      PreviewCard.TriggerOn(option, {
        open: view.preview,
        popupId: THREAD_PREVIEW_ID,
        delay: 600,
        closeDelay: 200,
      }),
    );
}

/** The Ctrl+Tab list as the model holds it while Ctrl is down. */
interface RecentSwitcherView {
  readonly order: ReadonlyArray<string>;
  readonly highlight: number;
  readonly covered: boolean;
}

/**
 * apps/web's RecentThreadSwitcher list: the recent threads, the highlighted one read out, opened
 * as Ctrl is released. Focus stays where it was, so a live region speaks the highlight.
 */
export function RecentThreadsOverlay(h: H, ctx: RowContext, switcher: RecentSwitcherView) {
  const { m } = ctx;
  const threads = new Map(ctx.props.threads.map((thread) => [threadKey(thread.ref), thread]));
  const drafts = new Map(ctx.model.drafts.map((draft) => [draft.key, draft]));
  const count = switcher.order.length;
  const unsent = m(msg("Unsent draft"));
  let spokenHighlight = "";
  const options = switcher.order.flatMap((key, index) => {
    const thread = threads.get(key);
    const draft = thread === undefined ? drafts.get(key) : undefined;
    if (thread === undefined && draft === undefined) return [];
    const current = index === 0 && !switcher.covered;
    const view = thread === undefined ? null : rowViewOf(ctx, thread, -1);
    const top = view === null || thread === undefined ? null : topStatusOf(view, thread);
    // apps/web: an unsent draft reads as its first line, else as "Unsent draft".
    const title = thread?.title ?? (draft?.preview || unsent);
    const project = ctx.derived.projectByKey.get(
      thread !== undefined ? projectKey(thread.groupProject) : (draft?.projectKey ?? ""),
    );
    const environmentId = thread?.ref.environmentId ?? project?.ref.environmentId;
    const environment =
      environmentId === undefined
        ? null
        : (ctx.model.environmentLabels[environmentId] ?? thread?.environmentLabel ?? null);
    const spoken = [
      title,
      project?.title,
      environment,
      thread === undefined ? (draft?.preview ? unsent : null) : top?.label,
      current ? m(msg({ context: "the thread you are on now" })`current`) : null,
      m(msg`${{ position: index + 1 }} of ${{ count }}`),
    ]
      .filter(Boolean)
      .join(", ");
    const selected = index === switcher.highlight;
    if (selected) spokenHighlight = spoken;
    return [
      h.div
        .key(key)
        .attr("role", "option")
        .attr("aria-selected", selected ? "true" : "false")
        .attr("aria-label", spoken)
        .class(
          "flex cursor-default select-none items-center gap-2.5 rounded-sm px-2 py-1.5 text-sm aria-selected:bg-accent aria-selected:text-accent-foreground",
        )
        .on("click", SidebarMessage.ChoseRecentThread({ index }))
        // On macOS a primary click with Ctrl held, as the list is, is a context menu.
        .on(
          "contextmenu",
          ({ button }) => (button === 0 ? SidebarMessage.ChoseRecentThread({ index }) : undefined),
          { preventDefault: true },
        )
        .children(
          project !== undefined && ProjectBadge(h, project),
          h.span
            .attr("aria-hidden", "true")
            .class("flex min-w-0 flex-1 flex-col")
            .children(
              h.span
                .class("flex h-5 min-w-0 items-center gap-1.5")
                .children(
                  h.span
                    .class("min-w-0 flex-1 truncate font-medium")
                    .attr("dir", textDirection(title))
                    .children(title),
                  h.span
                    .class("flex shrink-0 items-center text-xs tabular-nums text-muted-foreground")
                    .children(
                      top !== null
                        ? topStatusNode(h, top)
                        : current
                          ? m(msg({ context: "the thread you are on now" })`Current`)
                          : view !== null
                            ? view.age
                            : draft?.preview
                              ? unsent
                              : null,
                    ),
                ),
              // apps/web: the project, the machine with its glyph, then the thread's agents.
              h.span
                .class("flex h-4 min-w-0 items-center gap-1.5 text-xs text-secondary-label")
                .children(
                  project !== undefined &&
                    h.span
                      .class("max-w-[40%] shrink-0 truncate")
                      .attr("dir", textDirection(project.title))
                      .children(project.title),
                  environment === null || environmentId === undefined
                    ? h.span.class("flex-1")
                    : [
                        project !== undefined &&
                          h.span.class("shrink-0 text-muted-foreground/70").children("·"),
                        MachineIcon(
                          h,
                          ctx.props.environmentMachines?.[environmentId] ?? "server",
                          14,
                        ).attr("class", "size-3.5 shrink-0 text-icon-muted"),
                        h.span
                          .class("min-w-0 flex-1 truncate")
                          .attr("dir", textDirection(environment))
                          .children(environment),
                      ],
                  view !== null &&
                    h.span
                      .class("inline-flex shrink-0 items-center gap-1")
                      .children(AgentsItem(h, view.driver, view.dark)),
                ),
            ),
        ),
    ];
  });
  const control = isMacPlatform(navigator.platform) ? "⌃" : "Ctrl";
  return h.div
    .key("recent-threads")
    .class("contents")
    .children(
      // Once shown, the backdrop takes outside presses; focus stays where it was.
      h.div
        .class("fixed inset-0 z-[130] [-webkit-app-region:no-drag]")
        .on("pointerdown", SidebarMessage.CancelledRecentSwitcher(), { preventDefault: true }),
      h.div
        .attr("aria-live", "polite")
        .attr("aria-atomic", "true")
        .class("sr-only")
        .children(spokenHighlight),
      h.div
        .class(
          "pointer-events-none fixed inset-0 z-[131] flex flex-col items-center px-4 pt-[max(1rem,10vh)] pb-[10vh] [-webkit-app-region:no-drag]",
        )
        .children(
          h.div
            .class(
              "dialog-glass pointer-events-auto relative flex max-h-full min-h-0 w-full max-w-xl min-w-0 flex-col overflow-hidden rounded-2xl border text-popover-foreground",
            )
            .children(
              h.div.class("flex min-h-0 flex-col p-2").children(
                h.div
                  .attr("id", "recent-threads-heading")
                  .class("px-2 py-1.5 text-xs font-medium text-muted-foreground")
                  .children(m(msg("Recent threads"))),
                h.div
                  .attr("role", "listbox")
                  .attr("aria-labelledby", "recent-threads-heading")
                  .class("min-h-0 overflow-y-auto overscroll-contain")
                  .children(options),
              ),
              h.div
                .attr("data-slot", "command-footer")
                .class(
                  "relative flex items-center gap-x-3 gap-y-1.5 rounded-b-[calc(var(--radius-2xl)-1px)] border-t border-foreground/[0.07] bg-foreground/[0.025] px-4 py-2.5 text-sm font-medium text-muted-foreground",
                )
                .children(
                  h.span
                    .class("inline-flex items-center gap-1")
                    .children(
                      Kbd(h, { tone: "strong" }).children(control),
                      m(msg("Release to open")),
                    ),
                  h.span
                    .class("inline-flex items-center gap-1")
                    .children(Kbd(h, { tone: "strong" }).children("Esc"), m(msg("Cancel"))),
                ),
            ),
        ),
    );
}
