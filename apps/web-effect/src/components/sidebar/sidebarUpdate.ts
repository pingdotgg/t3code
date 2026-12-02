import type { UiStruct } from "@effect/ui";
import {
  pickSnoozePreset,
  resolveCustomSnooze,
} from "@t3tools/client-runtime/state/thread-settled";
import { activeThreadSortKey, planPinnedReorder } from "@t3tools/client-runtime/state/thread-sort";
import { planThreadUndo } from "@t3tools/client-runtime/state/thread-undo";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { PersistStoredValue, storedJson } from "../../lib/storage.ts";

import { messagesFor } from "../../i18n/messages.ts";
import { isThreadActiveStatus, sameProjectRef, sameThreadRef } from "../../model.ts";
import { threadJumpIndexFromCommand } from "../../lib/keybindings.ts";
import {
  deriveSidebar,
  projectOf,
  sectionOfThread,
  type SidebarDerived,
  threadOf,
} from "./sidebarDerive.ts";
import {
  canSnoozeNow,
  currentPullRequestUrl,
  includesProject,
  includesThread,
  inferProjectTitleFromPath,
  isSnoozedNow,
  moveId,
  resolveAdjacentThread,
  resolveSettleAdvanceTarget,
  type SidebarThread,
} from "./sidebarLogic.ts";
import {
  buildBulkMenuItems,
  buildProjectMenuItems,
  buildThreadMenuItems,
  currentSnoozePresets,
  findMenuItem,
  type SidebarMenuItem,
} from "./sidebarMenus.ts";
import {
  SETTLED_PAGE_COUNT,
  SidebarEvents,
  type SidebarMenu,
  type SidebarModel,
  SidebarOperation,
  type SidebarProps,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  type UndoStep,
} from "./sidebarSchema.ts";

/** What one message does: Model fields, events, server operations and DOM follow-ups. */
export interface Outcome {
  readonly patch?: UiStruct.EvolveFields<SidebarModel>;
  readonly events?: ReadonlyArray<SidebarEvents>;
  readonly operations?: ReadonlyArray<SidebarOperation>;
  readonly persist?: ReadonlyArray<ReturnType<typeof PersistStoredValue.make>>;
  readonly searchMessages?: string;
  readonly focus?: "rename" | "add-project" | "custom-snooze";
  readonly createGuestShare?: ScopedThreadRef;
  readonly loadOlderSettled?: {
    readonly before: { readonly settledAt: string; readonly thread?: ScopedThreadRef };
    readonly projects: ReadonlyArray<ScopedProjectRef>;
  };
}

export interface Ctx {
  readonly props: SidebarProps;
  readonly model: SidebarModel;
  readonly derived: SidebarDerived;
  readonly m: M;
}

/** Props as the sidebar reads them: an explicit prop wins over the client setting. */
export function effectiveProps(props: SidebarProps, model: SidebarModel): SidebarProps {
  return {
    ...props,
    workingShelf: props.workingShelf ?? model.settings.workingShelf,
    projectFolders: props.projectFolders ?? model.settings.projectFolders,
    confirmThreadDelete: props.confirmThreadDelete ?? model.settings.confirmThreadDelete,
    confirmThreadArchive: props.confirmThreadArchive ?? model.settings.confirmThreadArchive,
  };
}

/** `i18n` is the sidebar's `reads.i18n`: `$.reads.i18n` in update, `h.reads.i18n` in view. */
export const ctxOf = (
  rawProps: SidebarProps,
  model: SidebarModel,
  i18n: { readonly locale: string },
): Ctx => {
  const props = effectiveProps(rawProps, model);
  return { props, model, derived: deriveSidebar(props, model), m: messagesFor(i18n.locale) };
};

/** A thread in the scratch project that has its own folder can become a project. */
export function canTurnIntoProject(ctx: Ctx, thread: SidebarThread): boolean {
  const root = ctx.model.environment.scratchWorkspaceRoot;
  if (!ctx.model.environment.canTurnIntoProject || !thread.worktreePath || root === null) {
    return false;
  }
  const project = projectOf(ctx.derived, thread.groupProject);
  const normalize = (path: string) => path.replace(/[\\/]+$/, "");
  return project !== undefined && normalize(project.workspaceRoot) === normalize(root);
}

export const storedShelves = {
  settled: storedJson("t3code:sidebar:settled-expanded", Schema.Boolean),
  snoozed: storedJson("t3code:sidebar:snoozed-expanded", Schema.Boolean),
  working: storedJson("t3code:sidebar:working-expanded", Schema.Boolean),
} as const;
export const storedWidth = storedJson("t3code:sidebar:width", Schema.Number);

export const clampWidth = (width: number) =>
  Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)));

const NONE: Outcome = {};

