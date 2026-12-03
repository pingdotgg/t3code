import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { Html } from "effect/ui/html";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  AlarmClock,
  AlarmClockOff,
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleDotDashed,
  Clock,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Layers,
  Laptop,
  MessageCircleQuestion,
  Pin,
  PinOff,
  ShieldQuestion,
  Undo2,
  Unplug,
  UserRound,
} from "lucide";

import { Button, LucideIcon, PlainButton, PreviewCard, Spinner } from "../../ui/index.ts";
import { sameThreadRef, threadPath } from "../../model.ts";
import { parseThreadKey, projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { Icons } from "../Icons.ts";
import { ProjectAvatar, ProviderGlyph, SearchMatchExcerpt, sidebarTip } from "./sidebarVisuals.ts";
import type { SidebarDerived } from "./sidebarDerive.ts";
import {
  canSnoozeNow,
  includesThread,
  isUnreadThread,
  resolveThreadStatus,
  resolveTopStatus,
  settledTimestamp,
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
} from "./sidebarLogic.ts";
import { SidebarMessage, type SidebarModel, type SidebarProps } from "./sidebarSchema.ts";
import {
  type PullRequestBadgeIcon,
  type PullRequestBadgePresentation,
  pullRequestBadge,
} from "./sidebarPullRequestBadge.ts";

const PR_BADGE_ICONS = {
  "pull-request": GitPullRequestArrow,
  draft: GitPullRequestDraft,
  closed: GitPullRequestClosed,
  merged: GitMerge,
  stack: Layers,
} satisfies Record<PullRequestBadgeIcon, unknown>;

/**
 * apps/web's issue ThreadLinkBadge: one issue shows its key, several their count. apps/web tints
 * it by the issue's live state when it has fetched it; the shell carries none, so it stays muted.
 */
function IssueBadge(h: H, m: M, thread: SidebarThread) {
  const issues = thread.issues ?? [];
  const first = issues[0];
  if (first === undefined) return null;
  const label =
    issues.length === 1
      ? m(msg`Issue ${{ key: first.displayKey }}: ${{ title: first.title }}`)
      : m(
          msg`${plural({ count: issues.length }, { one: gtPart`${{ count: issues.length }} linked issue`, other: gtPart`${{ count: issues.length }} linked issues` })}`,
        );
  return h.span
    .attr("role", "img")
    .attr("aria-label", label)
    .class(
      "inline-flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-muted-foreground",
    )
    .children(
      LucideIcon(h, CircleDot, { size: 12 }).attr("class", "size-3 shrink-0"),
      h.span
        .class("max-w-16 truncate")
        .children(issues.length === 1 ? first.displayKey.replace(/^#/, "") : String(issues.length)),
    );
}

/** apps/web's ThreadLinkBadge: the state icon and the badge text, in the state's tone. */
function PullRequestBadge(h: H, badge: PullRequestBadgePresentation, thread: ScopedThreadRef) {
  const body = [
    LucideIcon(h, PR_BADGE_ICONS[badge.icon], { size: 12 }).attr("class", "size-3 shrink-0"),
    h.span.class("max-w-16 truncate").children(badge.text),
  ];
  const cls = [
    "inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded-sm text-xs font-normal tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring",
    badge.tone,
  ];
  return badge.opensList || badge.url === null
    ? h.span
        .attr("role", "img")
        .attr("aria-label", badge.label)
        .class(...cls)
        .children(...body)
    : h.a
        .attr("href", badge.url)
        .attr("target", "_blank")
        .attr("rel", "noopener noreferrer")
        .attr("aria-label", badge.label)
        // A modified or middle click keeps the link's browser meaning.
        .on(
          "click",
          ({ button, meta, ctrl, shift, alt }) =>
            button !== 0 || meta || ctrl || shift || alt || badge.url === null
              ? undefined
              : SidebarMessage.PressedPullRequestBadge({ thread, url: badge.url }),
          { preventDefault: true },
        )
        .class(...cls)
        .children(...body);
}

type H = Html.H<SidebarMessage>;

/** Drag data carries the row's `threadKey`. */
export const THREAD_DRAG_TYPE = "application/x-t3-thread";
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
  readonly woke: boolean;
  /** The thread's environment is down. */
  readonly connection: EnvironmentConnection | null;
  readonly canSnooze: boolean;
  readonly age: string;
  /** The row the thread shows under, as the props list it, and its icon file. */
  readonly project: SidebarProject | undefined;
  readonly favicon: string | null;
  /** The icon file of the thread's own project, when grouping folded it under `project`. */
  readonly memberFavicon: string | null;
  readonly driver: string | undefined;
  readonly environmentLabel: string | null;
  readonly dark: boolean;
  readonly draggable: boolean;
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
    woke: !isActive && wokeAtUnseen(thread, derived.now) !== null,
    connection: model.environmentConnections[thread.ref.environmentId] ?? null,
    canSnooze: canSnoozeNow(thread, derived.now),
    age: shortAge(threadActivityTimestamp(thread), ctx.nowMs, ctx.m),
    project: derived.projectRowByKey.get(groupKey),
    favicon: model.favicons[groupKey] ?? null,
    memberFavicon: own === undefined ? null : (model.favicons[projectKey(own.ref)] ?? null),
    driver: model.environment.providers.find((provider) => provider.instanceId === thread.provider)
      ?.driver,
    environmentLabel: thread.environmentLabel ?? props.environmentLabel ?? null,
    dark: props.theme === "dark",
    draggable: props.shortcutsDisabled !== true,
  };
}

export function ProjectBadge(h: H, project: SidebarProject | undefined, size: "sm" | "md" = "md") {
  return ProjectAvatar(h, project, size === "sm" ? 14 : 16);
}

export function StatusIcon(h: H, icon: TopStatusIcon, size = 16) {
  const node =
    icon === "working"
      ? CircleDashed
      : icon === "waiting"
        ? CircleDotDashed
        : icon === "input"
          ? MessageCircleQuestion
          : icon === "request"
            ? UserRound
            : icon === "approval"
              ? ShieldQuestion
              : icon === "failed"
                ? CircleAlert
                : icon === "done"
                  ? CircleCheck
                  : icon === "connection"
                    ? Unplug
                    : AlarmClock;
  return LucideIcon(h, node, { size });
}

function RenameField(h: H, m: M, title: string, variant: "card" | "slim") {
  return h.input
    .ref(RenameInput)
    .attr("aria-label", m(msg("Thread title")))
    .attr("dir", "auto")
    .class(
      "min-w-0 flex-1 rounded-sm bg-card px-1 text-[13px] font-medium text-foreground outline-none ring-1 ring-inset ring-border focus:ring-foreground",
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

/** The row's title as a link to the thread; it opens the sidebar's hover card. */
function TitleLink(h: H, view: RowView, thread: SidebarThread, className: string) {
  return PreviewCard.Trigger(h, {
    props: {
      open: view.preview,
      popupId: THREAD_PREVIEW_ID,
      delay: 600,
      closeDelay: 200,
    },
  })
    .attr("id", threadPreviewTriggerId(thread.ref))
    .attr("href", threadPath(thread.ref))
    .attr("tabindex", "-1")
    .attr("dir", "auto")
    .class("min-w-0 flex-1 truncate outline-none", className)
    .on(
      "click",
      ({ meta, ctrl, shift }) =>
        SidebarMessage.ClickedThread({ thread: thread.ref, meta, ctrl, shift }),
      { preventDefault: true },
    )
    .children(thread.title);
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

function SnoozeButton(h: H, m: M, thread: SidebarThread) {
  return sidebarTip(h, {
    id: `snooze:${threadKey(thread.ref)}`,
    label: m(msg("Snooze thread")),
    element: PlainButton(h, {
      onPress: SidebarMessage.PressedSnoozeMenu({ thread: thread.ref }),
    })
      .class(ROW_ACTION)
      .attr("id", snoozeTriggerId(thread.ref))
      .attr("aria-label", m(msg("Snooze thread")))
      .attr("aria-haspopup", "menu")
      .children(LucideIcon(h, Clock, { size: 12 })),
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
  return {
    ...project,
    ref: own.ref,
    title: own.title,
    workspaceRoot: own.workspaceRoot,
    icon: own.icon ?? null,
    faviconUrl: memberFavicon,
  };
}

interface RowState {
  readonly project: SidebarProject | undefined;
  readonly avatar: SidebarProject | undefined;
  readonly statusLabel: string | null;
}

function rowState(view: RowView, thread: SidebarThread): RowState {
  const status = resolveThreadStatus(thread);
  const isUnread = !view.isActive && isUnreadThread(thread);
  const top = resolveTopStatus({
    thread,
    status,
    isUnread,
    isWoke: view.woke,
    connection: view.connection,
    resolve: view.m,
  });
  const project =
    view.favicon && view.project ? { ...view.project, faviconUrl: view.favicon } : view.project;
  return {
    project,
    avatar: avatarProject(thread, project, view.memberFavicon),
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
  const base = h.div
    .attr("role", "button")
    .attr("tabindex", "0")
    .attr("aria-label", label)
    .attr("data-sidebar-row", threadKey(thread.ref))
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
      ({ key, shift, composing }) =>
        composing ||
        !(key === "Enter" || key === " " || key === "F2" || key === "ContextMenu" || key === "F10")
          ? undefined
          : SidebarMessage.PressedThreadKey({ thread: thread.ref, key, shift }),
      { preventDefault: true },
    )
    .on(
      "contextmenu",
      ({ x, y }) => SidebarMessage.RightClickedThread({ thread: thread.ref, x, y }),
      { preventDefault: true },
    );
  const sortable = section === "pinned" || section === "active";
  // The open thread's composer takes its own drops; other rows add files to their draft.
  const acceptsFiles = !view.isActive;
  const accepts = [...(sortable ? [THREAD_DRAG_TYPE] : []), ...(acceptsFiles ? ["Files"] : [])];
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
        .on("drop", ({ data, files, y, height }) => {
          if (files.length > 0) {
            return acceptsFiles
              ? SidebarMessage.DroppedFilesOnThread({ thread: thread.ref, files: [...files] })
              : undefined;
          }
          const dragged = threadOfDomKey(data[THREAD_DRAG_TYPE]);
          return dragged && sortable
            ? SidebarMessage.DroppedOnThread({ thread: thread.ref, dragged, y, height })
            : undefined;
        });
}

function surfaceClass(view: RowView, recede: boolean) {
  return [
    "group relative w-full cursor-pointer select-none overflow-hidden rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    view.isActive
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
      : view.isSelected
        ? "bg-sidebar-row-selected text-sidebar-foreground"
        : recede
          ? "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
    view.dragged
      ? "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active text-sidebar-foreground opacity-100 shadow-lg"
      : "",
  ].join(" ");
}

function JumpBadge(h: H, label: string) {
  return h.span
    .class(
      "ml-1 inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded border border-sidebar-border px-1 font-mono text-[10px] text-sidebar-muted-foreground",
    )
    .children(label);
}

function TopStatusLabel(h: H, view: RowView, thread: SidebarThread, iconSize = 16) {
  const status = resolveThreadStatus(thread);
  const isUnread = !view.isActive && isUnreadThread(thread);
  const top = resolveTopStatus({
    thread,
    status,
    isUnread,
    isWoke: view.woke,
    connection: view.connection,
    resolve: view.m,
  });
  if (top === null) {
    return h.span.class("tabular-nums text-secondary-label").children(view.age);
  }
  return h.span
    .class("inline-flex items-center gap-1 font-medium", top.className)
    .children(StatusIcon(h, top.icon, iconSize), top.label);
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
    view.woke,
    view.connection,
    view.canSnooze,
    view.age,
    view.project,
    view.favicon,
    view.memberFavicon,
    view.driver,
    view.environmentLabel,
    view.dark,
    view.draggable,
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
  woke: boolean,
  connection: EnvironmentConnection | null,
  canSnooze: boolean,
  age: string,
  project: SidebarProject | undefined,
  favicon: string | null,
  memberFavicon: string | null,
  driver: string | undefined,
  environmentLabel: string | null,
  dark: boolean,
  draggable: boolean,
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
    woke,
    connection,
    canSnooze,
    age,
    project,
    favicon,
    memberFavicon,
    driver,
    environmentLabel,
    dark,
    draggable,
  });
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
  const projectName = state.project?.repoName ?? state.project?.title ?? null;
  const envLabel = view.environmentLabel;
  const pinned = thread.pinned === true;
  const provider = ProviderGlyph(h, view.driver, view.dark);
  const diff = (thread.diffInsertions ?? 0) + (thread.diffDeletions ?? 0) > 0;
  const prBadge = pullRequestBadge(thread, m);
  const issueBadge = IssueBadge(h, m, thread);
  const metaEmpty = envLabel === null && prBadge === null && issueBadge === null && !diff;
  const meta = metaEmpty
    ? null
    : h.div.class("mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-secondary-label").children(
        envLabel !== null
          ? [
              h.span
                .key("machine")
                .class("inline-flex shrink-0 text-icon-muted")
                .children(LucideIcon(h, Laptop, { size: 14 })),
              h.span.key("env").class("min-w-0 flex-1 truncate").children(envLabel),
            ]
          : h.span.class("flex-1"),
        prBadge !== null && PullRequestBadge(h, prBadge, thread.ref),
        issueBadge,
        diff &&
          h.span
            .class("shrink-0 font-mono")
            .children(
              h.span
                .class("text-diff-addition-foreground")
                .children(`+${formatDiffCount(thread.diffInsertions ?? 0)}`),
              " ",
              h.span
                .class("text-diff-deletion-foreground")
                .children(`−${formatDiffCount(thread.diffDeletions ?? 0)}`),
            ),
        provider !== null &&
          h.span
            .attr("aria-hidden", "true")
            .class("pointer-events-none ml-auto inline-flex shrink-0 items-center gap-1")
            .children(provider),
      );

  return h.li
    .key(threadKey(thread.ref))
    .attr("data-thread-item", threadKey(thread.ref))
    .class("list-none py-0.5")
    .children(
      rowSurface(h, view, state, thread, pinned ? "pinned" : "active")
        .class(surfaceClass(view, recede))
        .children(
          h.div.class("relative z-10 px-2.5 py-2", metaEmpty ? "h-auto" : "h-[4.875rem]").children(
            h.div.class("flex h-5 min-w-0 items-center gap-1.5").children(
              view.hasDraft && DraftIndicator(h, m),
              ProjectBadge(h, state.avatar),
              pinned && PinIndicator(h, m, thread),
              h.span
                .class("min-w-0 flex-1 truncate text-xs font-normal text-secondary-label")
                .children(projectName ?? ""),
              h.span
                .class(
                  "relative ml-auto flex h-5 min-w-8 shrink-0 items-stretch justify-end text-xs",
                )
                .children(
                  h.span
                    .class(
                      "pointer-events-none flex items-center self-center tabular-nums group-hover:absolute group-hover:right-0 group-hover:opacity-0 group-has-[:focus-visible]:absolute group-has-[:focus-visible]:right-0 group-has-[:focus-visible]:opacity-0",
                    )
                    .children(
                      TopStatusLabel(h, view, thread),
                      view.jumpLabel !== null && JumpBadge(h, view.jumpLabel),
                    ),
                  h.span
                    .class(
                      "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 group-hover:pointer-events-auto group-hover:static group-hover:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100",
                    )
                    .children(
                      view.hasDraft && DiscardDraftButton(h, m, threadKey(thread.ref)),
                      view.canSnooze && SnoozeButton(h, m, thread),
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
                    ),
                ),
            ),
            h.div
              .class("mt-1 flex min-w-0 items-center gap-1.5")
              .children(
                view.renameTitle !== null
                  ? RenameField(h, m, view.renameTitle, "card")
                  : TitleLink(
                      h,
                      view,
                      thread,
                      [
                        "text-start text-sm",
                        recede
                          ? "font-normal text-foreground/75 group-hover:text-foreground"
                          : "font-medium text-foreground",
                        thread.titleRegenerating === true ? "text-muted-foreground" : "",
                      ].join(" "),
                    ),
                view.attaching && Spinner(h, { size: 12 }),
                metaEmpty && provider !== null
                  ? h.span
                      .attr("aria-hidden", "true")
                      .class("inline-flex shrink-0 items-center gap-1")
                      .children(provider)
                  : null,
              ),
            meta,
          ),
        ),
    );
}

/** The one-line row for working, snoozed, settled and search rows. */
export function SlimRow(
  h: H,
  ctx: RowContext,
  thread: SidebarThread,
  section: SidebarSection | "search",
  jumpIndex: number,
  match?: {
    readonly snippet: string;
    readonly source: "user" | "assistant" | undefined;
    readonly query: string;
  },
) {
  const view = rowViewOf(ctx, thread, jumpIndex);
  const { m } = view;
  const state = rowState(view, thread);
  const key = threadKey(thread.ref);
  const trailing =
    section === "snoozed" && thread.snoozedUntil
      ? h.span
          .class("inline-flex items-center gap-1 tabular-nums text-info-foreground")
          .children(
            LucideIcon(h, AlarmClock, { size: 12 }),
            snoozeWakeLabel(thread.snoozedUntil, { now: ctx.derived.now }, m),
          )
      : section === "settled"
        ? h.span.class("tabular-nums").children(shortAge(settledTimestamp(thread), ctx.nowMs, m))
        : TopStatusLabel(h, view, thread, 12);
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
              ...(view.canSnooze ? [SnoozeButton(h, m, thread)] : []),
              action(
                "settle",
                m(msg("Settle thread")),
                m(msg("Settle thread")),
                SidebarMessage.PressedSettleThread({ thread: thread.ref }),
                LucideIcon(h, Check, { size: 12 }),
              ),
            ];
  const receded = section === "settled";
  return h.li
    .key(`${section}:${key}`)
    .class("list-none")
    .children(
      rowSurface(h, view, state, thread, section === "search" ? "active" : section)
        .class(
          surfaceClass(view, receded),
          match === undefined ? "flex h-9 items-center" : "flex flex-col justify-center py-1",
          "px-2.5",
        )
        .children(
          h.div.class("flex h-7 min-w-0 flex-1 items-center gap-2.5").children(
            // A folder already names the project, so its rows keep only the indent.
            ctx.props.projectFolders === true && section === "active"
              ? h.span.class("size-4 shrink-0")
              : h.span
                  .class(
                    "flex shrink-0 items-center transition-opacity",
                    view.isActive && !receded
                      ? ""
                      : "opacity-40 grayscale group-hover:opacity-100 group-hover:grayscale-0 group-focus-within:opacity-100 group-focus-within:grayscale-0",
                  )
                  .children(ProjectBadge(h, state.avatar)),
            view.hasDraft && DraftIndicator(h, m),
            view.renameTitle !== null
              ? RenameField(h, m, view.renameTitle, "slim")
              : TitleLink(
                  h,
                  view,
                  thread,
                  receded
                    ? "text-start text-sm text-sidebar-muted-foreground group-hover:text-foreground group-focus-within:text-foreground"
                    : view.isActive || view.woke
                      ? "text-start text-sm text-foreground"
                      : "text-start text-sm text-sidebar-foreground/90 group-hover:text-foreground",
                ),
            view.attaching && Spinner(h, { size: 12 }),
            IssueBadge(h, m, thread),
            h.span
              .class(
                "relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end text-xs text-secondary-label",
              )
              .children(
                h.span
                  .class(
                    "inline-flex justify-end tabular-nums transition-opacity",
                    view.woke ? "" : "group-hover:opacity-0 group-focus-within:opacity-0",
                  )
                  .children(
                    view.woke
                      ? h.span
                          .class(
                            "inline-flex items-center gap-1 font-medium text-warning-foreground",
                          )
                          .children(
                            LucideIcon(h, AlarmClock, { size: 12 }),
                            m(msg({ context: "thread status: woke from snooze" })`Woke`),
                          )
                      : trailing,
                    view.jumpLabel !== null && JumpBadge(h, view.jumpLabel),
                  ),
                h.span
                  .class(
                    "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100",
                  )
                  .children(actions),
              ),
          ),
          match !== undefined &&
            h.div
              .class("truncate ps-6.5 pb-0.5 text-xs text-sidebar-muted-foreground")
              .children(SearchMatchExcerpt(h, m, match)),
        ),
    );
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
  const dragging = ctx.model.dragging !== null && ctx.model.dragging.section !== options.section;
  return h.li
    .key(`header:${options.section}`)
    .class("relative mx-0.5 h-8 shrink-0 list-none", options.pinToBottom ? "mt-auto" : "")
    .dropTarget({ accepts: [THREAD_DRAG_TYPE], dropEffect: "move" })
    .on("drop", ({ data }) => {
      const dragged = threadOfDomKey(data[THREAD_DRAG_TYPE]);
      return dragged
        ? SidebarMessage.DroppedOnSection({ section: options.section, dragged })
        : undefined;
    })
    .children(
      PlainButton(h, { onPress: options.onToggle })
        .attr("aria-expanded", options.expanded ? "true" : "false")
        .attr("data-sidebar-row", `shelf:${options.section}`)
        .class(
          "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
          dragging ? "text-sidebar-foreground/80" : "text-sidebar-muted-foreground",
        )
        .children(
          h.span.class("min-w-0 truncate").children(options.label),
          // A header with a trailing count drops its rule so it doesn't read as a leader.
          h.span.attr("aria-hidden", "true").class("invisible h-px min-w-2 flex-1"),
          h.span.class("font-normal tabular-nums").children(String(options.count)),
          h.span
            .class(
              "inline-flex shrink-0 transition-transform",
              options.expanded ? "" : "-rotate-90",
            )
            .children(LucideIcon(h, ChevronDown, { size: 12 })),
        ),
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

export function FolderHeader(h: H, m: M, folder: FolderPage) {
  const { project, collapsed, hidden } = folder;
  const count = folder.threads.length;
  const dot = hidden.length > 0 ? resolveFolderDot(hidden) : null;
  return h.li
    .key(`folder:${projectKey(project.ref)}`)
    .class("group/project-folder relative mt-2 list-none first:mt-0")
    .children(
      PlainButton(h, { onPress: SidebarMessage.ToggledProjectFolder({ project: project.ref }) })
        .attr("data-sidebar-row", `folder:${projectKey(project.ref)}`)
        .attr("aria-expanded", collapsed ? "false" : "true")
        .attr("aria-label", `${project.title} (${count})`)
        .on(
          "contextmenu",
          ({ x, y }) => SidebarMessage.RightClickedProject({ project: project.ref, x, y }),
          { preventDefault: true },
        )
        .class(
          "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        )
        .children(
          ProjectBadge(h, project),
          h.span
            .class("min-w-0 flex-1 truncate text-sm font-medium text-sidebar-foreground/90")
            .children(project.title),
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
        .attr("data-sidebar-row", `folder:${projectKey(folder.project.ref)}:more`)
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
