import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { snoozeWakeLabel } from "@t3tools/client-runtime/state/thread-settled";
import { Html } from "@effect/ui/html";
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
  UserRound,
} from "lucide";

import { Button, LucideIcon, PlainButton, PreviewCard, Spinner } from "../../ui/index.ts";
import { sameThreadRef, threadPath } from "../../model.ts";
import { parseThreadKey, projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { Icons } from "../Icons.ts";
import { relativeTimeElapsedMs } from "../../lib/time.ts";
import { ProjectAvatar, ProviderGlyph, SearchMatchExcerpt, sidebarTip } from "./sidebarVisuals.ts";
import { projectOf, type SidebarDerived } from "./sidebarDerive.ts";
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
function IssueBadge(h: H, ctx: RowContext, thread: SidebarThread) {
  const issues = thread.issues ?? [];
  const first = issues[0];
  if (first === undefined) return null;
  const label =
    issues.length === 1
      ? ctx.m(msg`Issue ${{ key: first.displayKey }}: ${{ title: first.title }}`)
      : ctx.m(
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
function PullRequestBadge(h: H, badge: PullRequestBadgePresentation) {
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
        .on("click", () => undefined)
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
                  : AlarmClock;
  return LucideIcon(h, node, { size });
}

function RenameField(h: H, ctx: RowContext, title: string, variant: "card" | "slim") {
  return h.input
    .ref(RenameInput)
    .attr("aria-label", ctx.m(msg("Thread title")))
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
function TitleLink(h: H, ctx: RowContext, thread: SidebarThread, className: string) {
  return PreviewCard.Trigger(h, {
    props: {
      open: sameThreadRef(ctx.model.previewThread, thread.ref),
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
function DraftIndicator(h: H, ctx: RowContext) {
  return h.span
    .attr("role", "img")
    .attr("aria-label", ctx.m(msg("Unsent draft")))
    .attr("title", ctx.m(msg("Unsent draft")))
    .class("inline-flex shrink-0 items-center text-warning-foreground")
    .children(Icons.squarePen(h, 12));
}

/** The row's hover actions: plain text-coloured buttons that fill the status slot's height. */
const ROW_ACTION =
  "inline-flex h-full cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

function DiscardDraftButton(h: H, ctx: RowContext, key: string) {
  return sidebarTip(h, ctx.model, {
    id: `discard-draft:${key}`,
    label: ctx.m(msg("Discard draft")),
    element: PlainButton(h, { onPress: SidebarMessage.PressedDiscardDraft({ key }) })
      .class(ROW_ACTION)
      .attr("aria-label", ctx.m(msg("Discard draft")))
      .children(Icons.x(h, 14)),
  });
}

function SnoozeButton(h: H, ctx: RowContext, thread: SidebarThread) {
  return sidebarTip(h, ctx.model, {
    id: `snooze:${threadKey(thread.ref)}`,
    label: ctx.m(msg("Snooze thread")),
    element: PlainButton(h, {
      onPress: SidebarMessage.PressedSnoozeMenu({ thread: thread.ref }),
    })
      .class(ROW_ACTION)
      .attr("id", snoozeTriggerId(thread.ref))
      .attr("aria-label", ctx.m(msg("Snooze thread")))
      .attr("aria-haspopup", "menu")
      .children(LucideIcon(h, Clock, { size: 12 })),
  });
}

interface RowState {
  readonly thread: SidebarThread;
  readonly project: SidebarProject | undefined;
  /** The project whose icon the row draws: its own when grouping folded it under `project`. */
  readonly avatar: SidebarProject | undefined;
  readonly isActive: boolean;
  readonly isSelected: boolean;
  readonly isRenaming: boolean;
  readonly statusLabel: string | null;
  readonly jumpLabel: string | null;
  /** An unsent composer draft, shown only away from the open thread. */
  readonly hasDraft: boolean;
  readonly attaching: boolean;
}

export function avatarProject(
  ctx: Pick<RowContext, "model">,
  thread: SidebarThread,
  project: SidebarProject | undefined,
): SidebarProject | undefined {
  const own = thread.memberProject;
  if (own === undefined || project === undefined) return project;
  return {
    ...project,
    ref: own.ref,
    title: own.title,
    workspaceRoot: own.workspaceRoot,
    icon: own.icon ?? null,
    faviconUrl: ctx.model.favicons[projectKey(own.ref)] ?? null,
  };
}

function rowState(ctx: RowContext, thread: SidebarThread, jumpIndex: number): RowState {
  const isActive = sameThreadRef(ctx.props.selectedThread, thread.ref);
  const status = resolveThreadStatus(thread);
  const isUnread = !isActive && isUnreadThread(thread);
  const isWoke = !isActive && wokeAtUnseen(thread, ctx.derived.now) !== null;
  const top = resolveTopStatus({ thread, status, isUnread, isWoke, resolve: ctx.m });
  const project = projectOf(ctx.derived, thread.groupProject);
  const renaming = ctx.model.renaming;
  const key = threadKey(thread.ref);
  return {
    thread,
    project,
    avatar: avatarProject(ctx, thread, project),
    isActive,
    isSelected: includesThread(ctx.model.selection, thread.ref),
    isRenaming: renaming?.target === "thread" && sameThreadRef(renaming.thread, thread.ref),
    statusLabel: top?.label ?? null,
    jumpLabel:
      ctx.model.jumpHints && jumpIndex >= 0 && jumpIndex < 9 ? String(jumpIndex + 1) : null,
    // Composer drafts are stored under the thread's `threadKey`.
    hasDraft: !isActive && ctx.model.drafts.some((draft) => draft.key === key),
    attaching: includesThread(ctx.model.attaching, thread.ref),
  };
}

function rowSurface(h: H, ctx: RowContext, state: RowState, section: SidebarSection) {
  const { thread } = state;
  const label = [thread.title, state.statusLabel, state.project ? state.project.title : null]
    .filter((part) => part !== null)
    .join(", ");
  const base = h.div
    .attr("role", "button")
    .attr("tabindex", "0")
    .attr("aria-label", label)
    .attr("data-sidebar-row", threadKey(thread.ref))
    .attr("aria-current", state.isActive ? "page" : undefined)
    .on("click", ({ meta, ctrl, shift }) =>
      SidebarMessage.ClickedThread({ thread: thread.ref, meta, ctrl, shift }),
    )
    .on("dblclick", () => SidebarMessage.DoubleClickedThread({ thread: thread.ref }))
    // apps/web's intent prefetch: a mouse resting on the row loads the thread before the click.
    .on("pointerenter", () =>
      sameThreadRef(ctx.model.intentThread, thread.ref)
        ? undefined
        : SidebarMessage.RestedOnThread({ thread: thread.ref }),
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
  const acceptsFiles = !state.isActive;
  const accepts = [...(sortable ? [THREAD_DRAG_TYPE] : []), ...(acceptsFiles ? ["Files"] : [])];
  const withDrag =
    state.isRenaming || ctx.props.shortcutsDisabled === true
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

function surfaceClass(ctx: RowContext, state: RowState, recede: boolean) {
  const dragged =
    ctx.model.dragging !== null && sameThreadRef(ctx.model.dragging.thread, state.thread.ref);
  return [
    "group relative w-full cursor-pointer select-none overflow-hidden rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    state.isActive
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
      : state.isSelected
        ? "bg-sidebar-row-selected text-sidebar-foreground"
        : recede
          ? "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
    dragged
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

function TopStatusLabel(
  h: H,
  ctx: RowContext,
  thread: SidebarThread,
  isActive: boolean,
  iconSize = 16,
) {
  const status = resolveThreadStatus(thread);
  const isUnread = !isActive && isUnreadThread(thread);
  const wokeAt = isActive ? null : wokeAtUnseen(thread, ctx.derived.now);
  const top = resolveTopStatus({
    thread,
    status,
    isUnread,
    isWoke: wokeAt !== null,
    resolve: ctx.m,
  });
  if (top === null) {
    return h.span
      .class("tabular-nums text-secondary-label")
      .children(shortAge(threadActivityTimestamp(thread), ctx.nowMs, ctx.m));
  }
  return h.span
    .class("inline-flex items-center gap-1 font-medium", top.className)
    .children(StatusIcon(h, top.icon, iconSize), top.label);
}

/** The thread's provider driver, looked up from the server's provider instances. */
const driverOf = (ctx: RowContext, thread: SidebarThread) =>
  ctx.model.environment.providers.find((provider) => provider.instanceId === thread.provider)
    ?.driver;

function PinIndicator(h: H, ctx: RowContext, thread: SidebarThread) {
  return sidebarTip(h, ctx.model, {
    id: `unpin:${threadKey(thread.ref)}`,
    label: ctx.m(msg("Unpin thread")),
    element: PlainButton(h, {
      onPress: SidebarMessage.PressedTogglePinThread({ thread: thread.ref, pinned: false }),
    })
      .attr("aria-label", ctx.m(msg("Unpin thread")))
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

/**
 * Everything a card reads beyond its thread and the arguments `ThreadCard` hands `h.lazy`, so a
 * switch rebuilds only the two cards whose state changed. Time enters through what it decides
 * (age bucket, woke, snoozable), never through the clock itself.
 */
function cardInputs(ctx: RowContext, thread: SidebarThread, jumpIndex: number): string {
  const { model, props } = ctx;
  const key = threadKey(thread.ref);
  const renaming = model.renaming;
  const activity = threadActivityTimestamp(thread);
  const elapsed = activity === null ? null : relativeTimeElapsedMs(activity, ctx.nowMs);
  return [
    sameThreadRef(props.selectedThread, thread.ref),
    includesThread(model.selection, thread.ref),
    renaming?.target === "thread" && sameThreadRef(renaming.thread, thread.ref)
      ? `rename:${renaming.title}`
      : "",
    model.jumpHints ? jumpIndex : -1,
    model.drafts.some((draft) => draft.key === key),
    includesThread(model.attaching, thread.ref),
    sameThreadRef(model.intentThread, thread.ref),
    sameThreadRef(model.previewThread, thread.ref),
    model.dragging !== null && sameThreadRef(model.dragging.thread, thread.ref),
    model.tooltip ?? "",
    elapsed === null ? "" : elapsed < 60_000 ? 0 : elapsed,
    wokeAtUnseen(thread, ctx.derived.now) !== null,
    canSnoozeNow(thread, ctx.derived.now),
    props.environmentLabel ?? "",
    props.theme ?? "",
    props.shortcutsDisabled === true,
  ].join("\u0001");
}

// The render's context for `drawCard`: `h.lazy` calls it only within this render's `ThreadCard`.
const cardContext: { current: RowContext | null } = { current: null };

const drawCard = (
  h: H,
  _key: string,
  thread: SidebarThread,
  jumpIndex: number,
  ..._inputs: ReadonlyArray<unknown>
) => drawThreadCard(h, cardContext.current!, thread, jumpIndex);

/** The card for pinned and active threads, as apps/web's SidebarThreadRow "card" variant. */
export function ThreadCard(h: H, ctx: RowContext, thread: SidebarThread, jumpIndex: number) {
  cardContext.current = ctx;
  return h.lazy(
    drawCard,
    threadKey(thread.ref),
    thread,
    jumpIndex,
    cardInputs(ctx, thread, jumpIndex),
    ctx.props.projects,
    ctx.model.favicons,
    ctx.model.environment.providers,
    ctx.m,
  );
}

function drawThreadCard(h: H, ctx: RowContext, thread: SidebarThread, jumpIndex: number) {
  const state = rowState(ctx, thread, jumpIndex);
  const status = resolveThreadStatus(thread);
  const isUnread = !state.isActive && isUnreadThread(thread);
  const isWoke = !state.isActive && wokeAtUnseen(thread, ctx.derived.now) !== null;
  const recede = shouldRecede({
    status,
    isUnread,
    isWoke,
    isActive: state.isActive,
    isSelected: state.isSelected,
  });
  const projectName = state.project?.repoName ?? state.project?.title ?? null;
  const envLabel = thread.environmentLabel ?? ctx.props.environmentLabel ?? null;
  const showSnooze = canSnoozeNow(thread, ctx.derived.now);
  const pinned = thread.pinned === true;
  const provider = ProviderGlyph(h, driverOf(ctx, thread), ctx.props.theme === "dark");
  const diff = (thread.diffInsertions ?? 0) + (thread.diffDeletions ?? 0) > 0;
  const prBadge = pullRequestBadge(thread, ctx.m);
  const issueBadge = IssueBadge(h, ctx, thread);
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
        prBadge !== null && PullRequestBadge(h, prBadge),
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
      rowSurface(h, ctx, state, pinned ? "pinned" : "active")
        .class(surfaceClass(ctx, state, recede))
        .children(
          h.div.class("relative z-10 px-2.5 py-2", metaEmpty ? "h-auto" : "h-[4.875rem]").children(
            h.div.class("flex h-5 min-w-0 items-center gap-1.5").children(
              state.hasDraft && DraftIndicator(h, ctx),
              ProjectBadge(h, state.avatar),
              pinned && PinIndicator(h, ctx, thread),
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
                      TopStatusLabel(h, ctx, thread, state.isActive),
                      state.jumpLabel !== null && JumpBadge(h, state.jumpLabel),
                    ),
                  h.span
                    .class(
                      "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 group-hover:pointer-events-auto group-hover:static group-hover:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100",
                    )
                    .children(
                      state.hasDraft && DiscardDraftButton(h, ctx, threadKey(thread.ref)),
                      showSnooze && SnoozeButton(h, ctx, thread),
                      sidebarTip(h, ctx.model, {
                        id: `settle:${threadKey(thread.ref)}`,
                        label: ctx.m(msg("Settle thread")),
                        element: PlainButton(h, {
                          onPress: SidebarMessage.PressedSettleThread({ thread: thread.ref }),
                        })
                          .attr("aria-label", ctx.m(msg("Settle thread")))
                          .class(ROW_ACTION, "-mr-1")
                          .children(LucideIcon(h, Check, { size: 14 }), ctx.m(msg("Settle"))),
                      }),
                    ),
                ),
            ),
            h.div
              .class("mt-1 flex min-w-0 items-center gap-1.5")
              .children(
                state.isRenaming && ctx.model.renaming
                  ? RenameField(h, ctx, ctx.model.renaming.title, "card")
                  : TitleLink(
                      h,
                      ctx,
                      thread,
                      [
                        "text-start text-sm",
                        recede
                          ? "font-normal text-foreground/75 group-hover:text-foreground"
                          : "font-medium text-foreground",
                        thread.titleRegenerating === true ? "text-muted-foreground" : "",
                      ].join(" "),
                    ),
                state.attaching && Spinner(h, { size: 12 }),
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
  const state = rowState(ctx, thread, jumpIndex);
  const key = threadKey(thread.ref);
  const wokeAt = state.isActive ? null : wokeAtUnseen(thread, ctx.derived.now);
  const trailing =
    section === "snoozed" && thread.snoozedUntil
      ? h.span
          .class("inline-flex items-center gap-1 tabular-nums text-info-foreground")
          .children(
            LucideIcon(h, AlarmClock, { size: 12 }),
            snoozeWakeLabel(thread.snoozedUntil, { now: ctx.derived.now }, ctx.m),
          )
      : section === "settled"
        ? h.span
            .class("tabular-nums")
            .children(shortAge(settledTimestamp(thread), ctx.nowMs, ctx.m))
        : TopStatusLabel(h, ctx, thread, state.isActive, 12);
  const action = (
    actionKey: string,
    label: string,
    title: string,
    onPress: SidebarMessage,
    icon: ReturnType<typeof LucideIcon<SidebarMessage>>,
  ) =>
    sidebarTip(h, ctx.model, {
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
            ctx.m(msg("Wake thread now")),
            ctx.m(msg("Wake thread now")),
            SidebarMessage.PressedUnsnoozeThread({ thread: thread.ref }),
            LucideIcon(h, AlarmClockOff, { size: 12 }),
          ),
        ]
      : section === "settled"
        ? [
            action(
              "unsettle",
              ctx.m(msg("Un-settle thread")),
              ctx.m(msg("Un-settle thread")),
              SidebarMessage.PressedUnsettleThread({ thread: thread.ref }),
              LucideIcon(h, Undo2, { size: 14 }),
            ),
          ]
        : thread.settled === true
          ? []
          : [
              ...(state.hasDraft ? [DiscardDraftButton(h, ctx, key)] : []),
              ...(canSnoozeNow(thread, ctx.derived.now) ? [SnoozeButton(h, ctx, thread)] : []),
              action(
                "settle",
                ctx.m(msg("Settle thread")),
                ctx.m(msg("Settle thread")),
                SidebarMessage.PressedSettleThread({ thread: thread.ref }),
                LucideIcon(h, Check, { size: 12 }),
              ),
            ];
  const receded = section === "settled";
  return h.li
    .key(`${section}:${key}`)
    .class("list-none")
    .children(
      rowSurface(h, ctx, state, section === "search" ? "active" : section)
        .class(
          surfaceClass(ctx, state, receded),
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
                    state.isActive && !receded
                      ? ""
                      : "opacity-40 grayscale group-hover:opacity-100 group-hover:grayscale-0 group-focus-within:opacity-100 group-focus-within:grayscale-0",
                  )
                  .children(ProjectBadge(h, state.avatar)),
            state.hasDraft && DraftIndicator(h, ctx),
            state.isRenaming && ctx.model.renaming
              ? RenameField(h, ctx, ctx.model.renaming.title, "slim")
              : TitleLink(
                  h,
                  ctx,
                  thread,
                  receded
                    ? "text-start text-sm text-sidebar-muted-foreground group-hover:text-foreground group-focus-within:text-foreground"
                    : state.isActive || wokeAt !== null
                      ? "text-start text-sm text-foreground"
                      : "text-start text-sm text-sidebar-foreground/90 group-hover:text-foreground",
                ),
            state.attaching && Spinner(h, { size: 12 }),
            IssueBadge(h, ctx, thread),
            h.span
              .class(
                "relative ml-auto flex h-6 min-w-8 shrink-0 items-center justify-end text-xs text-secondary-label",
              )
              .children(
                h.span
                  .class(
                    "inline-flex justify-end tabular-nums transition-opacity",
                    wokeAt === null ? "group-hover:opacity-0 group-focus-within:opacity-0" : "",
                  )
                  .children(
                    wokeAt !== null
                      ? h.span
                          .class(
                            "inline-flex items-center gap-1 font-medium text-warning-foreground",
                          )
                          .children(
                            LucideIcon(h, AlarmClock, { size: 12 }),
                            ctx.m(msg({ context: "thread status: woke from snooze" })`Woke`),
                          )
                      : trailing,
                    state.jumpLabel !== null && JumpBadge(h, state.jumpLabel),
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
              .children(SearchMatchExcerpt(h, ctx.m, match)),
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

export function FolderHeader(
  h: H,
  m: M,
  project: SidebarProject,
  count: number,
  hiddenCount: number,
  collapsed: boolean,
) {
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
          collapsed &&
            hiddenCount > 0 &&
            h.span
              .class(
                "shrink-0 text-xs tabular-nums text-sidebar-muted-foreground group-hover/project-folder:invisible",
              )
              .children(String(hiddenCount)),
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