function undoInput(thread: SidebarThread) {
  return {
    pinnedAt: thread.pinned === true ? (thread.updatedAt ?? "pinned") : null,
    pinOrderKey: thread.pinOrderKey ?? null,
    activeOrderKey: thread.activeOrderKey ?? null,
    unsettledAt: thread.unsettledAt ?? null,
    snoozedUntil: isSnoozedNow(thread, new Date().toISOString())
      ? (thread.snoozedUntil ?? null)
      : null,
  };
}

function toUndoSteps(steps: ReturnType<typeof planThreadUndo>): ReadonlyArray<UndoStep> {
  return steps.map((step) => {
    switch (step.action) {
      case "pin":
        return step.orderKey ? { action: "pin", orderKey: step.orderKey } : { action: "pin" };
      case "reorderActive":
        return { action: "reorderActive", orderKey: step.orderKey };
      case "snooze":
        return { action: "snooze", snoozedUntil: step.snoozedUntil };
      case "unsettle":
        return step.restoreUnsettledAt === undefined
          ? { action: "unsettle" }
          : { action: "unsettle", restoreUnsettledAt: step.restoreUnsettledAt };
      case "unsnooze":
        return { action: "unsnooze" };
    }
  });
}

function threadsOf(ctx: Ctx, refs: ReadonlyArray<ScopedThreadRef>): ReadonlyArray<SidebarThread> {
  return refs.flatMap((ref) => {
    const thread = threadOf(ctx.derived, ref);
    return thread ? [thread] : [];
  });
}

const isSelected = (ctx: Ctx, ref: ScopedThreadRef) => sameThreadRef(ctx.props.selectedThread, ref);

function undoPatch(
  ctx: Ctx,
  action: "settle" | "snooze" | "unpin",
  threads: ReadonlyArray<SidebarThread>,
  summary: "Settled" | "Snoozed" | "Unpinned",
): UiStruct.EvolveFields<SidebarModel> {
  return {
    undo: {
      token: (ctx.model.undo?.token ?? 0) + 1,
      action: summary,
      count: threads.length,
      entries: threads.map((thread) => ({
        thread: thread.ref,
        steps: toUndoSteps(planThreadUndo(action, undoInput(thread))),
      })),
    },
  };
}

/** Settles threads, opening the next row when the open thread goes. */
export function settleThreads(ctx: Ctx, refs: ReadonlyArray<ScopedThreadRef>): Outcome {
  const threads = threadsOf(ctx, refs).filter((thread) => thread.settled !== true);
  if (threads.length === 0) return NONE;
  const leaving = threads.map((thread) => thread.ref);
  const remaining = ctx.derived.visibleThreads.filter(
    (ref) => !includesThread(leaving, ref) || isSelected(ctx, ref),
  );
  return {
    patch: { ...undoPatch(ctx, "settle", threads, "Settled"), selection: [], menu: null },
    events: threads.map((thread) =>
      SidebarEvents.RequestedSettleThread({
        thread: thread.ref,
        nextThread: isSelected(ctx, thread.ref)
          ? resolveSettleAdvanceTarget(remaining, thread.ref)
          : undefined,
      }),
    ),
  };
}

function unsettleThreads(refs: ReadonlyArray<ScopedThreadRef>): Outcome {
  return {
    patch: { menu: null },
    events: refs.map((thread) => SidebarEvents.RequestedUnsettleThread({ thread })),
  };
}

function snoozeThreadsUntil(
  ctx: Ctx,
  refs: ReadonlyArray<ScopedThreadRef>,
  snoozedUntil: string,
): Outcome {
  const threads = threadsOf(ctx, refs).filter((thread) => canSnoozeNow(thread, ctx.derived.now));
  if (threads.length === 0) return { patch: { menu: null } };
  return {
    patch: { ...undoPatch(ctx, "snooze", threads, "Snoozed"), selection: [], menu: null },
    operations: threads.map((thread) =>
      SidebarOperation.SnoozeUntil({ thread: thread.ref, snoozedUntil }),
    ),
  };
}

export function snoozeDefault(ctx: Ctx, ref: ScopedThreadRef): Outcome {
  const thread = threadOf(ctx.derived, ref);
  return {
    patch: thread ? undoPatch(ctx, "snooze", [thread], "Snoozed") : {},
    events: [SidebarEvents.RequestedSnoozeThread({ thread: ref })],
  };
}

function unpinThreads(ctx: Ctx, refs: ReadonlyArray<ScopedThreadRef>): Outcome {
  const threads = threadsOf(ctx, refs).filter((thread) => thread.pinned === true);
  if (threads.length === 0) return { patch: { menu: null } };
  return {
    patch: { ...undoPatch(ctx, "unpin", threads, "Unpinned"), selection: [], menu: null },
    events: threads.map((thread) =>
      SidebarEvents.RequestedTogglePinThread({ thread: thread.ref, pinned: false }),
    ),
  };
}

export function togglePin(ctx: Ctx, thread: ScopedThreadRef, pinned: boolean): Outcome {
  return pinned
    ? { events: [SidebarEvents.RequestedTogglePinThread({ thread, pinned: true })] }
    : unpinThreads(ctx, [thread]);
}

function deleteThreads(ctx: Ctx, refs: ReadonlyArray<ScopedThreadRef>): Outcome {
  const threads = threadsOf(ctx, refs);
  if (threads.length === 0) return { patch: { menu: null } };
  if (ctx.props.confirmThreadDelete === false) {
    return {
      patch: { menu: null, selection: [] },
      events: threads.map((thread) => SidebarEvents.RequestedDeleteThread({ thread: thread.ref })),
    };
  }
  return {
    patch: {
      menu: null,
      confirm: {
        kind: "delete-threads",
        threads: threads.map((thread) => thread.ref),
        title: threads[0]!.title,
      },
    },
  };
}

export function runUndo(ctx: Ctx): Outcome {
  const undo = ctx.model.undo;
  if (undo === null) return NONE;
  const events: SidebarEvents[] = [];
  const operations: SidebarOperation[] = [];
  for (const entry of undo.entries) {
    for (const step of entry.steps) {
      switch (step.action) {
        case "unsettle":
          // Restoring the old un-settle time keeps the thread where it was in Active.
          if (step.restoreUnsettledAt === undefined) {
            events.push(SidebarEvents.RequestedUnsettleThread({ thread: entry.thread }));
          } else {
            operations.push(
              SidebarOperation.RestoreUnsettled({
                thread: entry.thread,
                restoreUnsettledAt: step.restoreUnsettledAt,
              }),
            );
          }
          break;
        case "unsnooze":
          events.push(SidebarEvents.RequestedUnsnoozeThread({ thread: entry.thread }));
          break;
        case "pin":
          operations.push(
            SidebarOperation.PinAt({ thread: entry.thread, orderKey: step.orderKey }),
          );
          break;
        case "reorderActive":
          if (step.orderKey) {
            operations.push(
              SidebarOperation.ReorderActive({ thread: entry.thread, orderKey: step.orderKey }),
            );
          }
          break;
        case "snooze":
          if (step.snoozedUntil) {
            operations.push(
              SidebarOperation.SnoozeUntil({
                thread: entry.thread,
                snoozedUntil: step.snoozedUntil,
              }),
            );
          }
          break;
      }
    }
  }
  return { patch: { undo: null }, events, operations };
}

export function startRename(ctx: Ctx, ref: ScopedThreadRef): Outcome {
  const thread = threadOf(ctx.derived, ref);
  if (!thread) return NONE;
  return {
    patch: { renaming: { target: "thread", thread: ref, title: thread.title }, menu: null },
    focus: "rename",
  };
}

export function commitRename(ctx: Ctx): Outcome {
  const renaming = ctx.model.renaming;
  if (renaming === null) return NONE;
  const title = renaming.title.trim();
  if (title.length === 0) {
    return {
      patch: {
        renaming: null,
        error:
          renaming.target === "thread"
            ? ctx.m(msg("Thread title cannot be empty"))
            : ctx.m(msg("Project title cannot be empty")),
      },
    };
  }
  if (renaming.target === "thread") {
    const current = threadOf(ctx.derived, renaming.thread)?.title;
    return {
      patch: { renaming: null },
      operations:
        current === title
          ? []
          : [SidebarOperation.RenameThread({ thread: renaming.thread, title })],
    };
  }
  const current = projectOf(ctx.derived, renaming.project)?.title;
  return {
    patch: { renaming: null },
    operations:
      current === title
        ? []
        : [SidebarOperation.RenameProject({ project: renaming.project, title })],
  };
}

export function clickedThread(
  ctx: Ctx,
  input: { thread: ScopedThreadRef; meta: boolean; ctrl: boolean; shift: boolean },
): Outcome {
  const { thread } = input;
  if (input.meta || input.ctrl) {
    const selected = ctx.model.selection;
    const selection = includesThread(selected, thread)
      ? selected.filter((ref) => !sameThreadRef(ref, thread))
      : [...selected, thread];
    return { patch: { selection, selectionAnchor: thread, menu: null } };
  }
  if (input.shift) {
    const visible = ctx.derived.visibleThreads;
    const anchor = ctx.model.selectionAnchor ?? ctx.props.selectedThread;
    const from = anchor === null ? -1 : visible.findIndex((ref) => sameThreadRef(ref, anchor));
    const to = visible.findIndex((ref) => sameThreadRef(ref, thread));
    if (from === -1 || to === -1) {
      return { patch: { selection: [thread], selectionAnchor: thread } };
    }
    const [start, end] = from < to ? [from, to] : [to, from];
    return { patch: { selection: visible.slice(start, end + 1), menu: null } };
  }
  const renaming = ctx.model.renaming;
  if (renaming?.target === "thread" && sameThreadRef(renaming.thread, thread)) return NONE;
  return {
    patch: { selection: [], selectionAnchor: thread, menu: null },
    events: [SidebarEvents.SelectedThread({ thread })],
  };
}

export function openThreadMenu(ctx: Ctx, thread: ScopedThreadRef, x: number, y: number): Outcome {
  const selection = ctx.model.selection;
  if (selection.length > 1 && includesThread(selection, thread)) {
    return { patch: { menu: { target: "bulk", thread, x, y, submenu: null } } };
  }
  return {
    patch: {
      selection: [],
      renaming: null,
      menu: { target: "thread", thread, x, y, submenu: null },
    },
  };
}

export function menuItemsFor(ctx: Ctx, menu: SidebarMenu): ReadonlyArray<SidebarMenuItem> {
  const presets = currentSnoozePresets(new Date(ctx.derived.now), ctx.m);
  if (menu.target === "project") {
    return buildProjectMenuItems(
      {
        pinned: projectOf(ctx.derived, menu.project)?.pinned === true,
      },
      ctx.m,
    );
  }
  if (menu.target === "bulk") {
    const threads = threadsOf(ctx, ctx.model.selection);
    return buildBulkMenuItems(
      {
        count: threads.length,
        canSnooze: threads.some((thread) => canSnoozeNow(thread, ctx.derived.now)),
        pinnedCount: threads.filter((thread) => thread.pinned === true).length,
        titleRegeneration: {
          supported: threads.length,
          actionable: threads.filter((thread) => thread.titleRegenerating !== true).length,
        },
        snoozePresets: presets,
      },
      ctx.m,
    );
  }
  const thread = threadOf(ctx.derived, menu.thread);
  if (!thread) return [];
  const project = projectOf(ctx.derived, thread.groupProject);
  return buildThreadMenuItems(
    {
      branch: thread.branch,
      projectFilter: project
        ? { label: project.title, isActive: includesProject(ctx.model.projectScope, project.ref) }
        : null,
      isPinned: thread.pinned === true,
      isSettled: thread.settled === true,
      isSnoozed: isSnoozedNow(thread, ctx.derived.now),
      canSnoozeNow: canSnoozeNow(thread, ctx.derived.now),
      autoSettleEnabled: thread.autoSettleDisabled !== true,
      isRegeneratingTitle: thread.titleRegenerating === true,
      isRunning: isThreadActiveStatus(thread.status),
      hasCompletedRun: thread.latestRunCompletedAt != null,
      canRename: true,
      snoozePresets: presets,
      canShareWithGuest: ctx.model.guestSharingEnvironments.includes(thread.ref.environmentId),
      // Subagent threads are never sidebar rows.
      canMoveWorkspace:
        thread.handoffActive !== true &&
        ctx.model.workspaceMoveEnvironments.includes(thread.ref.environmentId),
      canTurnIntoProject: canTurnIntoProject(ctx, thread),
      supportsAutoSettleOptOut: ctx.model.environment.autoSettleOptOut,
    },
    ctx.m,
  );
}

function pickPreset(ctx: Ctx, presetId: string): string | null {
  const now = new Date(ctx.derived.now);
  const picked = pickSnoozePreset({
    shown: currentSnoozePresets(now, ctx.m),
    id: presetId,
    now,
    resolve: ctx.m,
  });
  return picked?.snoozedUntil ?? null;
}

export function pressedMenuItem(ctx: Ctx, menuItemId: string): Outcome {
  const menu = ctx.model.menu;
  if (menu === null) return NONE;
  const item = findMenuItem(menuItemsFor(ctx, menu), menuItemId);
  if (!item || item.disabled) return NONE;
  if (item.children) {
    return { patch: { menu: { ...menu, submenu: menu.submenu === item.id ? null : item.id } } };
  }
  const close: UiStruct.EvolveFields<SidebarModel> = { menu: null };
  if (menu.target === "project") return projectMenuAction(ctx, menu.project, menuItemId);
  const refs = menu.target === "bulk" ? ctx.model.selection : [menu.thread];
  if (menuItemId.startsWith("snooze:")) {
    if (menuItemId === "snooze:custom") {
      return {
        patch: { ...close, customSnooze: { threads: refs, amount: "2", unit: "hours" } },
        focus: "custom-snooze",
      };
    }
    const until = pickPreset(ctx, menuItemId.slice("snooze:".length));
    return until === null ? { patch: close } : snoozeThreadsUntil(ctx, refs, until);
  }
  if (menu.target === "bulk") {
    switch (menuItemId) {
      case "settle":
        return settleThreads(ctx, refs);
      case "unpin":
        return unpinThreads(ctx, refs);
      case "regenerate-title":
        return {
          patch: { ...close, selection: [] },
          operations: threadsOf(ctx, refs)
            .filter((thread) => thread.titleRegenerating !== true)
            .map((thread) => SidebarOperation.RegenerateTitle({ thread: thread.ref })),
        };
      case "mark-unread":
        return {
          patch: { ...close, selection: [] },
          events: refs.map((thread) => SidebarEvents.RequestedMarkThreadUnread({ thread })),
        };
      case "delete":
        return deleteThreads(ctx, refs);
      default:
        return { patch: close };
    }
  }
  const thread = threadOf(ctx.derived, menu.thread);
  if (!thread) return { patch: close };
  const project = projectOf(ctx.derived, thread.groupProject);
  const ref = thread.ref;
  switch (menuItemId) {
    case "new-thread-on-branch":
      return {
        patch: close,
        events: thread.branch
          ? [
              SidebarEvents.RequestedCreateThreadOnBranch({
                project: thread.groupProject,
                branch: thread.branch,
              }),
            ]
          : [],
      };
    case "pin":
      return { ...togglePin(ctx, ref, true), patch: close };
    case "unpin":
      return unpinThreads(ctx, [ref]);
    case "settle":
      return settleThreads(ctx, [ref]);
    case "unsettle":
      return unsettleThreads([ref]);
    case "unsnooze":
      return { patch: close, events: [SidebarEvents.RequestedUnsnoozeThread({ thread: ref })] };
    case "rename":
      return startRename(ctx, ref);
    case "regenerate-title":
      return { patch: close, operations: [SidebarOperation.RegenerateTitle({ thread: ref })] };
    case "mark-unread":
      return { patch: close, events: [SidebarEvents.RequestedMarkThreadUnread({ thread: ref })] };
    case "fork":
      return { patch: close, events: [SidebarEvents.RequestedForkThread({ thread: ref })] };
    case "filter-by-project":
      return {
        patch: {
          ...close,
          projectScope: includesProject(ctx.model.projectScope, thread.groupProject)
            ? []
            : [thread.groupProject],
        },
      };
    case "auto-settle:enabled":
    case "auto-settle:disabled":
      return {
        patch: close,
        operations: [
          SidebarOperation.SetAutoSettle({
            thread: ref,
            enabled: menuItemId === "auto-settle:enabled",
          }),
        ],
      };
    case "copy-path": {
      const path = thread.worktreePath ?? project?.workspaceRoot ?? null;
      return path === null
        ? {
            patch: {
              ...close,
              error: ctx.m(msg("This thread does not have a workspace path to copy.")),
            },
          }
        : { patch: close, operations: [SidebarOperation.CopyText({ text: path })] };
    }
    case "copy-branch":
      return {
        patch: close,
        operations: thread.branch ? [SidebarOperation.CopyText({ text: thread.branch })] : [],
      };
    case "copy-thread":
      return {
        patch: close,
        operations: [SidebarOperation.CopyThreadChip({ thread: ref, title: thread.title })],
      };
    case "copy-thread-id":
      return { patch: close, operations: [SidebarOperation.CopyText({ text: ref.threadId })] };
    case "project-settings":
      return {
        patch: close,
        events: [SidebarEvents.RequestedOpenProjectSettings({ project: thread.groupProject })],
      };
    case "archive":
      return archiveThread(ctx, ref);
    case "share-guest":
      return {
        patch: {
          ...close,
          guestShare: { thread: ref, url: null, expiresAt: null, error: null, creating: false },
        },
      };
    case "turn-into-project":
      return { patch: close, operations: [SidebarOperation.TurnIntoProject({ thread: ref })] };
    case "move-workspace":
      return {
        patch: close,
        events: [SidebarEvents.RequestedMoveThreadWorkspace({ thread: ref })],
      };
    case "delete":
      return deleteThreads(ctx, [ref]);
    default:
      return { patch: close };
  }
}

export function projectMenuAction(ctx: Ctx, ref: ScopedProjectRef, menuItemId: string): Outcome {
  const project = projectOf(ctx.derived, ref);
  const close: UiStruct.EvolveFields<SidebarModel> = { menu: null };
  if (!project) return { patch: close };
  switch (menuItemId) {
    case "new-thread":
      return { patch: close, events: [SidebarEvents.RequestedCreateThread({ project: ref })] };
    case "rename":
      return {
        patch: { ...close, renaming: { target: "project", project: ref, title: project.title } },
        focus: "rename",
      };
    case "copy-path":
      return {
        patch: close,
        operations: [SidebarOperation.CopyText({ text: project.workspaceRoot })],
      };
    case "pin":
    case "unpin":
      return {
        patch: close,
        operations: [SidebarOperation.PinProject({ project: ref, pinned: menuItemId === "pin" })],
      };
    case "project-settings":
      return {
        patch: close,
        events: [SidebarEvents.RequestedOpenProjectSettings({ project: ref })],
      };
    case "archive":
      return {
        patch: {
          ...close,
          projectScope: ctx.model.projectScope.filter((scoped) => !sameProjectRef(scoped, ref)),
        },
        operations: [SidebarOperation.ArchiveProject({ project: ref })],
      };
    case "remove":
      return {
        patch: {
          ...close,
          confirm: { kind: "remove-project", projects: [ref], title: project.title },
        },
      };
    default:
      return { patch: close };
  }
}

export function confirmDialog(ctx: Ctx): Outcome {
  const confirm = ctx.model.confirm;
  if (confirm === null) return NONE;
  if (confirm.kind === "remove-project") {
    return {
      patch: {
        confirm: null,
        projectScope: ctx.model.projectScope.filter(
          (scoped) => !includesProject(confirm.projects, scoped),
        ),
      },
      operations: confirm.projects.map((project) => SidebarOperation.RemoveProject({ project })),
    };
  }
  if (confirm.kind === "archive-thread") {
    return {
      patch: { confirm: null },
      events: confirm.threads.map((thread) => SidebarEvents.RequestedArchiveThread({ thread })),
    };
  }
  return {
    patch: { confirm: null, selection: [] },
    events: confirm.threads.map((thread) => SidebarEvents.RequestedDeleteThread({ thread })),
  };
}

/** Archives at once, or asks first when the confirm-archive setting is on. */
export function archiveThread(ctx: Ctx, ref: ScopedThreadRef): Outcome {
  const thread = threadOf(ctx.derived, ref);
  if (!thread) return { patch: { menu: null } };
  return ctx.props.confirmThreadArchive === true
    ? {
        patch: {
          menu: null,
          confirm: { kind: "archive-thread", threads: [ref], title: thread.title },
        },
      }
    : { patch: { menu: null }, events: [SidebarEvents.RequestedArchiveThread({ thread: ref })] };
}

/** A snooze preset picked from a row's clock menu. */
export function pickedSnoozePreset(ctx: Ctx, thread: ScopedThreadRef, presetId: string): Outcome {
  if (presetId === "custom") {
    return {
      patch: {
        snoozeMenuThread: null,
        customSnooze: { threads: [thread], amount: "2", unit: "hours" },
      },
      focus: "custom-snooze",
    };
  }
  const until = pickPreset(ctx, presetId);
  const outcome = until === null ? NONE : snoozeThreadsUntil(ctx, [thread], until);
  return { ...outcome, patch: { ...outcome.patch, snoozeMenuThread: null } };
}

/** The next page of older settled threads, below the oldest one loaded. */
export function loadOlderSettled(ctx: Ctx): Outcome {
  const older = ctx.model.olderSettled;
  const cut = ctx.props.olderSettled;
  if (older.loading || cut == null) return NONE;
  if (older.remaining === 0) return NONE;
  const last = older.threads.at(-1);
  return {
    patch: { olderSettled: { ...older, loading: true, failed: false } },
    loadOlderSettled: {
      before: last
        ? { settledAt: last.settledAt ?? cut.before, thread: last.ref }
        : { settledAt: cut.before },
      projects: ctx.model.projectScope,
    },
  };
}

export function submitCustomSnooze(ctx: Ctx): Outcome {
  const custom = ctx.model.customSnooze;
  if (custom === null) return NONE;
  const until = resolveCustomSnooze(
    { mode: "duration", amount: custom.amount, unit: custom.unit },
    new Date(ctx.derived.now),
  );
  if (until === null) return { patch: { error: ctx.m(msg("Enter a positive duration.")) } };
  const outcome = snoozeThreadsUntil(ctx, custom.threads, until);
  return { ...outcome, patch: { ...outcome.patch, customSnooze: null } };
}

export function submitAddProject(ctx: Ctx): Outcome {
  const path = ctx.model.addProjectPath?.trim() ?? "";
  if (path.length === 0) return NONE;
  return {
    patch: { addProjectPath: null, projectFilterOpen: false },
    operations: [
      SidebarOperation.AddProject({ workspaceRoot: path, title: inferProjectTitleFromPath(path) }),
    ],
  };
}

export function pressedSearchKey(ctx: Ctx, key: string): Outcome {
  const visible = ctx.derived.visibleThreads;
  const count = visible.length;
  switch (key) {
    case "ArrowDown":
      return count === 0
        ? NONE
        : { patch: { searchHighlight: (ctx.model.searchHighlight + 1) % count } };
    case "ArrowUp":
      return count === 0
        ? NONE
        : { patch: { searchHighlight: (ctx.model.searchHighlight - 1 + count) % count } };
    case "Enter": {
      const target = visible[Math.min(ctx.model.searchHighlight, count - 1)];
      return target ? { events: [SidebarEvents.SelectedThread({ thread: target })] } : NONE;
    }
    case "Escape":
      return {
        patch: { search: "", searchHighlight: 0, messageMatches: [], messageMatchQuery: "" },
      };
    default:
      return NONE;
  }
}

export function pressedShortcut(ctx: Ctx, command: string): Outcome {
  const selected = ctx.props.selectedThread;
  const jumpIndex = threadJumpIndexFromCommand(command);
  if (jumpIndex !== null) {
    const target = ctx.derived.visibleThreads[jumpIndex];
    return target
      ? {
          patch: { jumpHints: false },
          events: [SidebarEvents.SelectedThread({ thread: target })],
        }
      : NONE;
  }
  switch (command) {
    case "thread.previous":
    case "thread.next": {
      const target = resolveAdjacentThread(
        ctx.derived.visibleThreads,
        selected,
        command === "thread.previous" ? "previous" : "next",
      );
      return target ? { events: [SidebarEvents.SelectedThread({ thread: target })] } : NONE;
    }
    case "thread.settle": {
      if (selected === null) return NONE;
      const thread = threadOf(ctx.derived, selected);
      if (!thread) return NONE;
      return thread.settled === true
        ? unsettleThreads([selected])
        : settleThreads(ctx, ctx.model.selection.length > 1 ? ctx.model.selection : [selected]);
    }
    case "thread.pin": {
      if (selected === null) return NONE;
      const thread = threadOf(ctx.derived, selected);
      return thread ? togglePin(ctx, selected, thread.pinned !== true) : NONE;
    }
    case "thread.undo":
      return runUndo(ctx);
    case "thread.copyReference": {
      const thread = selected === null ? undefined : threadOf(ctx.derived, selected);
      if (!thread) return NONE;
      const url = currentPullRequestUrl(thread);
      return {
        operations: [
          url === null
            ? SidebarOperation.CopyThreadChip({ thread: thread.ref, title: thread.title })
            : SidebarOperation.CopyText({ text: url }),
        ],
      };
    }
    default:
      return NONE;
  }
}

/** Escape closes the topmost transient surface first. */
export function pressedEscape(ctx: Ctx): Outcome {
  const model = ctx.model;
  if (model.menu !== null) return { patch: { menu: null } };
  if (model.confirm !== null) return { patch: { confirm: null } };
  if (model.customSnooze !== null) return { patch: { customSnooze: null } };
  if (model.renaming !== null) return { patch: { renaming: null } };
  if (model.addProjectPath !== null) return { patch: { addProjectPath: null } };
  if (model.projectFilterOpen) return { patch: { projectFilterOpen: false, projectQuery: "" } };
  if (model.selection.length > 0) return { patch: { selection: [] } };
  return NONE;
}

/** `planPinnedReorder` orders rows by string id; the rows' `threadKey`s map its writes back. */
function planReorder(
  rows: ReadonlyArray<SidebarThread>,
  dragged: SidebarThread,
  target: SidebarThread,
  position: "before" | "after",
  orderKeyOf: (thread: SidebarThread) => string | null,
) {
  const byKey = new Map(rows.map((thread) => [threadKey(thread.ref), thread]));
  const draggedKey = threadKey(dragged.ref);
  const keys = [...byKey.keys()];
  const orderedIds = moveId(
    byKey.has(draggedKey) ? keys : [...keys, draggedKey],
    draggedKey,
    threadKey(target.ref),
    position,
  );
  const keysById = new Map<string, string | null>(
    rows.map((thread) => [threadKey(thread.ref), orderKeyOf(thread)]),
  );
  if (!keysById.has(draggedKey)) keysById.set(draggedKey, null);
  return planPinnedReorder({ orderedIds, keysById, movedId: draggedKey }).map((write) => ({
    thread: write.id === draggedKey ? dragged.ref : byKey.get(write.id)!.ref,
    dragged: write.id === draggedKey,
    orderKey: write.orderKey,
  }));
}

export function droppedOnThread(
  ctx: Ctx,
  input: { thread: ScopedThreadRef; dragged: ScopedThreadRef; y: number; height: number },
): Outcome {
  const done: UiStruct.EvolveFields<SidebarModel> = { dragging: null };
  if (sameThreadRef(input.dragged, input.thread)) return { patch: done };
  const dragged = threadOf(ctx.derived, input.dragged);
  const target = threadOf(ctx.derived, input.thread);
  if (!dragged || !target) return { patch: done };
  const position = input.y < input.height / 2 ? "before" : "after";
  const targetSection = sectionOfThread(ctx.derived, target.ref);
  const fromSection = sectionOfThread(ctx.derived, dragged.ref);
  if (targetSection === "pinned") {
    const writes = planReorder(
      ctx.derived.partition.pinned,
      dragged,
      target,
      position,
      (thread) => thread.pinOrderKey ?? null,
    );
    if (fromSection !== "pinned") {
      const own = writes.find((write) => write.dragged);
      return {
        patch: done,
        operations: [
          SidebarOperation.PinAt({ thread: dragged.ref, orderKey: own?.orderKey }),
          ...writes
            .filter((write) => !write.dragged)
            .map((write) =>
              SidebarOperation.ReorderPinned({ thread: write.thread, orderKey: write.orderKey }),
            ),
        ],
      };
    }
    return {
      patch: done,
      operations: writes.map((write) =>
        SidebarOperation.ReorderPinned({ thread: write.thread, orderKey: write.orderKey }),
      ),
    };
  }
  if (targetSection === "active") {
    const unpin = fromSection === "pinned" ? unpinThreads(ctx, [dragged.ref]) : NONE;
    const unsettle =
      fromSection === "settled"
        ? [SidebarEvents.RequestedUnsettleThread({ thread: dragged.ref })]
        : fromSection === "snoozed"
          ? [SidebarEvents.RequestedUnsnoozeThread({ thread: dragged.ref })]
          : [];
    const writes = planReorder(ctx.derived.partition.active, dragged, target, position, (thread) =>
      activeThreadSortKey({
        createdAt: thread.createdAt ?? thread.updatedAt,
        unsettledAt: thread.unsettledAt ?? null,
        activeOrderKey: thread.activeOrderKey ?? null,
      }),
    );
    return {
      patch: { ...unpin.patch, ...done },
      events: [...(unpin.events ?? []), ...unsettle],
      operations: writes.map((write) =>
        SidebarOperation.ReorderActive({ thread: write.thread, orderKey: write.orderKey }),
      ),
    };
  }
  return { patch: done };
}

export function droppedOnSection(ctx: Ctx, section: string, dragged: ScopedThreadRef): Outcome {
  const done: UiStruct.EvolveFields<SidebarModel> = { dragging: null };
  const from = sectionOfThread(ctx.derived, dragged);
  if (from === section) return { patch: done };
  const thread = threadOf(ctx.derived, dragged);
  if (!thread) return { patch: done };
  switch (section) {
    case "settled": {
      const outcome = settleThreads(ctx, [dragged]);
      return { ...outcome, patch: { ...outcome.patch, ...done } };
    }
    case "snoozed": {
      const outcome = snoozeDefault(ctx, dragged);
      return { ...outcome, patch: { ...outcome.patch, ...done } };
    }
    case "pinned":
      return {
        patch: done,
        events: [SidebarEvents.RequestedTogglePinThread({ thread: dragged, pinned: true })],
      };
    case "active": {
      const events =
        from === "pinned"
          ? [SidebarEvents.RequestedTogglePinThread({ thread: dragged, pinned: false })]
          : from === "settled"
            ? [SidebarEvents.RequestedUnsettleThread({ thread: dragged })]
            : from === "snoozed"
              ? [SidebarEvents.RequestedUnsnoozeThread({ thread: dragged })]
              : [];
      return { patch: done, events };
    }
    default:
      return { patch: done };
  }
}

export function toggledShelf(
  model: SidebarModel,
  shelf: "settled" | "snoozed" | "working",
): Outcome {
  const field =
    shelf === "settled"
      ? "settledExpanded"
      : shelf === "snoozed"
        ? "snoozedExpanded"
        : "workingExpanded";
  const next = !model[field];
  return {
    patch: { [field]: next } as UiStruct.EvolveFields<SidebarModel>,
    persist: [storedShelves[shelf].save(next)],
  };
}

export function showMoreSettled(ctx: Ctx): Outcome {
  const grow: Outcome = {
    patch: { settledVisibleCount: (count) => count + SETTLED_PAGE_COUNT },
  };
  const shownAfter = ctx.model.settledVisibleCount + SETTLED_PAGE_COUNT;
  if (shownAfter <= ctx.derived.partition.settled.length) return grow;
  const page = loadOlderSettled(ctx);
  return page === NONE ? grow : { ...page, patch: { ...grow.patch, ...page.patch } };
}

export function resizeByKey(model: SidebarModel, key: string): Outcome {
  const delta = key === "ArrowLeft" ? -16 : key === "ArrowRight" ? 16 : 0;
  if (delta === 0) return NONE;
  const width = clampWidth(model.width + delta);
  return { patch: { width }, persist: [storedWidth.save(width)] };
}
